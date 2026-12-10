import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import sharp from 'sharp'
import { Type } from 'typebox'
import { afterEach, expect, it, vi } from 'vitest'
import { Credentials } from '@agent-learning/credentials'
import { registerSessionResourceCleanup } from '@earendil-works/pi-ai/session-resources'
import { createModelStream, defaultSelection, discoverModels, ModelRegistry, type ModelSelection } from '@agent-learning/model'
import { AgentSession } from '../src/agent-session.js'
import { SessionAttachments } from '../src/session-attachments.js'
import { SessionStore } from '../src/session-store.js'
import { completionsFixture } from './completions-fixture.js'

const cleanup: (() => Promise<unknown> | void)[] = []
afterEach(async () => { for (const dispose of cleanup.splice(0).reverse()) await dispose() })

const deepseek = { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' } as const
const gateway = { provider: 'gateway', modelId: 'local/chat' }
const definition = { baseUrl: 'http://localhost:8765/v1', api: 'openai-completions' as const, models: [{ id: gateway.modelId }] }
const summary = { id: 'existing', workspaceId: 'workspace', createdAt: new Date(0).toISOString(), name: 'Saved history' }

async function fixture(beforeResponse?: (count: number) => Promise<void | Response>) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-stage-two-session-'))
  cleanup.push(() => rm(cwd, { recursive: true, force: true }))
  const credentials = new Credentials(join(cwd, 'auth.json'))
  const registry = new ModelRegistry({ credentials })
  const store = SessionStore.open(':memory:')
  cleanup.push(() => store.close())
  const attachments = new SessionAttachments(join(cwd, 'attachments'))
  await credentials.saveApiKey('deepseek', 'fixture-key')
  await registry.reload()
  const requests: { url: URL; body: { messages: Record<string, unknown>[] }; key: string | null }[] = []
  const stream = createModelStream(registry, { fetch: async (url, init) => {
    requests.push({ url: new URL(String(url)), body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get('authorization') })
    const controlled = await beforeResponse?.(requests.length)
    return controlled ?? completionsFixture('Controlled reply.', { prompt_tokens: 13, completion_tokens: 2 })
  } })
  const open = (target = summary, lookup?: () => ReturnType<typeof discoverModels>, tools?: ConstructorParameters<typeof AgentSession>[0]['tools']) => {
    const agent = new AgentSession({ modelRegistry: registry, stream, resolveDirectory: async () => cwd, attachments, skillHome: cwd,
      discoverModels: lookup, tools,
      persistence: { store, summary: target, history: store.loadSession(target.id) } })
    cleanup.push(() => agent.close())
    return agent
  }
  const completed = (id: string, clientMessageId: string) => vi.waitFor(() => {
    expect(store.loadSession(id)?.runs.find(run => run.clientMessageId === clientMessageId)?.status).toBe('completed')
  }, { timeout: 3000 })
  const seed = (selection?: ModelSelection, oldThinking = false) => {
    const run = { id: 'old-user', sessionId: summary.id, clientMessageId: 'old-request', ...selection, modelId: selection?.modelId ?? deepseek.modelId,
      kind: 'task' as const, status: 'completed' as const, text: 'Old user request', acceptedSeq: 1, startedAt: 1, finishedAt: 3 }
    store.save(summary.id, { summary, modelSelection: selection, run, messages: [
      { id: run.id, clientMessageId: run.clientMessageId, message: { role: 'user', content: run.text, timestamp: 1 } },
      { id: 'old-answer', message: { role: 'assistant', api: 'anthropic-messages', model: run.modelId,
        provider: selection?.provider ?? 'deepseek', stopReason: oldThinking ? 'toolUse' : 'stop', timestamp: 2,
        content: oldThinking ? [{ type: 'thinking', thinking: 'Reopen the note.', thinkingSignature: 'old-signature' },
          { type: 'toolCall', id: 'old-read-id', name: 'read', arguments: { path: 'note.txt' } }]
          : [{ type: 'text', text: 'Saved answer.' }], usage: { input: 9, output: 3 } } },
      ...(oldThinking ? [{ id: 'old-result', toolCall: { assistantMessageId: 'old-answer', contentIndex: 1 }, message: { role: 'toolResult' as const, toolCallId: 'old-read-id',
        toolName: 'read', content: [{ type: 'text' as const, text: 'Saved note.' }], isError: false, timestamp: 3 } }] : []),
    ] })
  }
  const saveGateway = () => registry.updateConfig({ configVersion: registry.snapshot.configVersion, providerId: 'gateway', definition })
  return { cwd, credentials, registry, store, attachments, requests, open, completed, seed, saveGateway }
}

it('starts a new turn if the running task ends while steering admission checks the catalog', async () => {
  const dispatched = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const checking = Promise.withResolvers<void>()
  const checked = Promise.withResolvers<void>()
  const f = await fixture(async () => { dispatched.resolve(); await finish.promise })
  f.seed(deepseek)
  let blockCheck = false
  const agent = f.open(summary, async () => {
    if (blockCheck) {
      blockCheck = false
      checking.resolve()
      await checked.promise
    }
    return discoverModels(f.registry)
  })
  try {
    await agent.submit({ ...deepseek, clientMessageId: 'running', text: 'First task.' })
    await dispatched.promise
    blockCheck = true
    const steering = agent.submit({ ...deepseek, clientMessageId: 'follow-up', text: 'Follow up now.', mode: 'steer' })
    await checking.promise
    finish.resolve()
    await f.completed(summary.id, 'running')
    checked.resolve()
    await expect(steering).resolves.toMatchObject({ kind: 'queued', clientMessageId: 'follow-up' })
    await f.completed(summary.id, 'follow-up')
    expect(f.requests).toHaveLength(2)
    expect(f.requests[1].body.messages.at(-1)).toMatchObject({ role: 'user', content: 'Follow up now.' })
    expect(f.store.loadSession(summary.id)?.pending).not.toContainEqual(expect.objectContaining({ status: 'steering' }))
  } finally {
    finish.resolve()
    checked.resolve()
  }
})

it('runs queued input with the newly selected model when it has no reasoning levels', async () => {
  const dispatched = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const f = await fixture(async () => { dispatched.resolve(); await finish.promise })
  await f.saveGateway()
  f.seed(deepseek)
  const agent = f.open()
  try {
    await agent.submit({ ...deepseek, clientMessageId: 'running', text: 'First task.' })
    await dispatched.promise
    await expect(agent.submit({ ...deepseek, clientMessageId: 'queued', text: 'Run on the new model.' }))
      .resolves.toMatchObject({ kind: 'queued' })
    await agent.selectModel(gateway)
    finish.resolve()
    await f.completed(summary.id, 'queued')
    expect(f.requests).toHaveLength(2)
    expect(f.requests[1].body).toMatchObject({ model: gateway.modelId })
    expect(f.requests[1].body).not.toHaveProperty('reasoning_effort')
    const run = f.store.loadSession(summary.id)?.runs.find(run => run.clientMessageId === 'queued')
    expect(run).toMatchObject(gateway)
    expect(run?.reasoningEffort).toBeUndefined()
  } finally { finish.resolve() }
})

it.each(['qwen', 'zai'] as const)('02: old %s remains readable, falls back only for new sessions and requires explicit re-selection', async provider => {
  const f = await fixture()
  const nativeZai = defaultSelection(f.registry.findModel('zai', f.registry.snapshot.models.getModels('zai')[0]!.id)!)
  await f.credentials.saveApiKey('zai', 'native-zai-key')
  const legacy = provider === 'zai' ? { ...nativeZai, directoryVersion: undefined }
    : { provider, modelId: 'qwen3.6-plus', reasoningEffort: 'high' as const }
  f.seed(legacy)
  f.store.saveModelSelection(legacy)
  const existing = f.open()
  await expect(existing.submit({ ...legacy, clientMessageId: 'unsafe', text: 'Continue.' })).rejects.toThrow(/重新选择/)
  expect(f.requests).toHaveLength(0)
  expect(f.store.loadSession(summary.id)?.messages).toHaveLength(2)
  expect(f.store.readModelUsage(summary.id)).toMatchObject({ inputTokens: 9, outputTokens: 3 })

  const newSummary = { ...summary, id: 'new' }
  f.store.save(newSummary.id, { summary: newSummary })
  const fresh = f.open(newSummary)
  const fallback = (await discoverModels(f.registry)).defaultSelection!
  await fresh.submit({ ...fallback, clientMessageId: 'first', text: 'Hello.' })
  await f.completed(newSummary.id, 'first')
  expect(f.store.loadSession(newSummary.id)?.modelSelection).toMatchObject({ provider: 'deepseek', directoryVersion: 1 })

  const confirmed = provider === 'zai' ? nativeZai : deepseek
  await existing.selectModel(confirmed)
  await existing.submit({ ...confirmed, directoryVersion: undefined, clientMessageId: 'explicit', text: 'Continue.' })
  await f.completed(summary.id, 'explicit')
  expect(f.store.loadSession(summary.id)?.modelSelection).toMatchObject({ provider: confirmed.provider, directoryVersion: 1 })
  expect(f.requests.at(-1)?.url.hostname).toBe(provider === 'zai' ? 'api.z.ai' : 'api.deepseek.com')
})

it('04: replays the saved Flash thinking and tool pair through its native Completions request', async () => {
  const f = await fixture()
  f.seed(deepseek, true)
  const agent = f.open()
  await agent.submit({ ...deepseek, clientMessageId: 'continue-native', text: 'Continue from the note.' })
  await f.completed(summary.id, 'continue-native')
  expect(f.requests).toHaveLength(1)
  expect(f.requests[0].url.pathname).toBe('/chat/completions')
  expect(f.requests[0].body.messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'assistant', reasoning_content: 'Reopen the note.',
      tool_calls: [expect.objectContaining({ id: 'old-read-id' })] }),
    expect.objectContaining({ role: 'tool', tool_call_id: 'old-read-id', content: 'Saved note.' }),
  ]))
  expect(JSON.stringify(f.requests[0].body)).not.toContain('old-signature')
  const release = vi.fn()
  const unsubscribe = registerSessionResourceCleanup(release)
  try {
    await agent.close()
    expect(release).toHaveBeenCalledWith(summary.id)
  } finally { unsubscribe() }
})

it('12: blocks a removed or signed-out model and resumes the same history after explicit re-selection', async () => {
  const f = await fixture()
  await f.saveGateway()
  f.seed({ ...gateway, directoryVersion: 1 })
  const agent = f.open()
  await f.registry.updateConfig({ configVersion: f.registry.snapshot.configVersion, providerId: gateway.provider, definition: null })
  await expect(agent.submit({ ...gateway, clientMessageId: 'deleted', text: 'Continue.' })).rejects.toThrow(/重新选择/)
  await expect(agent.submit({ ...deepseek, clientMessageId: 'implicit-fallback', text: 'Continue.' })).rejects.toThrow(/重新选择/)
  expect(f.requests).toHaveLength(0)
  expect(f.store.loadSession(summary.id)?.messages).toHaveLength(2)
  await agent.selectModel(deepseek)
  await f.credentials.delete('deepseek')
  await expect(agent.submit({ ...deepseek, clientMessageId: 'signed-out', text: 'Continue.' })).rejects.toThrow(/重新选择/)
  expect(f.requests).toHaveLength(0)
  await f.credentials.saveApiKey('deepseek', 'fixture-key')
  await agent.selectModel(deepseek)
  await agent.submit({ ...deepseek, clientMessageId: 'reselected', text: 'Continue.' })
  await f.completed(summary.id, 'reselected')
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.requests[0].body)).toContain('Saved answer.')
})

it('17: transmits a new image by default and rejects it before dispatch after a file edit to text-only', async () => {
  const f = await fixture()
  await f.saveGateway()
  f.seed({ ...gateway, directoryVersion: 1 })
  const agent = f.open()
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#445566' } }).png().toBuffer()
  const upload = async () => {
    const staged = await f.attachments.upload({ sessionId: summary.id }, 'sample.png', bytes)
    f.store.registerAttachment(staged)
    return staged.id
  }
  await agent.submit({ ...gateway, clientMessageId: 'image', text: 'Look.', attachmentIds: [await upload()] })
  await f.completed(summary.id, 'image')
  expect(f.requests).toHaveLength(1)
  expect(JSON.stringify(f.requests[0].body)).toContain('data:image/png;base64,')
  const { writeFile } = await import('node:fs/promises')
  await writeFile(f.registry.filename, JSON.stringify({ providers: { gateway: { ...definition,
    models: [{ ...definition.models[0], input: ['text'] }],
  } } }))
  await f.registry.reload()
  await expect(agent.submit({ ...gateway, clientMessageId: 'text-only', text: 'Look again.', attachmentIds: [await upload()] }))
    .rejects.toMatchObject({ errorCode: 'model_image_unsupported', message: expect.stringMatching(/不支持图片.*移除图片/) })
  expect(f.requests).toHaveLength(1)
})

it('queues steering for a separate turn when a successor begins during the directory check', async () => {
  const first = Promise.withResolvers<void>(), second = Promise.withResolvers<void>()
  const finishFirst = Promise.withResolvers<void>(), finishSecond = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const f = await fixture(async count => {
    if (count === 1) { first.resolve(); await finishFirst.promise }
    if (count === 2) { second.resolve(); await finishSecond.promise }
  })
  await f.saveGateway()
  f.seed(deepseek)
  let block = false
  const agent = f.open(summary, async () => {
    if (block) { block = false; entered.resolve(); await resume.promise }
    return discoverModels(f.registry)
  })
  try {
    await agent.submit({ ...deepseek, clientMessageId: 'original', text: 'Original task.' })
    await first.promise
    await agent.submit({ ...deepseek, clientMessageId: 'successor', text: 'Already queued.' })
    block = true
    const steering = agent.submit({ ...deepseek, clientMessageId: 'steer-original', text: 'For the original task.', mode: 'steer' })
    await entered.promise
    finishFirst.resolve()
    await second.promise
    await agent.selectModel(gateway)
    resume.resolve()
    await expect(steering).resolves.toMatchObject({ kind: 'queued' })
    expect(f.store.loadSession(summary.id)?.pending?.find(item => item.input.clientMessageId === 'steer-original'))
      .toMatchObject({ status: 'queued' })
    finishSecond.resolve()
    await f.completed(summary.id, 'steer-original')
    expect(f.requests.map(item => item.body.messages.at(-1)?.content)).toEqual(['Original task.', 'Already queued.', 'For the original task.'])
    expect(f.requests[2].body).toMatchObject({ model: gateway.modelId })
  } finally { finishFirst.resolve(); finishSecond.resolve(); resume.resolve() }
})

it.each([false, true])('validates images against the running model after preselection (reload as text-only: %s)', async narrow => {
  const entered = Promise.withResolvers<void>(), resume = Promise.withResolvers<void>()
  const f = await fixture(async count => {
    if (count !== 1) return
    entered.resolve()
    await resume.promise
    const frames = [
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'check-id', type: 'function',
        function: { name: 'check', arguments: '{}' } }] }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] },
    ]
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const textOnly = { provider: 'gateway', modelId: 'text-only' }
  const { writeFile } = await import('node:fs/promises')
  await writeFile(f.registry.filename, JSON.stringify({ providers: { gateway: { ...definition, models: [
    ...definition.models, { id: textOnly.modelId, input: ['text'] },
  ] } } }))
  await f.registry.reload()
  f.seed({ ...gateway, directoryVersion: 1 })
  const execute = vi.fn(async () => 'Checked.')
  const agent = f.open(summary, undefined, () => [{ name: 'check', description: 'Check the task.', parameters: Type.Object({}), execute }])
  try {
    await agent.submit({ ...gateway, clientMessageId: 'original', text: 'Use the check tool.' })
    await entered.promise
    await agent.selectModel(textOnly)
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: '#445566' } }).png().toBuffer()
    const staged = await f.attachments.upload({ sessionId: summary.id }, 'sample.png', bytes)
    f.store.registerAttachment(staged)
    await expect(agent.submit({ ...textOnly, clientMessageId: 'image-steer', mode: 'steer', text: 'Look at this image.', attachmentIds: [staged.id] }))
      .resolves.toMatchObject({ kind: 'steering' })
    if (narrow) {
      await writeFile(f.registry.filename, JSON.stringify({ providers: {
        gateway: { ...definition, models: [{ id: gateway.modelId, input: ['text'] }, { id: textOnly.modelId, input: ['text'] }] },
      } }))
      await f.registry.reload()
      resume.resolve()
      await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.runs
        .find(run => run.clientMessageId === 'original')?.status).toBe('failed'))
      expect(f.store.loadSession(summary.id)?.messages.map(entry => entry.message)).toContainEqual(
        expect.objectContaining({ role: 'assistant', errorCode: 'model_image_unsupported',
          errorMessage: expect.stringMatching(/不支持图片.*移除图片或更换模型/) }))
      expect(execute).toHaveBeenCalledOnce()
      expect(f.requests).toHaveLength(1)
      return
    }
    resume.resolve()
    await f.completed(summary.id, 'original')
    expect(execute).toHaveBeenCalledOnce()
    expect(f.requests).toHaveLength(2)
    expect(JSON.stringify(f.requests[1].body)).toContain('data:image/png;base64,')
    expect(f.requests[1].body).toMatchObject({ model: gateway.modelId })
  } finally { resume.resolve() }
})
