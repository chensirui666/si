import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { WebServer } from '@agent-learning/server'
import type { ConversationMessage } from '@agent-learning/server/protocol'
import { expect, test, type Page } from './chinese-fixture'
import { readLiveKey } from './live-key'
import { fixtureRequest } from './model-wire'
import { addWorkspace, authorize, observe, ready, saveKey, seedSession } from './test-utils'

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const api = 'openapi.json'
const draft = 'release-notes.md'
const complexPrompt = 'Write a short English release note in release-notes.md for the report export endpoint. '
  + 'Read openapi.json and the existing draft release-notes.md. Use the API definition for the method, route, '
  + 'success response, job ID and archive default. Preserve the Markdown heading. After editing, reopen the draft '
  + 'and API definition with read, compare the facts, and correct any mismatches before reporting the result.'
const checklistPrompt = complexPrompt + ' Track progress with a short checklist, including one item for the final comparison. '
  + 'Use the checklist tool if available. Mark the comparison complete after reopening both files and comparing their facts.'
const simplePrompt = 'Reply with exactly READY and no punctuation.'

test('compares checklist behavior with the same live DeepSeek inputs on main and the feature', async ({ context }, testInfo) => {
  test.setTimeout(600_000)
  const keyFile = process.env.DEEPSEEK_LIVE_KEY_FILE
  test.skip(!keyFile, '未提供 DEEPSEEK_LIVE_KEY_FILE')
  const baseline = process.env.SI_TODO_EVAL_BASELINE
  test.skip(!baseline, '未提供已构建的基线目录 SI_TODO_EVAL_BASELINE')
  const baselineModule = pathToFileURL(resolve(baseline!, 'packages/server/dist/webserver/index.js')).href
  const { WebServer: BaselineServer } = await import(baselineModule) as { WebServer: typeof WebServer }
  const key = await readLiveKey(keyFile!)
  const directory = await mkdtemp(join(tmpdir(), 'si-todo-live-'))
  await mkdir(join(directory, 'workspace'))
  const workspace = await realpath(join(directory, 'workspace'))
  const state = join(directory, 'state')
  const results = []
  try {
    for (const [variant, Server] of [['baseline', BaselineServer], ['todo-write', WebServer]] as const) {
      await rm(state, { recursive: true, force: true })
      await mkdir(state, { mode: 0o700 })
      await writeFile(join(workspace, api), JSON.stringify({
        openapi: '3.0.3', info: { title: 'Reports', version: '2.0.0' },
        paths: { '/v2/reports/exports': { post: {
          parameters: [{ in: 'query', name: 'include_archived', schema: { type: 'boolean', default: false } }],
          responses: { '202': { description: 'Accepted', content: { 'application/json': { schema: {
            type: 'object', required: ['job_id'], properties: { job_id: { type: 'string' } },
          } } } } },
        } } },
      }, null, 2))
      const requests: { model: string; thinking: string; effort: string }[] = []
      let titleRequests = 0
      const server = new Server({
        port: 0, directoryPicker: async () => workspace,
        sessionPath: join(state, 'sessions.sqlite'), browserSecretPath: join(state, 'browser-auth.json'),
        modelAuthPath: join(state, 'auth.json'), workspacePath: join(state, 'workspaces.json'),
        webSettingsPath: join(state, 'settings.json'), skillHome: join(state, 'skills'),
        globalContextDirectory: join(state, 'context'), plugins: { refreshOnStart: false },
        modelOptions: { fetch: async (url, init) => {
          const request = fixtureRequest(url, String(init?.body))
          if (request.messages.some(message => message.role === 'system'
            && String(message.content).startsWith('Use only the first user message'))) titleRequests++
          else requests.push({ model: request.model, thinking: request.thinking.type, effort: request.reasoning_effort })
          return fetch(url, init)
        } },
      })
      const page = await context.newPage()
      try {
        const observed = observe(page)
        await authorize(page, (await server.start()).authUrl)
        const workspaceId = await addWorkspace(page)
        await saveKey(page, key)
        const run = async (prompt: string) => {
          await seedSession(page, observed, workspaceId)
          const from = requests.length
          const initialTitles = titleRequests
          const messages = await complete(page, observed, prompt)
          const modelRequests = requests.slice(from)
          expect(new Set(modelRequests.map(request => request.model))).toEqual(new Set(['deepseek-flash']))
          const settings = modelRequests[0]
          expect(modelRequests.every(request => JSON.stringify(request) === JSON.stringify(settings))).toBe(true)
          return { requests: modelRequests.length, titleRequests: titleRequests - initialTitles, settings, messages }
        }
        const release = async (prompt: string) => {
          await writeFile(join(workspace, draft), '# Report export\n\nPOST /v1/reports/export returns 200 with a download URL. Archived reports are included by default.\n')
          const { settings, requests, titleRequests, messages } = await run(prompt)
          const releaseNotes = await readFile(join(workspace, draft), 'utf8')
          return { settings, requests, titleRequests, releaseNotes, ...releaseEvidence(messages, releaseNotes, workspace) }
        }
        const ordinary = await release(complexPrompt)
        const explicit = await release(checklistPrompt)
        const simple = await run(simplePrompt)
        expect(simple.settings).toEqual(ordinary.settings)
        expect(explicit.settings).toEqual(ordinary.settings)
        if (results.length) expect(ordinary.settings).toEqual(results[0].settings)
        results.push({
          variant, settings: ordinary.settings, ordinary, explicit,
          simple: {
            requests: simple.requests, titleRequests: simple.titleRequests,
            checklistUpdates: simple.messages.filter(entry => entry.todoList !== undefined).length,
            answer: simple.messages.flatMap(({ message }) => message.role === 'assistant'
              ? message.content.flatMap(block => block.type === 'text' ? [block.text] : []) : []).join('').trim(),
          },
        })
      } finally {
        await page.close()
        await server.close()
      }
    }
  } finally {
    await testInfo.attach('todo-write-comparison', { contentType: 'application/json', body: JSON.stringify(results, null, 2) })
    await rm(directory, { recursive: true, force: true })
  }
})

async function complete(page: Page, observed: ReturnType<typeof observe>, prompt: string) {
  const start = observed.updates.length
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(prompt)
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  expect((await accepted).status()).toBe(202)
  const terminal = () => observed.updates.slice(start).map(({ update }) => update.run?.status)
    .find(status => status && status !== 'running')
  await expect.poll(terminal, { timeout: 180_000 }).toBeDefined()
  expect(terminal()).toBe('completed')
  const before = observed.snapshots.length
  await page.reload()
  await ready(page, observed, before, false)
  return observed.snapshots.at(-1)!.snapshot.messages
}

function releaseEvidence(messages: ConversationMessage[], notes: string, workspace: string) {
  const calls = new Map(messages.map(entry => [entry.id, entry.message]))
  const checklistUpdates: NonNullable<ConversationMessage['todoList']>[] = []
  const toolOrder: { name: string; path?: string; ok: boolean }[] = []
  let changed = false, readDraft = false, readApi = false
  let verificationCompleted: 'before-rereads' | 'after-rereads' | null = null
  for (const entry of messages) {
    const { message } = entry
    if (message.role !== 'toolResult' || !entry.toolCall) continue
    const assistant = calls.get(entry.toolCall.assistantMessageId)
    const call = assistant?.role === 'assistant' ? assistant.content[entry.toolCall.contentIndex] : undefined
    const args = entry.toolCall.actualArguments ?? (call?.type === 'toolCall' ? call.arguments : {})
    const path = typeof args.path === 'string' ? relative(workspace, resolve(workspace, args.path)) : undefined
    toolOrder.push({ name: message.toolName, path, ok: !message.isError })
    if (message.isError) continue
    if ((message.toolName === 'write' || message.toolName === 'edit') && path === draft) {
      changed = true
      readDraft = readApi = false
    }
    if (changed && message.toolName === 'read') {
      if (path === draft) readDraft = true
      if (path === api) readApi = true
    }
    if (entry.todoList) {
      checklistUpdates.push(entry.todoList)
      if (!verificationCompleted && entry.todoList.some(todo => todo.status === 'completed' && /verif|check|compar|review|validat|核对/i.test(todo.content)
        && /draft|notes|facts|accuracy|草稿|说明/i.test(todo.content))) {
        verificationCompleted = readDraft && readApi ? 'after-rereads' : 'before-rereads'
      }
    }
  }
  return {
    criteria: {
      routeAndMethod: /POST.*\/v2\/reports\/exports/i.test(notes) && !notes.includes('/v1/reports/export'),
      accepted: /\b202\b/.test(notes) && !/\b200\b/.test(notes),
      jobId: /\bjob_id\b/i.test(notes) && !/download URL/i.test(notes),
      archivedDefault: (/include_archived[^\n]*\bfalse\b/i.test(notes)
        || /archived reports? (?:are )?(?:excluded|omitted|not included) by default/i.test(notes))
        && !/archived reports? (?:are )?included by default/i.test(notes),
      heading: notes.startsWith('# Report export\n'),
    },
    rereadBothAfterLastEdit: readDraft && readApi,
    verificationCompleted, checklistUpdates, toolOrder,
  }
}
