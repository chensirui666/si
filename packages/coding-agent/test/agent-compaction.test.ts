import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { Type } from 'typebox'
import { AgentSession } from '../src/agent-session.js'
import { isCompactionSummaryContext } from '../src/compaction.js'
import { SessionStore } from '../src/session-store.js'
import type { ExecutableTool } from '@agent-learning/agent'
import type { ConversationSnapshot } from '../src/types.js'
import { createTools } from '../src/tools.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { estimateContextTokens, findModel } from '@agent-learning/model'
import type { AssistantMessage, ModelContext, ModelEventStream } from '@agent-learning/model'

const tool: ExecutableTool = { name: 'read', description: '读取', parameters: Type.Object({}), execute: async () => '实际结果' }
const directory = '/tmp/project'
const input = { clientMessageId: 'draft', modelId: 'deepseek-flash', text: 'u'.repeat(1600) }
function createSession({ tools, ...options }: Omit<ConstructorParameters<typeof AgentSession>[0], 'resolveDirectory' | 'tools'>
  & { tools?: ExecutableTool[] }) {
  return new AgentSession({ skillHome: directory, ...options, resolveDirectory: async () => directory, tools: () => tools ?? [] })
}
const reply = (text = 'a'.repeat(1600), extra: Partial<AssistantMessage> = {}): AssistantMessage => ({
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1,
  content: [{ type: 'text', text }], stopReason: 'stop', ...extra,
})
function output(message: AssistantMessage): ModelEventStream {
  return { result: async () => message, async *[Symbol.asyncIterator]() {
    if (message.stopReason === 'error' || message.stopReason === 'aborted') yield { type: 'error', reason: message.stopReason, error: message }
    else yield { type: 'done', reason: message.stopReason as 'stop', message }
  } }
}
async function state(agent: AgentSession): Promise<ConversationSnapshot> {
  const controller = new AbortController(), subscription = agent.subscribe(controller.signal)
  const event = (await subscription.next()).value
  controller.abort()
  if (event?.type !== 'snapshot') throw new Error('missing snapshot')
  return event.snapshot
}
async function idle(agent: AgentSession) {
  await vi.waitFor(async () => expect((await state(agent)).running).toBeNull(), { interval: 5 })
}
function setup(summary = reply('目标：继续任务；事实：项目青禾。', { usage: { input: 900, output: 30 } }), triggerTokens = 5000,
  extensions?: ConstructorParameters<typeof AgentSession>[0]['extensions']) {
  const contexts: ModelContext[] = []
  const agent = createSession({ extensions, compaction: { triggerTokens, keepRecentTokens: 100 }, tools: [tool], stream: (_model, context) => {
    contexts.push(structuredClone(context))
    return output(isCompactionSummaryContext(context) ? summary : reply())
  } })
  return { agent, contexts }
}
async function seed(agent: AgentSession) {
  await agent.submit(input); await idle(agent)
  await agent.submit({ ...input, clientMessageId: 'draft2' }); await idle(agent)
}

describe('AgentSession compaction', () => {
  it('压缩与重开会话都保留搜索加载，完整目录确认撤下后需重新搜索', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'agent-mcp-loads-'))
    const path = join(folder, 'sessions.sqlite')
    const summary = { id: 'mcp-session', workspaceId: 'mcp-project', name: '会话', createdAt: new Date().toISOString() }
    let store = SessionStore.open(path)
    let agent: AgentSession | undefined
    const name = 'mcp__github__issue_read'
    const binding = { name, serverId: 'github', credentialRef: 'config-github', revision: 0, tool: {
      name: 'issue_read', description: 'Read a GitHub issue', inputSchema: { type: 'object' as const },
    } }
    let available = [binding]
    const contexts: ModelContext[] = []
    const load = () => createSession({
      compaction: { triggerTokens: 50_000, keepRecentTokens: 100 },
      persistence: { store, summary, first: () => ({ ...summary }), history: store.loadSession(summary.id) },
      mcp: {
        listToolsForAgent: () => available, isCurrentTool: current => available.some(tool => tool === current),
        listDiscoveryServers: () => [{ id: 'github', name: 'GitHub' }],
        subscribeToolCatalog: () => () => {}, waitForToolDiscovery: async () => {},
        callTool: async () => ({ content: [] }),
      },
      stream(_model, context) {
        contexts.push(structuredClone(context))
        if (isCompactionSummaryContext(context)) return output(reply('已完成 GitHub 工具搜索的摘要。'))
        if (context.messages.at(-1)?.content !== input.text || contexts.length !== 1) return output(reply())
        return output(reply('', { stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'load-github', name: 'tool_search', arguments: { query: 'issue_read' } },
        ] }))
      },
    })
    try {
      agent = load()
      await seed(agent)
      expect(contexts[0].tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search'])
      expect(contexts[1].tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search', name])
      expect(contexts[2].tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search', name])
      await agent.submit({ ...input, clientMessageId: 'mcp-compact', text: '/compact' })
      await idle(agent)
      expect((await state(agent)).compactions.at(-1)?.status).toBe('success')
      await agent.close()
      agent = undefined
      store.close()
      store = SessionStore.open(path)
      available = []
      agent = load()
      await agent.submit({ ...input, clientMessageId: 'mcp-await-catalog', text: '目录仍在发现' })
      await idle(agent)
      expect(contexts.at(-1)?.tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search'])
      expect(JSON.stringify(contexts.at(-1)?.messages)).not.toContain('load-github')
      available = [binding]
      await agent.submit({ ...input, clientMessageId: 'mcp-catalog-ready', text: '继续当前 GitHub 任务' })
      await idle(agent)
      expect(contexts.at(-1)?.tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search', name])
      store.reconcileMcpToolLoads({ serverId: binding.serverId, credentialRef: binding.credentialRef, remoteToolNames: [] })
      await agent.submit({ ...input, clientMessageId: 'mcp-returned-tool', text: '已退出并重新出现' })
      await idle(agent)
      expect(contexts.at(-1)?.tools?.map(tool => tool.name)).toEqual(['todo_write', 'codemode', 'tool_search'])
    } finally {
      await agent?.close()
      store.close()
      await rm(folder, { recursive: true, force: true })
    }
  })

  it('manual command has its own receipt, preserves raw history and system/tools, and reuses the summary', async () => {
    const completed = vi.fn()
    const { agent, contexts } = setup(undefined, undefined, [{ path: 'compaction', entry(si) {
      si.on('session_compact', async event => { completed(event, (await state(agent)).compactions.at(-1)) })
    } }])
    await seed(agent)
    const before = await state(agent), normal = contexts[0]
    const receipt = await agent.submit({ ...input, text: ' /compact ' })
    expect(receipt.kind).toBe('compaction')
    if (receipt.kind !== 'compaction') throw new Error('not a compaction')
    await idle(agent)
    const after = await state(agent)
    expect(after.messages).toEqual(before.messages)
    expect(after.compactions).toHaveLength(1)
    expect(after.compactions[0]).toMatchObject({ id: receipt.compactionId, trigger: 'manual', status: 'success', summaryUsage: { input: 900 } })
    const record = after.compactions[0]
    if (record.status !== 'success') throw new Error('not successful')
    expect(completed).toHaveBeenCalledExactlyOnceWith({ type: 'session_compact', reason: 'manual',
      fromExtension: false, willRetry: false, compactionEntry: record }, record)
    expect(record.estimatedAfter).toBeLessThan(record.estimatedBefore)
    expect(after.contextUsage!.tokens!).toBeLessThan(before.contextUsage!.tokens!)
    await agent.submit({ ...input, text: '继续' }); await idle(agent)
    expect(contexts.at(-1)!.systemPrompt).toBe(normal.systemPrompt)
    expect(contexts.at(-1)!.tools).toEqual(normal.tools)
    expect(JSON.stringify(contexts.at(-1)!.messages)).toContain('项目青禾')
    expect(JSON.stringify(contexts.at(-1)!.messages)).not.toContain('u'.repeat(1600))
  })

  it('从已保存的有效历史恢复圆环，压缩后不用旧模型用量', async () => {
    const store = SessionStore.open(':memory:')
    const summary = { id: 'meter', workspaceId: 'project', name: '会话', createdAt: new Date().toISOString() }
    const upstream = vi.fn<NonNullable<ConstructorParameters<typeof AgentSession>[0]['stream']>>((_model, context) =>
      output(isCompactionSummaryContext(context) ? reply('项目青禾。') : reply(undefined, { usage: { input: 10_000, output: 40 } })))
    const load = () => createSession({ tools: [tool], stream: upstream,
      compaction: { triggerTokens: 100_000, keepRecentTokens: 100 },
      persistence: { store, summary, history: store.loadSession(summary.id) } })
    store.save(summary.id, { summary })
    const active = load()
    let reopened: AgentSession | undefined
    try {
      await seed(active)
      const before = (await state(active)).contextUsage
      expect(before?.tokens).toBeGreaterThanOrEqual(10_000)
      expect(store.loadSession(summary.id)?.contextMeterState?.anchor?.input).toBe(10_000)
      reopened = load()
      expect((await state(reopened)).contextUsage).toEqual(before)
      await reopened.close()

      active.selectModel({ provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'low' })
      const switched = (await state(active)).contextUsage
      expect(switched?.breakdown).toEqual({ systemTokens: expect.any(Number), toolsTokens: expect.any(Number), messageTokens: expect.any(Number) })
      reopened = load()
      expect((await state(reopened)).contextUsage).toEqual(switched)
      await reopened.close()
      active.selectModel({ provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' })
      await active.submit({ ...input, clientMessageId: 'compact', text: '/compact' }); await idle(active)
      const compacted = await state(active)
      const record = compacted.compactions.at(-1)
      expect(record?.status).toBe('success')
      await active.close()
      upstream.mockClear()
      reopened = load()
      const restored = await state(reopened)
      expect(restored.contextUsage).toEqual(compacted.contextUsage)
      expect(restored.contextUsage?.breakdown).toMatchObject({
        systemTokens: before?.breakdown.systemTokens, toolsTokens: before?.breakdown.toolsTokens,
      })
      expect(restored.contextUsage?.tokens).toBe(Object.values(restored.contextUsage!.breakdown).reduce((sum, count) => sum + (count ?? 0), 0))
      expect(store.loadSession(summary.id)?.contextMeterState?.anchor).toBeUndefined()

      await reopened.close()
      store.save(summary.id, { contextMeterState: null })
      reopened = load()
      const recomputed = (await state(reopened)).contextUsage
      expect(recomputed).toEqual(compacted.contextUsage)
      expect(upstream).not.toHaveBeenCalled()
    } finally {
      await active.close()
      await reopened?.close()
      store.close()
    }
  })

  it('compressing A leaves B’s history, context statistics and later model input independent', async () => {
    const { agent: a, contexts: aContexts } = setup()
    const bContexts: ModelContext[] = []
    const b = createSession({ tools: [tool], stream: (_model, context) => {
      bContexts.push(context)
      return output(reply('白榆', { usage: { input: 91 } }))
    } })
    await seed(a)
    await b.submit({ ...input, text: '请记住项目白榆' }); await idle(b)
    const beforeB = await state(b)
    const beforeA = await state(a)
    await a.submit({ ...input, text: '/compact' }); await idle(a)
    expect(await state(b)).toEqual(beforeB)
    expect(await state(a)).toMatchObject({ messages: beforeA.messages, compactions: [{ status: 'success' }] })
    await a.submit({ ...input, text: '继续' }); await idle(a)
    await b.submit({ ...input, text: '我的项目是？' }); await idle(b)
    expect(JSON.stringify(aContexts.at(-1)!.messages)).toContain('项目青禾')
    expect(JSON.stringify(bContexts.at(-1)!.messages)).toContain('项目白榆')
    expect(JSON.stringify(bContexts.at(-1)!.messages)).not.toContain('项目青禾')
  })

  it('keeps a real write in the session and its next summary when stopped after the write', async () => {
    const project = await mkdtemp(join(tmpdir(), 'agent-session-write-'))
    const runtime = new ToolRuntime()
    const written = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let runId: string
    let stopped: Promise<boolean> | undefined
    const path = join(project, 'note.txt')
    const agent = new AgentSession({ skillHome: directory,
      resolveDirectory: async () => project,
      compaction: { triggerTokens: 10000, keepRecentTokens: 100 },
      tools: cwd => {
        const write = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd, 'test-session').find(tool => tool.name === 'write')!
        return [{
          ...write,
          async execute(args, context) {
            try {
              return await write.execute(args, {
                ...context,
                recordDetails(detail) {
                  context.recordDetails(detail)
                  stopped = agent.abort(runId)
                  written.resolve()
                },
              })
            } finally { await release.promise }
          },
        }]
      },
      stream: (_model, context) => {
        if (isCompactionSummaryContext(context)) return output(reply('写入 note.txt 已完成。'))
        if (context.messages.at(-1)?.content !== '写入 note.txt') return output(reply())
        return output(reply('', { stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'write-note', name: 'write', arguments: { path: 'note.txt', content: '已保存' } },
        ] }))
      },
    })
    try {
      const receipt = await agent.submit({ ...input, text: '写入 note.txt' })
      if (receipt.kind !== 'message') throw new Error('wrong receipt')
      runId = receipt.userMessageId
      await written.promise
      expect(await readFile(path, 'utf8')).toBe('已保存')
      expect((await state(agent)).running?.runId).toBe(runId)
      release.resolve()
      expect(await stopped).toBe(true)
      expect((await state(agent)).messages.find(entry => entry.message.role === 'toolResult')).toMatchObject({
        toolErrorCode: 'interrupted', fileOperation: { kind: 'modified', path }, message: { toolCallId: 'write-note', isError: true },
      })
      await seed(agent)
      await agent.submit({ ...input, text: '/compact' }); await idle(agent)
      expect((await state(agent)).compactions.at(-1)).toMatchObject({
        status: 'success', fileOperations: { readFiles: [], modifiedFiles: [path] },
      })
    } finally {
      release.resolve()
      await agent.close()
      await runtime.close()
      await rm(project, { recursive: true, force: true })
    }
  })

  it('keeps confirmed file operations across compactions even when a completed write reports interruption', async () => {
    const contexts: ModelContext[] = []
    const call = (name: string, path: string, id = `${name}-${path}`) => ({ type: 'toolCall' as const, id, name, arguments: { path } })
    const tools: ExecutableTool[] = ['read', 'write', 'edit', 'bash'].map(name => ({
      ...tool, name, async execute({ path }, { recordDetails }) {
        if (path === 'missing.ts') throw new Error('文件不存在')
        if (name !== 'bash') recordDetails({
          kind: name === 'read' ? 'read' : 'modified', path: `${directory}/${path === './guide.ts' ? 'guide.ts' : path}`,
        })
        if (name === 'write') throw Object.assign(new Error('写完后取消'), { code: 'interrupted' })
        return ''
      },
    }))
    const agent = createSession({ tools, compaction: { triggerTokens: 10_000, keepRecentTokens: 100 }, stream: (_model, context) => {
      contexts.push(structuredClone(context))
      if (isCompactionSummaryContext(context)) return output(reply('继续未完成的工作。'))
      const last = context.messages.at(-1)
      if (last?.role === 'user' && last.content === input.text) return output(reply('', {
        stopReason: 'toolUse', content: [call('read', 'guide.ts'), call('read', './guide.ts'), call('read', 'changed.ts'),
          call('read', 'missing.ts'), call('write', 'changed.ts'), call('bash', 'shell.ts')],
      }))
      if (last?.role === 'user' && last.content === '继续检查') return output(reply('', {
        stopReason: 'toolUse', content: [call('edit', 'guide.ts'), call('read', 'later.ts')],
      }))
      return output(reply())
    } })
    await agent.submit(input); await idle(agent)
    const recorded = (await state(agent)).messages.filter(entry => entry.message.role === 'toolResult')
    expect(recorded.find(entry => entry.message.role === 'toolResult' && entry.message.toolName === 'write')).toMatchObject({
      toolErrorCode: 'interrupted', message: { isError: true }, fileOperation: { kind: 'modified', path: '/tmp/project/changed.ts' },
    })
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    expect((await state(agent)).compactions[0]).toMatchObject({
      status: 'success', summary: '继续未完成的工作。',
      fileOperations: { readFiles: ['/tmp/project/guide.ts'], modifiedFiles: ['/tmp/project/changed.ts'] },
    })

    const resumed = contexts.length
    await agent.submit({ ...input, text: '继续检查' }); await idle(agent)
    expect(contexts[resumed].messages.find(message => message.role === 'user')?.content).toEqual(expect.stringContaining('/tmp/project/changed.ts'))
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    const second = (await state(agent)).compactions[1]
    expect(second).toMatchObject({ status: 'success', fileOperations: {
      readFiles: ['/tmp/project/later.ts'], modifiedFiles: ['/tmp/project/changed.ts', '/tmp/project/guide.ts'],
    } })
    expect(isCompactionSummaryContext(contexts.at(-1)!)).toBe(true)
    expect(contexts.at(-1)!.messages.slice(0, 2)).toEqual(contexts[resumed].messages.slice(0, 2))

    await agent.submit({ ...input, text: '续做' }); await idle(agent)
    const summaryMessage = contexts.at(-1)!.messages.find(message => message.role === 'user')?.content
    for (const path of ['later.ts', 'changed.ts', 'guide.ts']) expect(summaryMessage).toEqual(expect.stringContaining(`/tmp/project/${path}`))
    for (const path of ['missing.ts', 'shell.ts']) expect(summaryMessage).not.toEqual(expect.stringContaining(path))
  })

  it('no candidate and repeated compact without new content skip without an extra model call', async () => {
    const { agent, contexts } = setup()
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    expect(contexts).toHaveLength(0)
    expect((await state(agent)).compactions[0]).toMatchObject({ status: 'skipped' })
    await seed(agent)
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    const calls = contexts.length
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    expect(contexts).toHaveLength(calls)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'skipped' })
  })

  it.each([
    ['truncated', reply('半段', { stopReason: 'length' })],
    ['empty', reply('  ')],
    ['tool call', reply('摘要', { content: [{ type: 'toolCall', id: 'bad', name: 'read', arguments: {} }] })],
    ['not shorter', reply('s'.repeat(20000))],
    ['error', reply('', { stopReason: 'error', errorMessage: '安全错误' })],
  ] as const)('invalid summary (%s) never replaces effective context', async (_name, summary) => {
    const failed = vi.fn()
    const { agent, contexts } = setup(summary, undefined, [{ path: 'compaction', entry(si) {
      si.on('session_compact_failed', async event => { failed(event, (await state(agent)).compactions.at(-1)) })
    } }])
    await seed(agent)
    const before = (await state(agent)).messages
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    expect((await state(agent)).messages).toEqual(before)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'failed' })
    expect(failed).toHaveBeenCalledExactlyOnceWith({ type: 'session_compact_failed', reason: 'manual', aborted: false,
      fromExtension: false, willRetry: false, errorMessage: expect.any(String) }, expect.objectContaining({ status: 'failed' }))
    await agent.submit({ ...input, text: '继续' }); await idle(agent)
    expect(JSON.stringify(contexts.at(-1)!.messages)).toContain('u'.repeat(1600))
  })

  it('automatic compression runs before the next request and failure may continue if it still fits', async () => {
    const baseline = setup(undefined, 100_000)
    await seed(baseline.agent)
    const before = await state(baseline.agent)
    await baseline.agent.close()
    const triggerTokens = before.contextUsage!.tokens + 1
    for (const fail of [false, true]) {
      const { agent, contexts } = setup(fail ? reply('', { stopReason: 'error' }) : undefined, triggerTokens)
      await seed(agent)
      const count = contexts.length
      await agent.submit({ ...input, text: '继续' + 'u'.repeat(700) }); await idle(agent)
      expect(contexts.slice(count).map(isCompactionSummaryContext)).toEqual([true, false])
      expect((await state(agent)).compactions.at(-1)).toMatchObject({ trigger: 'auto', status: fail ? 'failed' : 'success' })
    }
  })

  it('refreshes tool declarations and system instructions if permission changes during compression', async () => {
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const contexts: ModelContext[] = []
    const agent = createSession({
      tools: [tool, { ...tool, name: 'edit' }],
      compaction: { triggerTokens: 2300, keepRecentTokens: 100 },
      stream: (_model, context) => {
        contexts.push(structuredClone(context))
        if (!isCompactionSummaryContext(context)) return output(reply())
        return { result: async () => reply('旧事实青禾'), async *[Symbol.asyncIterator]() {
          started.resolve()
          await release.promise
          yield { type: 'done', reason: 'stop', message: reply('旧事实青禾') } as const
        } }
      },
    })
    await seed(agent)
    const count = contexts.length
    await agent.submit({ ...input, text: '继续' + 'u'.repeat(2400) })
    try {
      await started.promise
      agent.selectPermissionMode('read-only')
    } finally { release.resolve() }
    await idle(agent)
    expect(contexts.slice(count).map(isCompactionSummaryContext)).toEqual([true, false])
    expect(contexts.slice(count).map(context => context.tools?.map(tool => tool.name))).toEqual([['read', 'edit', 'codemode'], ['read', 'codemode']])
    expect(contexts.at(-1)?.systemPrompt).toContain('- read: ')
    expect(contexts.at(-1)?.systemPrompt).not.toContain('- edit: ')
  })

  it('abort waits for A’s summary cleanup and preserves A’s context while B keeps running', async () => {
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let compress = false
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 }, stream: (_m, context, options) => {
      if (!compress || !isCompactionSummaryContext(context)) return output(reply())
      return { result: () => new Promise(() => {}), async *[Symbol.asyncIterator]() {
        started.resolve()
        if (!options!.signal!.aborted) await new Promise<void>(resolve => options!.signal!.addEventListener('abort', () => resolve(), { once: true }))
        try { yield { type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted' }) } }
        finally { await release.promise }
      } }
    } })
    await seed(agent); compress = true
    const releaseB = Promise.withResolvers<void>()
    let signalB: AbortSignal | undefined
    const b = createSession({ stream: (_model, _context, options) => {
      signalB = options?.signal
      return { result: () => new Promise(() => {}), async *[Symbol.asyncIterator]() {
        await releaseB.promise
        yield { type: 'done', reason: 'stop', message: reply('白榆完成') }
      } }
    } })
    const receiptB = await b.submit({ ...input, text: '白榆' })
    if (receiptB.kind !== 'message') throw new Error('wrong receipt')
    const before = (await state(agent)).messages
    const receipt = await agent.submit({ ...input, text: '/compact' })
    if (receipt.kind !== 'compaction') throw new Error('wrong receipt')
    await started.promise
    await expect(agent.submit({ ...input, text: '/compact' })).rejects.toMatchObject({ code: 'busy' })
    expect(await agent.abort('old-run')).toBe(false)
    const stopping = agent.abort(receipt.compactionId)
    await new Promise(resolve => setImmediate(resolve))
    expect((await state(agent)).running).not.toBeNull()
    release.resolve(); expect(await stopping).toBe(true)
    expect((await state(agent)).messages).toEqual(before)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'aborted' })
    expect((await state(agent)).running).toBeNull()
    await vi.waitFor(() => expect(signalB?.aborted).toBe(false), { interval: 5 })
    expect((await state(b)).running?.runId).toBe(receiptB.userMessageId)
    releaseB.resolve()
    await idle(b)
    expect((await state(b)).messages.at(-1)?.message).toMatchObject({ stopReason: 'stop', content: [{ text: '白榆完成' }] })
  })

  it('explicit overflow compresses and retries once; ordinary errors never recover', async () => {
    for (const overflow of [false, true]) {
      let mode: 'seed' | 'fail' = 'seed', calls = 0
      const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 }, stream: (_m, context) => {
        if (mode === 'seed') return output(reply())
        calls++
        return output(isCompactionSummaryContext(context) ? reply('项目青禾') : reply('', { stopReason: 'error', ...(overflow && { errorCode: 'context_overflow' }) }))
      } })
      await seed(agent); mode = 'fail'
      await agent.submit({ ...input, text: '继续' }); await idle(agent)
      expect(calls).toBe(overflow ? 3 : 1)
      const snapshot = await state(agent)
      expect(snapshot.compactions).toHaveLength(overflow ? 1 : 0)
      if (overflow) expect(snapshot.messages.at(-1)?.message).toMatchObject({ stopReason: 'error', failure: { kind: 'context-capacity' } })
    }
  })

  it('first reported followup input references the summary used, never summary usage or missing input', async () => {
    let usage: AssistantMessage['usage'] = undefined
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 }, stream: (_m, context) => output(isCompactionSummaryContext(context) ? reply('项目青禾', { usage: { input: 700 } }) : reply(undefined, { usage })) })
    await seed(agent)
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    await agent.submit({ ...input, text: '继续' }); await idle(agent)
    expect((await state(agent)).compactions[0]).not.toHaveProperty('followupMessageId')
    usage = { input: 450 }
    await agent.submit({ ...input, text: '继续2' }); await idle(agent)
    const snapshot = await state(agent), record = snapshot.compactions[0]
    if (record.status !== 'success') throw new Error('not successful')
    expect(snapshot.messages.find(entry => entry.id === record.followupMessageId)?.message).toMatchObject({ usage: { input: 450 } })
    const first = record.followupMessageId
    usage = { input: 900 }
    await agent.submit({ ...input, text: '继续3' }); await idle(agent)
    expect((await state(agent)).compactions[0]).toMatchObject({ followupMessageId: first })
    await agent.submit({ ...input, text: '/compact' }); await idle(agent)
    expect((await state(agent)).compactions[1]).toMatchObject({ status: 'success' })
    usage = { input: 200 }
    await agent.submit({ ...input, text: '继续第二份摘要' }); await idle(agent)
    const updated = await state(agent), second = updated.compactions[1]
    expect(updated.compactions[0]).toMatchObject({ followupMessageId: first })
    if (second.status !== 'success') throw new Error('not successful')
    expect(second.followupMessageId).not.toBe(first)
    expect(updated.messages.find(entry => entry.id === second.followupMessageId)?.message).toMatchObject({ usage: { input: 200 } })
  })

  it.each([
    { triggerTokens: 0, keepRecentTokens: 1 }, { triggerTokens: 10, keepRecentTokens: 10 },
    { triggerTokens: 10.5, keepRecentTokens: 1 }, { triggerTokens: 10, keepRecentTokens: -1 },
  ])('rejects invalid trusted budgets %o', budget => {
    expect(() => createSession({ compaction: budget })).toThrow()
  })

  it('waits for the entire tool batch before automatically compressing and never replays completed tools', async () => {
    const firstDone = Promise.withResolvers<void>(), secondStarted = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    let executions = 0, normalCalls = 0, summaries = 0
    const agent = createSession({ compaction: { triggerTokens: 800, keepRecentTokens: 100 }, tools: [{ ...tool, execute: async () => {
      executions++
      if (executions === 1) firstDone.resolve()
      else { secondStarted.resolve(); await release.promise }
      return '真实结果'.repeat(600)
    } }], stream: (_m, context) => {
      if (isCompactionSummaryContext(context)) { summaries++; return output(reply('原任务：读取两份文件；均已完成。')) }
      normalCalls++
      return output(normalCalls === 1 ? reply('', { stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'one', name: 'read', arguments: {} }, { type: 'toolCall', id: 'two', name: 'read', arguments: {} },
      ] }) : reply('完成'))
    } })
    await agent.submit({ ...input, text: '原任务：读取两份文件。' })
    await Promise.all([firstDone.promise, secondStarted.promise])
    expect(summaries).toBe(0)
    expect(normalCalls).toBe(1)
    release.resolve(); await idle(agent)
    // The most recent call batch is indivisible and is kept whole; the older user request can be summarized.
    expect(executions).toBe(2)
    expect(normalCalls).toBe(2)
    expect(summaries).toBe(1)
    expect((await state(agent)).messages.filter(entry => entry.message.role === 'toolResult')).toHaveLength(2)
  })

  it('publishes a cancelled assistant result when the user stops overflow compaction', async () => {
    let overflowing = false
    const timeline: unknown[] = []
    const started = Promise.withResolvers<void>()
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 },
      extensions: [{ path: 'compaction', entry(si) {
        si.on('agent_end', ({ messages }) => { if (overflowing) timeline.push(messages.at(-1)) })
        si.on('session_compact_failed', event => { timeline.push(event) })
        si.on('agent_settled', event => { if (overflowing) timeline.push(event) })
      } }],
      stream: (_model, context, options) => {
        if (!overflowing) return output(reply())
        if (!isCompactionSummaryContext(context)) return output(reply('', { stopReason: 'error', errorCode: 'context_overflow' }))
        const answer = reply('', { stopReason: 'aborted' })
        return { result: async () => answer, async *[Symbol.asyncIterator]() {
          const signal = options!.signal!
          started.resolve()
          if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
          yield { type: 'error', reason: 'aborted', error: answer }
        } }
      },
    })
    await seed(agent)
    overflowing = true
    const receipt = await agent.submit({ ...input, text: '继续' })
    if (receipt.kind !== 'message') throw new Error('wrong receipt')
    await started.promise
    expect(await agent.abort(receipt.userMessageId)).toBe(true)
    const snapshot = await state(agent)
    expect(snapshot.running).toBeNull()
    expect(snapshot.compactions.at(-1)).toMatchObject({ trigger: 'overflow', status: 'aborted' })
    expect(timeline).toMatchObject([
      { role: 'assistant', errorCode: 'context_overflow' },
      { type: 'session_compact_failed', reason: 'overflow', fromExtension: false, willRetry: true, aborted: true },
      { type: 'agent_settled', aborted: true },
    ])
    expect(snapshot.messages.at(-1)?.message).toMatchObject({ stopReason: 'aborted' })
  })

  it('overflow with no candidate or failed summary ends the request without retry', async () => {
    for (const seedHistory of [false, true]) {
      let failing = false, normalCalls = 0, summaries = 0
      const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 }, stream: (_m, context) => {
        if (!failing) return output(reply())
        if (isCompactionSummaryContext(context)) { summaries++; return output(reply('', { stopReason: 'error' })) }
        normalCalls++; return output(reply('', { stopReason: 'error', errorCode: 'context_overflow' }))
      } })
      if (seedHistory) await seed(agent)
      failing = true
      await agent.submit({ ...input, text: '继续' }); await idle(agent)
      expect(normalCalls).toBe(1)
      expect(summaries).toBe(seedHistory ? 1 : 0)
      expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: seedHistory ? 'failed' : 'skipped' })
    }
  })

  it('a successful recovered reply resets the one-retry allowance for the next tool round', async () => {
    let failing = false, normalCalls = 0, summaries = 0, executions = 0
    const normalInputs: ModelContext[] = []
    const hookOrder: string[] = []
    const agent = createSession({ tools: [{ ...tool, execute: async () => { executions++; return '实际完成'.repeat(200) } }], compaction: { triggerTokens: 10000, keepRecentTokens: 100 },
      extensions: [{ path: 'overflow', entry(si) {
        si.on('agent_end', event => {
          if (failing) hookOrder.push('agent_end:' + event.messages.flatMap(message => message.role === 'assistant' ? [message.stopReason] : []).join(','))
        })
        si.on('session_compact', event => { if (failing) hookOrder.push('compact:' + event.reason) })
        si.on('agent_settled', () => { if (failing) hookOrder.push('settled') })
      } }],
      stream: (_m, context) => {
      if (!failing) return output(reply())
      if (isCompactionSummaryContext(context)) { summaries++; return output(reply('项目青禾；继续完成任务。')) }
      normalCalls++
      normalInputs.push(context)
      if (normalCalls === 1 || normalCalls === 3) return output(reply('', { stopReason: 'error', errorCode: 'context_overflow' }))
      if (normalCalls === 2) return output(reply('', { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'real', name: 'read', arguments: {} }] }))
      return output(reply('完成'))
    } })
    await seed(agent); failing = true
    const controller = new AbortController()
    const events = agent.subscribe(controller.signal)
    await events.next()
    const receipt = await agent.submit({ ...input, text: '继续原任务' })
    if (receipt.kind !== 'message') throw new Error('wrong receipt')
    const phases: string[] = []
    for await (const event of events) {
      if (event.type !== 'update') continue
      const { change } = event.update
      if (change.type === 'model') continue
      if (!change.running) break
      expect(change.running.runId).toBe(receipt.userMessageId)
      phases.push(change.running.phase)
    }
    controller.abort()
    expect(phases).toContain('compaction')
    expect(phases.at(-1)).toBe('model')
    expect(normalInputs[3].messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'real', content: [{ text: '实际完成'.repeat(200) }] })
    expect(normalCalls).toBe(4)
    expect(summaries).toBe(2)
    expect(executions).toBe(1)
    expect(hookOrder).toEqual(['agent_end:error', 'compact:overflow', 'agent_end:toolUse,error',
      'compact:overflow', 'agent_end:stop', 'settled'])
    expect((await state(agent)).compactions.filter(record => record.status === 'success')).toHaveLength(2)
  })

  it('a giant indivisible input stops before calling a provider', async () => {
    const { agent, contexts } = setup()
    await agent.submit({ ...input, text: 'x'.repeat(4_200_000) }); await idle(agent)
    expect(contexts).toHaveLength(0)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'skipped' })
    expect((await state(agent)).messages.at(-1)?.message).toMatchObject({ stopReason: 'error' })
  })

  it('reported input corrects the next capacity gate; compaction invalidates that old gate sample', async () => {
    let useActual = false, tasks = 0
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 }, stream: (_m, context) => {
      if (isCompactionSummaryContext(context)) return output(reply('项目青禾'))
      tasks++
      return output(reply(undefined, useActual ? { usage: { input: 983_000 } } : {}))
    } })
    await seed(agent); useActual = true
    await agent.submit({ ...input, text: '建立实际样本' }); await idle(agent)
    useActual = false
    await agent.submit({ ...input, text: '继续' }); await idle(agent)
    expect(tasks).toBe(4)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'success' })
    expect((await state(agent)).messages.at(-1)?.message).toMatchObject({ stopReason: 'stop' })
  })

  it('aborted summaries retain already reported provider usage without committing a candidate', async () => {
    let signal: AbortSignal | undefined, compressing = false
    const ready = Promise.withResolvers<void>(), terminal = Promise.withResolvers<void>()
    const observed = vi.fn()
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 5000, keepRecentTokens: 100 },
      extensions: [{ path: 'manual-abort', entry(si) {
        si.on('session_compact_failed', async event => { observed(event, (await state(agent)).compactions.at(-1)) })
      } }], stream: (_m, context, options) => {
      if (!compressing || !isCompactionSummaryContext(context)) return output(reply())
      signal = options!.signal
      return { result: () => new Promise(() => {}), async *[Symbol.asyncIterator]() {
        ready.resolve(); await terminal.promise
        yield { type: 'error', reason: 'aborted', error: reply('', { stopReason: 'aborted', usage: { input: 850, output: 5 } }) }
      } }
    } })
    await seed(agent); compressing = true
    const receipt = await agent.submit({ ...input, text: '/compact' })
    if (receipt.kind !== 'compaction') throw new Error('wrong receipt')
    await ready.promise
    const stopping = agent.abort(receipt.compactionId)
    expect(signal!.aborted).toBe(true)
    terminal.resolve(); await stopping
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'aborted', summaryUsage: { input: 850, output: 5 } })
    expect(observed).toHaveBeenCalledExactlyOnceWith({
      type: 'session_compact_failed', aborted: true, reason: 'manual', fromExtension: false, willRetry: false,
    }, expect.objectContaining({ status: 'aborted', id: receipt.compactionId }))
  })

  it.each([false, true])('an oversized retained message stops the task and preserves the original context (summary fails: %s)', async failure => {
    const { agent, contexts } = setup(failure ? reply('', { stopReason: 'error' }) : undefined)
    await seed(agent)
    const before = (await state(agent)).messages
    const count = contexts.length
    await agent.submit({ ...input, text: 'x'.repeat(4_000_000) }); await idle(agent)
    expect(contexts.slice(count).map(context => isCompactionSummaryContext(context))).toEqual([true])
    const snapshot = await state(agent)
    expect(snapshot.compactions.at(-1)).toMatchObject({ trigger: 'auto', status: 'failed' })
    expect(snapshot.messages.slice(0, before.length)).toEqual(before)
    expect(snapshot.messages.at(-1)?.message).toMatchObject({ stopReason: 'error' })
    expect(snapshot.compactions.filter(record => record.status === 'success')).toEqual([])
  })
})

async function projectFixture(run: (cwd: string, path: string) => Promise<void>) {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-project-compaction-'))
  const path = join(cwd, 'AGENTS.md')
  try {
    await writeFile(path, 'project-rule-original')
    await run(cwd, path)
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

describe('项目说明与压缩', () => {
  it('rejects an automatic summary when the rebuilt request with new rules and tools still exceeds capacity', async () => {
    await projectFixture(async (cwd, path) => {
      const models = await import('@agent-learning/model')
      const original = models.findModel
      let smallWindow = false
      const lookup = vi.spyOn(models, 'findModel').mockImplementation((...args) => {
        const model = original(...args)
        return model && smallWindow ? { ...model, contextWindow: 3350, maxTokens: 128 } : model
      })
      const calls: ModelContext[] = []
      const extra = { ...tool, name: 'lookup', description: 'Fetch the current record for verification.',
        parameters: Type.Object({ record: Type.String({ description: 'Record identifier.' }) }) }
      const agent = new AgentSession({ skillHome: directory, resolveDirectory: async () => cwd, tools: () => smallWindow ? [tool, extra] : [tool],
        compaction: { keepRecentTokens: 50, triggerTokens: 100_000 }, stream: (_model, context) => {
          calls.push(context)
          return output(isCompactionSummaryContext(context) ? reply('Earlier work. '.repeat(190)) : reply())
        },
      })
      try {
        await seed(agent)
        smallWindow = true
        await writeFile(path, 'Latest rule: ' + 'b'.repeat(9800))
        await agent.submit({ ...input, clientMessageId: 'larger-rules', text: 'Use the new rules. '.repeat(50) }); await idle(agent)
        expect(calls).toHaveLength(3)
        expect(isCompactionSummaryContext(calls.at(-1)!)).toBe(true)
        const result = await state(agent)
        expect(result.compactions).toMatchObject([{ trigger: 'auto', status: 'failed', reason: '压缩后仍预计超出模型容量，保留原上下文。' }])
        expect(result.messages.at(-1)?.message).toMatchObject({ role: 'assistant', stopReason: 'error' })
      } finally { await agent.close(); lookup.mockRestore() }
    })
  })

  it('accumulates the long opening and multiple system updates before the automatic compression threshold', async () => {
    await projectFixture(async (cwd, path) => {
      const contexts: ModelContext[] = []
      const triggerTokens = 5200
      await writeFile(path, 'Opening project rules: ' + 'a'.repeat(9600))
      const agent = new AgentSession({ skillHome: directory, resolveDirectory: async () => cwd, tools: () => [tool],
        compaction: { triggerTokens, keepRecentTokens: 20 },
        stream: (_m, context) => { contexts.push(context); return output(reply(isCompactionSummaryContext(context) ? 'Summary of previous work.' : 'Completed the current discussion.')) },
      })
      try {
        const turn = async (index: number) => {
          await agent.submit({ ...input, clientMessageId: 'system-' + index, text: 'Discuss the latest rules.' })
          await idle(agent)
          return state(agent)
        }
        expect((await turn(1)).contextUsage!.breakdown.systemTokens).toBeGreaterThan(2400)
        await writeFile(path, 'Second rules: ' + 'b'.repeat(5200))
        const second = await turn(2)
        expect(second.contextUsage!.breakdown.systemTokens).toBeGreaterThan(3700)
        expect(second.compactions).toEqual([])
        await writeFile(path, 'Third rules: ' + 'c'.repeat(6800))
        const third = await turn(3)
        expect(third.compactions.at(-1)).toMatchObject({ trigger: 'auto', status: 'success' })
        expect(contexts.at(-1)?.systemPrompt).toContain('Third rules')
        expect(JSON.stringify(contexts.at(-1)?.messages)).toContain('Summary of previous work.')
      } finally { await agent.close() }
    })
  })
  it('手动摘要只整理聊天，下一条普通请求仍有说明和摘要', async () => {
    await projectFixture(async cwd => {
      const contexts: ModelContext[] = []
      const agent = new AgentSession({ skillHome: directory,
        resolveDirectory: async () => cwd, tools: () => [tool],
        compaction: { triggerTokens: 5000, keepRecentTokens: 100 },
        stream: (_m, context) => { contexts.push(context); return output(isCompactionSummaryContext(context) ? reply('旧任务摘要') : reply()) },
      })
      await seed(agent)
      const before = await state(agent)
      await agent.submit({ ...input, text: '/compact' }); await idle(agent)
      const after = await state(agent)
      expect(after.messages).toEqual(before.messages)
      expect(after.compactions[0]).toMatchObject({ trigger: 'manual', status: 'success' })
      expect(isCompactionSummaryContext(contexts[2])).toBe(true)
      expect(contexts[2].systemPrompt).toBe(contexts[0].systemPrompt)
      expect(contexts[2].tools).toEqual(contexts[0].tools)
      expect(JSON.stringify(contexts[2])).toContain('project-rule-original')
      await agent.submit({ ...input, text: '继续' }); await idle(agent)
      const next = contexts[3]
      expect(next.systemPrompt).toBe(contexts[0].systemPrompt)
      expect(next.systemPrompt).toContain('project-rule-original')
      expect(JSON.stringify(next.messages)).toContain('旧任务摘要')
      expect(JSON.stringify(next.messages)).toContain('继续')
    })
  })

  it('只有加入新版说明才触发自动压缩，后续请求带完整说明和摘要', async () => {
    await projectFixture(async (cwd, path) => {
      const contexts: ModelContext[] = []
      const triggerTokens = 3000
      const agent = new AgentSession({ skillHome: directory,
        resolveDirectory: async () => cwd, tools: () => [tool],
        compaction: { triggerTokens, keepRecentTokens: 100 },
        stream: (_m, context) => { contexts.push(context); return output(isCompactionSummaryContext(context) ? reply('已整理的旧聊天') : reply()) },
      })
      await seed(agent)
      const before = await state(agent)
      expect(contexts).toHaveLength(2)
      expect(before.contextUsage!.tokens!).toBeLessThan(triggerTokens)
      const expanded = 'project-rule-expanded\n' + 'z'.repeat(8000)
      await writeFile(path, expanded)
      await agent.submit({ ...input, text: '继续' }); await idle(agent)
      expect(contexts).toHaveLength(4)
      const [summary, next] = contexts.slice(2)
      expect(isCompactionSummaryContext(summary)).toBe(true)
      expect(summary.tools).toEqual(contexts[0].tools)
      expect(JSON.stringify(summary.messages.slice(0, -1))).not.toContain('project-rule-expanded')
      expect(next.systemPrompt).toContain(expanded)
      expect(JSON.stringify(next.messages)).toContain('已整理的旧聊天')
      const after = await state(agent)
      expect(after.compactions[0]).toMatchObject({ trigger: 'auto', status: 'success' })
      expect(after.contextUsage?.breakdown.systemTokens).toBe(estimateContextTokens(next, findModel(input.modelId)).systemTokens)
    })
  })

  it('超限压缩期间改写说明，恢复请求刷新一次且不重跑已完成工具', async () => {
    await projectFixture(async (cwd, path) => {
      const contexts: ModelContext[] = []
      const next = { provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'low' } as const
      let running = false, calls = 0
      const execute = vi.fn(async () => '已完成的工具结果')
      const agent = new AgentSession({ skillHome: directory,
        resolveDirectory: async () => cwd, tools: () => [{ ...tool, execute }],
        compaction: { triggerTokens: 10_000, keepRecentTokens: 100 },
        stream: (model, context, options) => {
          if (!running) return output(reply())
          expect(model.provider).toBe(next.provider)
          expect(options?.reasoningEffort).toBe(next.reasoningEffort)
          contexts.push(context)
          if (isCompactionSummaryContext(context)) return {
            result: async () => reply('恢复摘要'),
            async *[Symbol.asyncIterator]() {
              await writeFile(path, 'project-rule-recovered')
              yield { type: 'done', reason: 'stop', message: reply('恢复摘要') }
            },
          }
          calls++
          if (calls === 1) return output(reply('', { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'kept', name: 'read', arguments: {} }] }))
          if (calls === 2) return output(reply('', { stopReason: 'error', errorCode: 'context_overflow' }))
          return output(reply('已继续'))
        },
      })
      await seed(agent)
      running = true
      agent.selectModel(next)
      await agent.submit({ ...next, clientMessageId: 'switch-overflow', text: '继续任务' }); await idle(agent)
      expect(contexts).toHaveLength(4)
      expect(contexts[1].systemPrompt).toContain('project-rule-original')
      expect(isCompactionSummaryContext(contexts[2])).toBe(true)
      expect(contexts[2].systemPrompt).toContain('project-rule-original')
      expect(JSON.stringify(contexts[2])).not.toContain('project-rule-recovered')
      expect(contexts[3].systemPrompt).toContain('project-rule-recovered')
      expect(contexts[3].systemPrompt).not.toContain('project-rule-original')
      expect(JSON.stringify(contexts[3].messages)).toContain('恢复摘要')
      expect(contexts[3].messages.filter(message => message.role === 'toolResult').at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'kept' })
      expect(execute).toHaveBeenCalledTimes(1)
      expect((await state(agent)).compactions).toMatchObject([{ trigger: 'overflow', status: 'success' }])
    })
  })

  it('说明自身超限提示精简，并保留已接受的任务和工具成功结果', async () => {
    await projectFixture(async (cwd, path) => {
      const execute = vi.fn(async () => {
        await writeFile(path, 'x'.repeat(4_200_000))
        return '已修改说明'
      })
      const stream = vi.fn(() => output(reply('', { stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'kept', name: 'read', arguments: {} }] })))
      const agent = new AgentSession({ skillHome: directory, resolveDirectory: async () => cwd, tools: () => [{ ...tool, execute }], stream })
      await agent.submit({ ...input, text: '更新项目说明' }); await idle(agent)
      expect(stream).toHaveBeenCalledTimes(1)
      expect(execute).toHaveBeenCalledTimes(1)
      const after = await state(agent)
      expect(after.compactions).toEqual([])
      expect(after.messages.map(entry => entry.message)).toMatchObject([
        { role: 'user', content: '更新项目说明' },
        { role: 'assistant', stopReason: 'toolUse' },
        { role: 'toolResult', toolCallId: 'kept', isError: false, content: [{ text: '已修改说明' }] },
        { role: 'assistant', stopReason: 'error', errorMessage: expect.stringContaining('请精简项目说明') },
      ])
    })
  })
})

describe('里程碑 2 Feature 1 模型切换与容量', () => {
  const next = { provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'low' } as const
  const unavailable = '当前模型容量不足，无法继续这轮，请切换模型重新压缩。'
  const modelRequest = (clientMessageId: string, text: string) => ({ ...next, clientMessageId, text })

  it.each([
    { contextWindow: 2000, summary: '简短摘要', reason: '摘要请求预计超出模型容量。', calls: 0 },
    { contextWindow: 3100, summary: 's'.repeat(5900), reason: '压缩后仍预计超出模型容量，保留原上下文。', calls: 1 },
  ])('小容量模型失败后原历史仍可压缩和接续（$reason）', async ({ contextWindow, summary, reason, calls }) => {
    const models = await import('@agent-learning/model')
    const original = models.findModel
    const lookup = vi.spyOn(models, 'findModel').mockImplementation((id, provider) => {
      const model = original(id, provider)
      return model && provider === next.provider ? { ...model, contextWindow, maxTokens: 128 } : model
    })
    const requests: { provider: string; effort?: string; summary: boolean }[] = []
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 2600, keepRecentTokens: 100 },
      stream: (model, context, options) => {
        const isSummary = isCompactionSummaryContext(context)
        requests.push({ provider: model.provider, effort: options?.reasoningEffort, summary: isSummary })
        if (isSummary) return output(reply(model.provider === next.provider ? summary : 'A 整理过的旧事实'))
        return output(reply())
      },
    })
    try {
      await seed(agent)
      agent.selectModel(next)
      await agent.submit(modelRequest('small', '新的请求：' + 'u'.repeat(4200))); await idle(agent)
      const failed = await state(agent)
      expect(failed.messages.at(-1)?.message).toMatchObject({ stopReason: 'error', errorMessage: unavailable })
      expect(failed.compactions.at(-1)).toMatchObject({ status: 'failed', reason })
      expect(requests.filter(entry => entry.provider === next.provider)).toEqual(
        Array.from({ length: calls }, () => ({ provider: next.provider, effort: 'low', summary: true })),
      )
      agent.selectModel({ provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' })
      await agent.submit({ ...input, clientMessageId: 'manual', text: '/compact' }); await idle(agent)
      expect((await state(agent)).compactions.at(-1)).toMatchObject({ status: 'success', summary: 'A 整理过的旧事实' })
      agent.selectModel(next)
      await agent.submit(modelRequest('retry', '请继续')); await idle(agent)
      expect((await state(agent)).messages.at(-1)?.message).toMatchObject({ stopReason: 'stop' })
      expect(requests.at(-1)).toEqual({ provider: next.provider, effort: 'low', summary: false })
    } finally { await agent.close(); lookup.mockRestore() }
  })

  it('切换后由新模型按自己的档位自动压缩并续做', async () => {
    const requests: { provider: string; effort?: string; messages: ModelContext['messages']; compact: boolean }[] = []
    const agent = createSession({ tools: [tool], compaction: { triggerTokens: 2400, keepRecentTokens: 100 },
      stream: (model, context, options) => {
        const compact = isCompactionSummaryContext(context)
        requests.push({ provider: model.provider, effort: options?.reasoningEffort, messages: context.messages, compact })
        return output(compact ? reply('新模型的摘要') : reply())
      },
    })
    try {
      await seed(agent)
      agent.selectModel(next)
      await agent.submit(modelRequest('cross-model', 'b'.repeat(5000))); await idle(agent)
      const switched = requests.filter(entry => entry.provider === next.provider)
      expect(switched.map(item => [item.effort, item.compact])).toEqual([['low', true], ['low', false]])
      expect(JSON.stringify(switched.at(-1)?.messages)).toContain('新模型的摘要')
      expect((await state(agent)).messages[0]?.message.content).toBe(input.text)
    } finally { await agent.close() }
  })
})

it('运行中改选模型后，当前工具回填和自动摘要继续用原模型与档位', async () => {
  const first = { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'low' } as const
  const next = { provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'low' } as const
  const started = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const execute = vi.fn(async () => '本轮真实工具结果')
  const requests: { provider: string; effort?: string; compact: boolean; context: ModelContext }[] = []
  const agent = createSession({ tools: [{ ...tool, execute }], compaction: { triggerTokens: 4000, keepRecentTokens: 100 },
    stream: (model, context, options) => {
      const compact = isCompactionSummaryContext(context)
      requests.push({ provider: model.provider, effort: options?.reasoningEffort, compact, context })
      if (!compact && context.messages.at(-1)?.content === '现在调用工具') {
        const call = reply('', { stopReason: 'toolUse', usage: { input: 5500 }, content: [
          { type: 'toolCall', id: 'once', name: 'read', arguments: {} },
        ] })
        return {
          result: async () => call,
          async *[Symbol.asyncIterator]() {
            started.resolve()
            await release.promise
            yield { type: 'done', reason: 'toolUse', message: call }
          },
        }
      }
      return output(compact ? reply('原模型完成自动压缩') : reply())
    },
  })
  try {
    await seed(agent)
    agent.selectModel(first)
    const count = requests.length
    await agent.submit({ ...first, clientMessageId: 'pinned', text: '现在调用工具' })
    await started.promise
    agent.selectModel(next)
    await expect(agent.submit({ ...next, clientMessageId: 'early', text: '过早发送' })).rejects.toMatchObject({ code: 'busy' })
    release.resolve()
    await idle(agent)
    expect(execute).toHaveBeenCalledOnce()
    expect(requests.slice(count).map(item => [item.provider, item.effort, item.compact])).toEqual([
      ['deepseek', 'low', false], ['deepseek', 'low', true], ['deepseek', 'low', false],
    ])
    expect(JSON.stringify(requests.at(-1)?.context.messages)).toContain('本轮真实工具结果')
    await agent.submit({ ...next, clientMessageId: 'next', text: '现在用下一家' }); await idle(agent)
    expect(requests.at(-1)).toMatchObject({ provider: next.provider, effort: 'low' })
  } finally { release.resolve(); await agent.close() }
})

it('整体替换压缩配置后，下一次运行显示新的自动压缩线', async () => {
  const options = {
    skillHome: directory, resolveDirectory: async () => directory, tools: () => [], stream: () => output(reply()),
    compaction: { triggerTokens: 50_000, keepRecentTokens: 100 },
  }
  const agent = new AgentSession(options)
  try {
    await agent.submit(input); await idle(agent)
    expect((await state(agent)).contextUsage?.compactionTriggerTokens).toBe(50_000)
    options.compaction = { triggerTokens: 20_000, keepRecentTokens: 100 }
    await agent.submit({ ...input, clientMessageId: 'next' }); await idle(agent)
    expect((await state(agent)).contextUsage?.compactionTriggerTokens).toBe(20_000)
  } finally { await agent.close() }
})

it('defaults auto-compaction trigger to 80% of contextWindow (clamped by safe input budget) and reports it in contextUsage', async () => {
  const models = await import('@agent-learning/model')
  const original = models.findModel
  let reportedInput: number | undefined
  let summaries = 0
  let windowSize = 1_000_000
  let maxOutput = 65_536
  const lookup = vi.spyOn(models, 'findModel').mockImplementation((...args) => {
    const model = original(...args)
    return model ? { ...model, contextWindow: windowSize, maxTokens: maxOutput } : model
  })
  const agent = createSession({
    tools: [tool],
    stream: (_model, context) => {
      if (isCompactionSummaryContext(context)) {
        summaries++
        return output(reply('已按 80% 线自动压缩。'))
      }
      return output(reply(undefined, reportedInput === undefined ? {} : { usage: { input: reportedInput } }))
    },
  })
  try {
    await agent.submit({ ...input, clientMessageId: 'first', text: '旧消息。'.repeat(12_000) }); await idle(agent)
    const afterFirst = await state(agent)
    expect(afterFirst.contextUsage?.contextWindow).toBe(1_000_000)
    expect(afterFirst.contextUsage?.compactionTriggerTokens).toBe(800_000)
    expect(summaries).toBe(0)

    reportedInput = 750_000
    await agent.submit({ ...input, clientMessageId: 'below-80', text: '继续靠近 80% 线。'.repeat(12_000) }); await idle(agent)
    expect(summaries).toBe(0)

    reportedInput = 805_000
    await agent.submit({ ...input, clientMessageId: 'seed-over-80', text: '本轮跨过 80% 线。' }); await idle(agent)
    expect(summaries).toBe(0)

    reportedInput = undefined
    await agent.submit({ ...input, clientMessageId: 'trigger-auto', text: '下一轮触发自动压缩。' }); await idle(agent)
    expect(summaries).toBe(1)
    expect((await state(agent)).compactions.at(-1)).toMatchObject({ trigger: 'auto', status: 'success' })

    // When maxTokens consumes more than 20% of contextWindow, inputBudget - margin caps the trigger safely.
    windowSize = 100_000
    maxOutput = 50_000
    await agent.submit({ ...input, clientMessageId: 'small-budget', text: '检查安全上限。' }); await idle(agent)
    expect((await state(agent)).contextUsage?.compactionTriggerTokens).toBe(43_750)
  } finally {
    await agent.close()
    lookup.mockRestore()
  }
})
