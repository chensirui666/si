import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, JsonObject, ModelContext, ToolResultMessage } from '@agent-learning/model'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import type { ExtensionEvents } from '../src/extensions/runtime.js'
import { SessionStore } from '../src/session-store.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function setup(calls: AssistantMessage['content'], hook?: (event: ExtensionEvents['tool_call']) => { block: true; reason: string } | void) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-edit-session-'))
  const store = SessionStore.open(':memory:')
  const runtime = new ToolRuntime()
  const summary = { id: 'edit-session', workspaceId: 'workspace', name: 'Edit test', createdAt: new Date().toISOString() }
  store.save(summary.id, { summary })
  const requests: ModelContext[] = []
  let readCalls: AssistantMessage['content'] = []
  const tools = () => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd)
  const session = new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary },
    tools,
    ...(hook && { extensions: [{ path: 'edit-hook', entry(api) {
      api.on('tool_call', event => { if (event.toolName === 'edit') return hook(event) })
    } }] }),
    stream(model, context) {
      requests.push(context)
      const next = (readCalls.length ? [readCalls, calls] : [calls])[requests.length - 1]
      const reason = next ? 'toolUse' : 'stop'
      const message: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: reason,
        content: next ?? [{ type: 'text', text: 'done' }],
      }
      return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason, message } } }
    },
  })
  cleanup.push(async () => {
    await session.close()
    await runtime.close()
    store.close()
    await rm(cwd, { recursive: true, force: true })
  })
  return {
    cwd, tools,
    async run(paths: string[] = []) {
      readCalls = paths.map((path, index) => ({ type: 'toolCall', id: `setup-read-${index}`, name: 'read', arguments: { path } }))
      expect(await session.submit({ clientMessageId: 'first', modelId: 'deepseek-flash', text: 'Edit the fixtures' }))
        .toMatchObject({ kind: 'message' })
      await vi.waitFor(() => expect(session.activeRunId).toBeUndefined(), { timeout: 4000 })
      expect(requests).toHaveLength(readCalls.length ? 3 : 2)
      const results = requests.at(-1)!.messages.filter(message => message.role === 'toolResult' && !message.toolCallId.startsWith('setup-read-'))
      return { history: store.loadSession(summary.id)!, results }
    },
  }
}

const edit = { oldText: 'before', newText: 'after' }
const call = (id: string, args: JsonObject): AssistantMessage['content'][number] =>
  ({ type: 'toolCall', id, name: 'edit', arguments: { path: id + '.txt', ...args } })
const resultText = (result: ToolResultMessage) =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

it('prepares edit arguments before extensions and pairs the results with their original calls', async () => {
  const calls = [
    call('json', { edits: JSON.stringify([edit]) }),
    call('object', { edits: edit }),
    call('legacy', edit),
    call('conflict', { edits: [edit], ...edit }),
    call('bad-field', { edits: { ...edit, oldText: 17 } }),
    call('bad-switch', { edits: [{ ...edit, replaceAll: 'true' }] }),
    call('blocked', { edits: edit }),
    call('redirect', { edits: edit }),
    call('bad-rewrite', { edits: edit }),
  ]
  const seen: { id: string; args: JsonObject }[] = []
  const { cwd, run } = await setup(calls, event => {
    seen.push({ id: event.toolCallId, args: structuredClone(event.input) })
    if (event.toolCallId === 'blocked') return { block: true, reason: 'path protected by extension' }
    if (event.toolCallId === 'redirect') event.input.path = 'actual.txt'
    if (event.toolCallId === 'bad-rewrite') event.input.edits = [{ ...edit, newText: 42 }]
  })
  const names = ['json', 'object', 'legacy', 'conflict', 'bad-field', 'bad-switch', 'blocked', 'redirect', 'bad-rewrite', 'actual']
  await Promise.all(names.map(name => writeFile(join(cwd, name + '.txt'), 'before\n')))
  const { history, results } = await run(names.map(name => name + '.txt'))

  expect(Object.fromEntries(seen.map(({ id, args }) => [id, args]))).toEqual(
    Object.fromEntries(['json', 'object', 'legacy', 'blocked', 'redirect', 'bad-rewrite'].map(id =>
      [id, { path: id + '.txt', edits: [edit] }])),
  )
  expect(history.messages.find(entry => entry.message.role === 'assistant' &&
    entry.message.content.some(block => block.type === 'toolCall' && block.id === 'json'))?.message).toMatchObject({ content: calls })
  expect(results.map(result => result.toolCallId)).toEqual(names.slice(0, -1))
  expect(results.map(result => result.isError)).toEqual([false, false, false, true, true, true, true, false, true])
  expect(resultText(results[3])).toContain('Conflicting')
  expect(resultText(results[4])).toContain('do not match the schema')
  expect(resultText(results[5])).toContain('do not match the schema')
  expect(resultText(results[6])).toBe('path protected by extension')
  expect(resultText(results[7])).toContain('Actual tool arguments')
  expect(resultText(results[7])).toContain('actual.txt')
  expect(resultText(results[8])).toContain('An extension blocked')
  for (const [index, result] of results.entries()) {
    const record = history.messages.find(entry => entry.message.role === 'toolResult' && entry.message.toolCallId === result.toolCallId)
    expect(record?.toolCall?.contentIndex).toBe(index)
    if (result.isError) {
      expect(record?.toolCall?.actualArguments).toBeUndefined()
      expect(record?.fileOperation).toBeUndefined()
    } else {
      const file = result.toolCallId === 'redirect' ? 'actual.txt' : result.toolCallId + '.txt'
      expect(record?.toolCall?.actualArguments).toEqual({ path: file, edits: [edit] })
      expect(record?.fileOperation).toEqual({ kind: 'modified', path: join(cwd, file) })
      if (result.toolCallId !== 'redirect') expect(resultText(result)).not.toContain('Actual tool arguments')
    }
  }
  for (const name of names) {
    const changed = ['json', 'object', 'legacy', 'actual'].includes(name)
    expect(await readFile(join(cwd, name + '.txt'))).toEqual(Buffer.from(changed ? 'after\n' : 'before\n'))
  }
})

it('uses the edit declaration after argument preparation in a session without extensions', async () => {
  const calls = [call('array-json', { edits: JSON.stringify([edit]) }), call('object-json', { edits: JSON.stringify(edit) })]
  const { cwd, run } = await setup(calls)
  await writeFile(join(cwd, 'array-json.txt'), 'before')
  await writeFile(join(cwd, 'object-json.txt'), 'before')
  const { results } = await run(['array-json.txt', 'object-json.txt'])

  expect(results).toMatchObject([{ toolCallId: 'array-json', isError: false }, { toolCallId: 'object-json', isError: true }])
  expect(resultText(results[1])).toContain('do not match the schema')
  expect(await readFile(join(cwd, 'array-json.txt'))).toEqual(Buffer.from('after'))
  expect(await readFile(join(cwd, 'object-json.txt'))).toEqual(Buffer.from('before'))
})

it('rejects top-level replaceAll in model arguments and extension rewrites before editing files', async () => {
  const calls = [
    call('legacy-switch', { ...edit, replaceAll: true }),
    call('array-switch', { edits: [edit], replaceAll: false }),
    call('rewritten-switch', { edits: [edit] }),
  ]
  const { cwd, run } = await setup(calls, event => {
    if (event.toolCallId === 'rewritten-switch') event.input.replaceAll = true
  })
  const original = Buffer.from('before')
  const files = ['legacy-switch.txt', 'array-switch.txt', 'rewritten-switch.txt'].map(name => join(cwd, name))
  await Promise.all(files.map(file => writeFile(file, original)))
  const { results } = await run()

  expect(await Promise.all(files.map(file => readFile(file)))).toEqual([original, original, original])
  expect(results).toMatchObject([
    { toolCallId: 'legacy-switch', isError: true },
    { toolCallId: 'array-switch', isError: true },
    { toolCallId: 'rewritten-switch', isError: true },
  ])
  expect(resultText(results[0])).toContain('edits[].replaceAll')
  expect(resultText(results[1])).toContain('edits[].replaceAll')
  expect(resultText(results[2])).toContain('An extension blocked')
})

it('rejects top-level replaceAll when the edit binding is executed directly', async () => {
  const { cwd, tools } = await setup([])
  const editTool = tools().find(tool => tool.name === 'edit')!
  const path = join(cwd, 'direct.txt')
  const original = Buffer.from('before')
  const recordDetails = vi.fn()
  await writeFile(path, original)
  await expect(editTool.execute({ path, edits: [edit], replaceAll: true }, {
    signal: new AbortController().signal, toolCallId: 'direct', contentIndex: 0, recordDetails,
  })).rejects.toThrow('do not match the schema')
  expect(await readFile(path)).toEqual(original)
  expect(recordDetails).not.toHaveBeenCalled()
})

it('prepares Code Mode edit arguments and uses the child ID for execution and denial', async () => {
  const calls: AssistantMessage['content'] = [{
    type: 'toolCall', id: 'program', name: 'codemode', arguments: { code: `
      const updated = await tools.edit({ path: 'updated.txt', edits: { oldText: 'before', newText: 'after' } });
      try {
        await tools.edit({ path: 'protected.txt', oldText: 'before', newText: 'after' });
      } catch (error) { return { updated, denied: error.message }; }
    ` },
  }]
  const seen: { id: string; args: JsonObject }[] = []
  const { cwd, run } = await setup(calls, event => {
    if (event.toolName !== 'edit') return
    seen.push({ id: event.toolCallId, args: event.input })
    if (event.input.path === 'protected.txt') return { block: true, reason: 'protected edit' }
  })
  await writeFile(join(cwd, 'updated.txt'), 'before')
  await writeFile(join(cwd, 'protected.txt'), 'before')
  const { history, results } = await run(['updated.txt', 'protected.txt'])

  expect(seen).toEqual([
    { id: 'program/1', args: { path: 'updated.txt', edits: [edit] } },
    { id: 'program/2', args: { path: 'protected.txt', edits: [edit] } },
  ])
  expect(history.nestedToolCalls).toMatchObject([
    { id: 'program/1', name: 'edit', status: 'succeeded', argumentsPreview: seen[0].args,
      fileOperation: { kind: 'modified', path: join(cwd, 'updated.txt') } },
    { id: 'program/2', name: 'edit', status: 'not-executed', argumentsPreview: seen[1].args, resultPreview: 'protected edit' },
  ])
  expect(results).toMatchObject([{ toolCallId: 'program', isError: false }])
  const returned = JSON.parse(resultText(results[0]))
  expect(returned).toMatchObject({ updated: expect.stringContaining('Replacements: 1'), denied: 'protected edit' })
  expect(returned.updated).not.toContain('Actual tool arguments')
  expect(await readFile(join(cwd, 'updated.txt'))).toEqual(Buffer.from('after'))
  expect(await readFile(join(cwd, 'protected.txt'))).toEqual(Buffer.from('before'))
})
