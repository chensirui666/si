import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, ModelContext, ModelEventStream, ModelStreamOptions, ToolCall } from '@agent-learning/model'
import { createModelStream, findModel } from '@agent-learning/model'
import { validateMcpArguments } from '@agent-learning/mcp'
import { expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import type { McpToolBinding } from '../src/mcp/manager.js'
import { SessionStore } from '../src/session-store.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'

const summary = { id: 'cache', workspaceId: 'workspace', name: 'Cache fixture', createdAt: new Date(0).toISOString() }
const server = (id: string) => ({ id, name: id, instructions: 'Discover ' + id + ' records.' })
function binding(serverId: string, name: string, description: string, parameter = 'id'): McpToolBinding {
  return { serverId, credentialRef: serverId + '-credential', name: `mcp__${serverId}__${name}`, revision: 1, tool: {
    name, description, inputSchema: { type: 'object', properties: { [parameter]: { type: 'integer' } }, required: [parameter], additionalProperties: false },
  } }
}
const issue = binding('issues', 'issue_read', 'Read the ticket.', 'issue_number')
const comment = binding('issues', 'comment_read', 'Read the comment.')
const readyTool = binding('baseline', 'lookup', 'Find the record.')
const call = (id: string, name: string, args: ToolCall['arguments'] = {}): ToolCall => ({ id, type: 'toolCall', name, arguments: args })
const search = (query: string, id = 'search') => call(id, 'tool_search', { query, limit: 1 })
const text = (value = 'Finished.') => ({ type: 'text' as const, text: value })
const systems = (context: ModelContext) => context.messages.filter(message => message.role === 'system')

async function flashPayload(context: ModelContext) {
  let payload!: { system: unknown; messages: Record<string, unknown>[]; tools: Record<string, unknown>[] }
  const stream = createModelStream({ readApiKey: async () => 'fixture-key' }, { fetch: async (_url, init) => {
    payload = JSON.parse(String(init?.body))
    const frames = [
      { type: 'message_start', message: { id: 'fixture', type: 'message', role: 'assistant', model: 'deepseek-flash', content: [], usage: { input_tokens: 0, output_tokens: 0 } } },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' } },
      { type: 'message_stop' },
    ]
    return new Response(frames.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  } })
  expect((await stream(findModel('deepseek-flash')!, context).result()).stopReason).toBe('stop')
  return payload
}

async function createFixture(options: Pick<ConstructorParameters<typeof AgentSession>[0], 'extensions' | 'titleStream' | 'compaction' | 'tools'> = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-cache-session-'))
  const path = join(cwd, 'sessions.sqlite')
  const runtime = new ToolRuntime()
  const requests: { context: ModelContext; options?: ModelStreamOptions; answer: (message: AssistantMessage) => void }[] = []
  let store = SessionStore.open(path)
  store.save(summary.id, { summary })
  let directory = [readyTool]
  let servers = [server('baseline')]
  let discovery: ((signal: AbortSignal) => Promise<void>) | undefined
  let beforeDispatch: ((tool: McpToolBinding) => Promise<void>) | undefined
  const remote = vi.fn(async (tool: McpToolBinding, args: object) => ({
    content: [{ type: 'text' as const, text: `Remote ${tool.tool.name}: ${JSON.stringify(args)}` }],
  }))
  function open() {
    return new AgentSession({
      resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary, history: store.loadSession(summary.id) },
      tools: dir => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, dir),
      ...options,
      mcp: {
        listDiscoveryServers: () => servers,
        listToolsForAgent: () => directory,
        isCurrentTool: tool => directory.includes(tool),
        subscribeToolCatalog: () => () => {},
        waitForToolDiscovery: async signal => { await discovery?.(signal) },
        async callTool(tool, args, _signal, checkPermission) {
          await beforeDispatch?.(tool)
          checkPermission()
          if (!directory.includes(tool)) throw Object.assign(new Error('MCP tool unavailable.'), { code: 'mcp_unavailable' })
          if (!validateMcpArguments(tool.tool.inputSchema, args)) throw new Error('Invalid tool arguments.')
          return remote(tool, args)
        },
      },
      stream: (model, context, options): ModelEventStream => {
        const { resolve, promise } = Promise.withResolvers<AssistantMessage>()
        const cancel = () => resolve({ role: 'assistant', content: [], api: model.api, model: model.id,
          provider: model.provider, timestamp: Date.now(), stopReason: 'aborted' })
        requests.push({ context, options, answer: resolve })
        const signal = options?.signal
        if (signal?.aborted) cancel()
        else signal?.addEventListener('abort', cancel, { once: true })
        return {
          result: () => promise,
          async *[Symbol.asyncIterator]() {
            try {
              const message = await promise
              if (message.stopReason === 'error' || message.stopReason === 'aborted') {
                yield { type: 'error', reason: message.stopReason, error: message }
              } else yield { type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }
            } finally { signal?.removeEventListener('abort', cancel) }
          },
        }
      },
    })
  }
  let session = open()
  let offset = 0, inputId = 0
  const selection = { modelId: 'deepseek-flash' }
  const submit = (value: string) => session.submit({ ...selection, clientMessageId: 'input-' + ++inputId, text: value })
  const next = async () => {
    const index = offset++
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index), { interval: 10, timeout: 3000 })
    return requests[index]!
  }
  function reply(request: Awaited<ReturnType<typeof next>>, ...content: AssistantMessage['content']) {
    request.answer({ role: 'assistant', api: 'anthropic-messages', model: selection.modelId, provider: 'deepseek',
      timestamp: Date.now(), content, stopReason: content.some(item => item.type === 'toolCall') ? 'toolUse' : 'stop' })
  }
  const fail = (request: Awaited<ReturnType<typeof next>>) => request.answer({
    role: 'assistant', api: 'anthropic-messages', model: selection.modelId, provider: 'deepseek', timestamp: Date.now(),
    content: [], stopReason: 'error', failure: { kind: 'internal', retryAt: Date.now() },
  })
  const readSnapshot = async () => {
    const subscription = session.subscribe(new AbortController().signal)
    try {
      const item = (await subscription.next()).value
      if (item?.type !== 'snapshot') throw new Error('Expected a conversation snapshot')
      return item.snapshot
    } finally { await subscription.return(undefined) }
  }
  const idle = () => vi.waitFor(async () => {
    const state = await readSnapshot()
    expect(state.running).toBeNull()
    return state
  }, { interval: 10, timeout: 3000 })
  const turn = async (value: string) => {
    await submit(value)
    const request = await next()
    reply(request, text())
    await idle()
    return request.context
  }
  return {
    cwd, submit, next, reply, fail, idle, turn, remote, readSnapshot,
    get session() { return session }, get store() { return store },
    setDirectory(nextTools: McpToolBinding[]) { directory = nextTools },
    setServers(nextServers: ReturnType<typeof server>[]) { servers = nextServers },
    setDiscovery(wait: typeof discovery) { discovery = wait },
    setBeforeDispatch(wait: typeof beforeDispatch) { beforeDispatch = wait },
    async restart() { await session.close(); store.close(); store = SessionStore.open(path); session = open() },
    async close() {
      try { await session.close() }
      finally { store.close(); await runtime.close(); await rm(cwd, { recursive: true, force: true }) }
    },
  }
}

it('01–03/06–08/19 目录介绍、搜索批次、续步重试与 SQLite 原位复原', async () => {
  const f = await createFixture()
  try {
    await f.turn('Warm opening.')
    const warm = await f.turn('Keep the initial prefix.')
    f.setDirectory([readyTool, issue, comment])
    f.setServers([server('baseline'), server('issues')])
    await f.submit('Find the issue and the comment.')
    const introduced = await f.next()
    expect(introduced.context.messages.slice(0, warm.messages.length)).toEqual(warm.messages)
    expect(systems(introduced.context)[0]).toEqual(systems(warm)[0])
    expect(systems(introduced.context)[0]?.sections?.mcp).not.toContain('Discover issues')
    expect(systems(introduced.context).slice(1)).toMatchObject([{ sections: { mcp: expect.stringContaining('Discover issues') } }])
    expect(introduced.context.tools?.map(tool => tool.name)).not.toContain(issue.name)
    f.reply(introduced, search(issue.name), call('guessed', issue.name, { issue_number: 3 }))
    const enabled = await f.next()
    expect(f.remote).not.toHaveBeenCalled()
    expect(enabled.context.messages.slice(-2)).toMatchObject([
      { role: 'toolResult', toolCallId: 'guessed', isError: true },
      { role: 'system', toolsAdded: [{ name: issue.name }] },
    ])
    expect(enabled.context.tools?.map(tool => tool.name)).not.toContain(comment.name)
    f.fail(enabled)
    const retry = await f.next()
    expect(retry.context).toEqual(enabled.context)
    expect(retry.options?.sessionId).toBe(summary.id)
    f.reply(retry, call('issue-ok', issue.name, { issue_number: 3 }), search(comment.name, 'comment-search'))
    const settled = await f.next()
    expect(f.remote).toHaveBeenCalledExactlyOnceWith(issue, { issue_number: 3 })
    expect(settled.context.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'issue-ok', isError: false }))
    expect(settled.context.tools?.map(tool => tool.name).slice(-2)).toEqual([issue.name, comment.name])
    f.reply(settled, text())
    await f.idle()
    const first = await f.turn('First follow-up.')
    const originalWire = await flashPayload(first)
    f.setDirectory([comment, issue, readyTool])
    const reordered = await f.turn('Second follow-up.')
    await f.restart()
    await f.submit('Follow up after restart.')
    const reopened = await f.next()
    for (const context of [reordered, reopened.context]) {
      expect(context.tools).toEqual(first.tools)
      expect(context.messages.slice(0, first.messages.length)).toEqual(first.messages)
      expect(systems(context)).toEqual(systems(settled.context))
      const wire = await flashPayload(context)
      expect(wire.system).toEqual(originalWire.system)
      expect(wire.tools).toEqual(originalWire.tools)
      expect(wire.messages.slice(0, originalWire.messages.length)).toEqual(originalWire.messages)
      expect(JSON.stringify(wire.messages)).toContain('comment-search')
    }
    expect(reopened.options?.sessionId).toBe(summary.id)
    f.reply(reopened, call('reopened-call', issue.name, { issue_number: 4 }))
    const result = await f.next()
    expect(result.context.messages.at(-1)).toMatchObject({ toolCallId: 'reopened-call', isError: false })
    f.reply(result, text())
    await f.idle()
  } finally { await f.close() }
}, 15_000)

it('08 reopens SQLite after saving the search batch and stopping before the continuation dispatch', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let stopAfterBatch = true
  const f = await createFixture({ extensions: [{ path: 'hold-before-provider', entry(api) {
    api.on('context', async event => {
      if (stopAfterBatch && event.messages.some(message => message.role === 'toolResult' && message.toolCallId === 'checkpoint-search')) {
        entered.resolve()
        await release.promise
      }
    })
  } }] })
  try {
    await f.submit('Load the fixture lookup.')
    f.reply(await f.next(), search(readyTool.name, 'checkpoint-search'), call('same-batch-guess', readyTool.name, { id: 1 }))
    await entered.promise
    const saved = f.store.loadSession(summary.id)!.messages
    expect(saved.slice(-3).map(entry => entry.message)).toMatchObject([
      { role: 'toolResult', toolCallId: 'checkpoint-search', isError: false },
      { role: 'toolResult', toolCallId: 'same-batch-guess', isError: true },
      { role: 'system', toolsAdded: [{ name: readyTool.name }] },
    ])
    expect(f.store.listMcpToolLoads(summary.id)).toMatchObject([{ remoteToolName: readyTool.tool.name }])
    const stopping = f.session.abort((await f.readSnapshot()).running!.runId)
    release.resolve()
    await stopping
    stopAfterBatch = false
    await f.restart()
    await f.submit('Run the already disclosed lookup.')
    const reopened = await f.next()
    const wire = await flashPayload(reopened.context)
    const results = wire.messages.findIndex(message => JSON.stringify(message).includes('checkpoint-search') && JSON.stringify(message).includes('tool_result'))
    const addition = wire.messages.findIndex(message => message.role === 'system' && JSON.stringify(message).includes('tool_addition'))
    expect(results).toBeGreaterThanOrEqual(0)
    expect(addition).toBe(results + 1)
    expect(wire.tools).toContainEqual(expect.objectContaining({ name: readyTool.name, defer_loading: true }))
    f.reply(reopened, call('reopened-direct', readyTool.name, { id: 1 }))
    f.reply(await f.next(), text())
    await f.idle()
    expect(f.remote).toHaveBeenCalledExactlyOnceWith(readyTool, { id: 1 })
  } finally { release.resolve(); await f.close() }
}, 15_000)

it('08 reopens an incomplete batch after an early search result and enables the tool after all wire results', async () => {
  const hold = vi.fn(async () => 'Unexpected execution.')
  const f = await createFixture({
    tools: () => [{ name: 'hold', description: 'Hold the batch.', parameters: { type: 'object' }, executionMode: 'sequential', execute: hold }],
  })
  const stopped = Promise.withResolvers<Promise<void>>()
  const save = f.store.save.bind(f.store)
  const checkpoint = vi.spyOn(f.store, 'save').mockImplementation((sessionId, data) => {
    const result = save(sessionId, data)
    if (data.messages?.some(({ message }) => message.role === 'toolResult' && message.toolCallId === 'early-search')) {
      stopped.resolve(f.session.abort(f.session.activeRunId!).then(() => {}))
    }
    return result
  })
  try {
    await f.submit('Search, then run the other tool.')
    f.reply(await f.next(), search(readyTool.name, 'early-search'), call('later-call', 'hold'))
    await stopped.promise
    expect(f.store.listMcpToolLoads(summary.id)).toMatchObject([{ remoteToolName: readyTool.tool.name }])
    const batch = f.store.loadSession(summary.id)!.messages.filter(entry => entry.toolCall || entry.mcpActivationFor)
    expect(batch.map(entry => entry.message)).toMatchObject([
      { role: 'toolResult', toolCallId: 'early-search', isError: false },
      { role: 'system', toolsAdded: [{ name: readyTool.name }] },
    ])
    expect(hold).not.toHaveBeenCalled()
    checkpoint.mockRestore()
    await f.restart()
    await f.submit('Use the lookup that was just loaded.')
    const request = await f.next()
    const wire = await flashPayload(request.context)
    const index = wire.messages.findIndex(message => JSON.stringify(message).includes('tool_result') && JSON.stringify(message).includes('early-search'))
    expect(index).toBeGreaterThanOrEqual(0)
    expect(wire.messages[index].content).toMatchObject([
      { type: 'tool_result', tool_use_id: 'early-search' },
      { type: 'tool_result', tool_use_id: 'later-call', is_error: true },
    ])
    expect(wire.messages[index + 1]).toMatchObject({ role: 'system', content: [{ type: 'tool_addition', tool: { name: readyTool.name } }] })
    expect(wire.tools).toContainEqual(expect.objectContaining({ name: readyTool.name, defer_loading: true }))
    f.reply(request, call('reopened-use', readyTool.name, { id: 1 }))
    f.reply(await f.next(), text())
    await f.idle()
    expect(f.remote).toHaveBeenCalledExactlyOnceWith(readyTool, { id: 1 })
  } finally { checkpoint.mockRestore(); await f.close() }
}, 15_000)

it.each(['tool deletion', 'disconnect', 'credential revocation'])('10 blocks a queued call after %s and preserves the sibling call', async (change) => {
  const f = await createFixture()
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  try {
    f.setDirectory([readyTool, issue])
    f.setServers([server('baseline'), server('issues')])
    await f.submit('Load tools from both services.')
    f.reply(await f.next(), search(readyTool.name, 'load-baseline'), search(issue.name, 'load-issues'))
    f.reply(await f.next(), call('old-success', issue.name, { issue_number: 1 }))
    f.reply(await f.next(), text())
    await f.idle()
    f.setBeforeDispatch(async tool => {
      if (tool === issue) { entered.resolve(); await release.promise }
    })
    await f.submit('Use both loaded tools.')
    f.reply(await f.next(), call('affected', issue.name, { issue_number: 2 }), call('unaffected', readyTool.name, { id: 2 }))
    await entered.promise
    f.setDirectory([readyTool])
    if (change === 'tool deletion') {
      f.store.reconcileMcpToolLoads({ serverId: issue.serverId, credentialRef: issue.credentialRef, remoteToolNames: [] })
    } else {
      f.setServers([server('baseline')])
      if (change === 'credential revocation') f.store.pruneMcpToolLoads([readyTool])
    }
    release.resolve()
    const results = await f.next()
    expect(results.context.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ toolCallId: 'old-success', isError: false }),
      expect.objectContaining({ toolCallId: 'affected', isError: true }),
      expect.objectContaining({ toolCallId: 'unaffected', isError: false }),
    ]))
    expect(f.remote.mock.calls).toEqual([[issue, { issue_number: 1 }], [readyTool, { id: 2 }]])
    f.reply(results, search(issue.name, 'find-removed'))
    const noMatch = await f.next()
    expect(noMatch.context.tools?.map(tool => tool.name)).not.toContain(issue.name)
    expect(JSON.stringify(noMatch.context.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'find-removed'))).not.toContain(issue.name)
    f.reply(noMatch, text())
    await f.idle()
  } finally { release.resolve(); await f.close() }
}, 15_000)

it('13–18 未加载更新、已加载换参数、改名、重试和重开', async () => {
  const f = await createFixture()
  try {
    f.setServers([server('issues')])
    f.setDirectory([issue])
    const before = await f.turn('Baseline.')
    const newDescription = { ...issue, revision: 2, tool: { ...issue.tool, description: 'Read a defect.' } }
    f.setDirectory([newDescription])
    const updated = await f.turn('After catalog refresh.')
    expect(updated.messages.slice(0, before.messages.length)).toEqual(before.messages)
    expect(updated.tools).toEqual(before.tools)
    expect(systems(updated)).toEqual(systems(before))
    await f.submit('Look for defect.')
    f.reply(await f.next(), search('defect'))
    const loaded = await f.next()
    expect(loaded.context.tools).toContainEqual(expect.objectContaining({ name: issue.name, description: 'Read a defect.' }))
    f.reply(loaded, call('original', issue.name, { issue_number: 1 }))
    f.reply(await f.next(), text())
    await f.idle()

    const changed = { ...binding('issues', 'issue_read', 'Read a defect by ID.'), revision: 3 }
    f.setDirectory([changed])
    await f.submit('Use the current argument schema.')
    const changedRequest = await f.next()
    expect(systems(changedRequest.context).at(-1)).toMatchObject({ toolsAdded: [{ name: issue.name, parameters: { required: ['id'] } }] })
    f.reply(changedRequest, call('old-args', issue.name, { issue_number: 2 }), call('new-args', issue.name, { id: 2 }))
    const paired = await f.next()
    expect(paired.context.messages.filter(message => message.role === 'toolResult').slice(-2)).toMatchObject([
      { toolCallId: 'old-args', isError: true }, { toolCallId: 'new-args', isError: false },
    ])
    expect(f.remote.mock.calls.map(([, args]) => args)).toEqual([{ issue_number: 1 }, { id: 2 }])
    f.reply(paired, text())
    await f.idle()

    const renamed = binding('issues', 'defect_read', 'Read the renamed defect.')
    f.setDirectory([renamed])
    f.store.reconcileMcpToolLoads({ serverId: renamed.serverId, credentialRef: renamed.credentialRef, remoteToolNames: [renamed.tool.name] })
    await f.submit('Check the updated catalog.')
    const removed = await f.next()
    expect(systems(removed.context).at(-1)).toMatchObject({ toolsRemoved: [{ name: issue.name }] })
    f.fail(removed)
    const retry = await f.next()
    expect(retry.context).toEqual(removed.context)
    f.reply(retry, call('obsolete', issue.name, { id: 2 }), search('defect_read', 'rename-search'))
    const newTool = await f.next()
    expect(newTool.context.messages).toContainEqual(expect.objectContaining({ toolCallId: 'obsolete', isError: true }))
    expect(f.remote).toHaveBeenCalledTimes(2)
    f.reply(newTool, call('new-name', renamed.name, { id: 2 }))
    f.reply(await f.next(), text())
    await f.idle()
    await f.restart()
    await f.submit('Try the old name after reopening.')
    const reopened = await f.next()
    expect(reopened.context.tools?.map(tool => tool.name)).not.toContain(issue.name)
    expect(reopened.context.messages).toContainEqual(expect.objectContaining({ toolCallId: 'original', isError: false }))
    f.reply(reopened, call('obsolete-after-reopen', issue.name, { id: 2 }))
    const final = await f.next()
    expect(final.context.messages.at(-1)).toMatchObject({ toolCallId: 'obsolete-after-reopen', isError: true })
    expect(f.remote).toHaveBeenCalledTimes(3)
    f.reply(final, text())
    await f.idle()
  } finally { await f.close() }
}, 15_000)

it('09 空结果和取消搜索在持久化历史中不启用工具', async () => {
  const f = await createFixture()
  try {
    await f.submit('Look for an unavailable tool.')
    f.reply(await f.next(), search('xyz-missing'))
    const miss = await f.next()
    expect(miss.context.messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'search' })
    expect(systems(miss.context)).toHaveLength(1)
    f.reply(miss, text())
    await f.idle()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.setDirectory([])
    f.setDiscovery(async () => { entered.resolve(); await release.promise })
    await f.submit('Search again while the directory loads.')
    f.reply(await f.next(), search('lookup', 'cancelled-search'))
    await entered.promise
    const stopping = f.session.abort((await f.readSnapshot()).running!.runId)
    f.setDirectory([readyTool])
    release.resolve()
    await stopping
    await f.idle()
    expect(f.store.listMcpToolLoads(summary.id)).toEqual([])
    const followup = await f.turn('Keep chatting.')
    expect(followup.tools?.map(tool => tool.name)).not.toContain(readyTool.name)
    expect(systems(followup).flatMap(message => message.toolsAdded ?? []).map(tool => tool.name)).not.toContain(readyTool.name)
  } finally { await f.close() }
}, 15_000)

it('26/30/31/33 冻结 MCP 声明，重试用原上下文并按当前权限拦截', async () => {
  const f = await createFixture()
  try {
    await f.submit('Load a lookup tool.')
    f.reply(await f.next(), search('lookup'))
    const opened = await f.next()
    f.reply(opened, call('lookup-origin', readyTool.name, { id: 1 }))
    f.reply(await f.next(), text())
    await f.idle()

    await f.submit('/plan')
    await f.submit('Investigate without executing.')
    const planning = await f.next()
    expect(planning.context.tools).toEqual(opened.context.tools)
    expect(systems(planning.context).at(-1)).toMatchObject({ sections: { plan: expect.stringContaining('Plan mode is active') } })
    f.reply(planning, search('lookup', 'planned-search'), call('planned-mcp', readyTool.name, { id: 2 }))
    const planResult = await f.next()
    expect(planResult.context.messages.filter(message => message.role === 'toolResult').slice(-2)).toMatchObject([
      { toolCallId: 'planned-search', isError: true }, { toolCallId: 'planned-mcp', isError: true },
    ])
    expect(f.remote).toHaveBeenCalledTimes(1)
    f.reply(planResult, text())
    await f.idle()
    await f.submit('/plan off')
    await f.submit('Try to write a note.')
    const ordinary = await f.next()
    f.session.selectPermissionMode('read-only')
    f.fail(ordinary)
    const retry = await f.next()
    expect(retry.context).toEqual(ordinary.context)
    f.reply(retry, call('write-denied', 'write', { path: 'blocked.txt', content: 'blocked' }), call('mcp-denied', readyTool.name, { id: 3 }))
    const restricted = await f.next()
    for (const removed of ['write', 'bash', 'tool_search', readyTool.name]) {
      expect(restricted.context.tools?.map(tool => tool.name)).not.toContain(removed)
    }
    expect(systems(restricted.context)[0]?.sections?.mcp).toBeUndefined()
    expect(restricted.context.messages).toContainEqual(expect.objectContaining({ toolCallId: 'lookup-origin', isError: false }))
    expect(restricted.context.messages.filter(message => message.role === 'toolResult').slice(-2)).toMatchObject([
      { toolCallId: 'write-denied', isError: true }, { toolCallId: 'mcp-denied', isError: true },
    ])
    await expect(readFile(join(f.cwd, 'blocked.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    f.reply(restricted, text())
    await f.idle()
    f.setDirectory([issue])
    f.setServers([server('issues')])
    f.store.pruneMcpToolLoads([issue])
    f.session.selectPermissionMode('normal')
    await f.submit('Try the revoked tool.')
    const restored = await f.next()
    expect(restored.context.tools?.map(tool => tool.name)).not.toContain(readyTool.name)
    expect(systems(restored.context)[0]).toEqual(systems(restricted.context)[0])
    expect(systems(restored.context).at(-1)?.sections?.mcp).toContain('Discover issues')
    expect(systems(restored.context).at(-1)?.sections?.mcp).not.toContain('Discover baseline')
    f.reply(restored, call('revoked-after-restore', readyTool.name, { id: 3 }), search('lookup', 'revoked-search'))
    const denied = await f.next()
    expect(denied.context.messages).toContainEqual(expect.objectContaining({ toolCallId: 'revoked-after-restore', isError: true }))
    const searchResult = denied.context.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'revoked-search')
    expect(searchResult).toBeDefined()
    expect(JSON.stringify(searchResult)).not.toContain(readyTool.name)
    expect(f.remote).toHaveBeenCalledTimes(1)
    f.reply(denied, text())
    await f.idle()

    f.session.selectPermissionMode('read-only')
    await f.turn('Use the read-only baseline again.')
    await f.submit('/plan')
    f.session.selectPermissionMode('normal')
    await f.submit('Normal permission with planning still active.')
    f.reply(await f.next(), call('plan-still-blocks', 'write', { path: 'plan.txt', content: 'forbidden' }))
    const stillPlanning = await f.next()
    expect(stillPlanning.context.messages.at(-1)).toMatchObject({ toolCallId: 'plan-still-blocks', isError: true })
    await expect(readFile(join(f.cwd, 'plan.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
    f.reply(stillPlanning, text())
    await f.idle()
  } finally { await f.close() }
}, 15_000)

it('28 工具批次开始后退出计划，Code Mode 和直接写入仍被拦截', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const f = await createFixture({ extensions: [{ path: 'plan-fixture', entry(api) {
    api.on('tool_call', async event => {
      if (event.toolName === 'codemode') { entered.resolve(); await release.promise }
    })
  } }] })
  try {
    const path = join(f.cwd, 'note.txt')
    await writeFile(path, 'original')
    await f.submit('/plan')
    await f.submit('Review the note.')
    f.reply(await f.next(), call('read-note', 'read', { path: 'note.txt' }))
    const afterRead = await f.next()
    expect(afterRead.context.messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'read-note', isError: false })
    f.reply(afterRead, call('nested', 'codemode', { code: 'return await callTool("write", {path:"note.txt", content:"nested"});' }),
      call('direct', 'write', { path: 'note.txt', content: 'direct' }))
    await entered.promise
    await f.submit('/plan off')
    release.resolve()
    const second = await f.next()
    for (const id of ['nested', 'direct']) {
      expect(second.context.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: id, isError: true }))
    }
    expect(await readFile(path, 'utf8')).toBe('original')
    expect(systems(second.context).at(-1)?.sections?.plan).toContain('Plan mode ended.')
    f.reply(second, call('write-after-exit', 'write', { path: 'note.txt', content: 'allowed' }))
    f.reply(await f.next(), text())
    await f.idle()
    expect(await readFile(path, 'utf8')).toBe('allowed')
  } finally { release.resolve(); await f.close() }
}, 15_000)

it('35 title, goal judgment and compaction use independent IDs and disable cache retention', async () => {
  const titles: (ModelStreamOptions | undefined)[] = []
  const f = await createFixture({
    compaction: { triggerTokens: 80_000, keepRecentTokens: 4 },
    titleStream: (model, _context, options) => {
      titles.push(options)
      const message: AssistantMessage = { role: 'assistant', content: [text('Fixture title')], stopReason: 'stop', timestamp: 1,
        model: model.id, provider: model.provider, api: model.api }
      return { async result() { return message }, async *[Symbol.asyncIterator]() { yield { type: 'done', message, reason: 'stop' } } }
    },
  })
  try {
    await f.submit('/goal Verify the sample. ' + 'Earlier project details. '.repeat(300))
    const first = await f.next()
    f.reply(first, text('Verified the requested sample.'))
    const judge = await f.next()
    expect(judge.context.systemPrompt).toContain('GOAL_VERDICT')
    f.reply(judge, text('{"verdict":"done","reason":"Verified.","evidence":[]}'))
    await vi.waitFor(async () => expect((await f.readSnapshot()).goal?.status).toBe('done'), { timeout: 3000 })
    await f.submit('/compact')
    const compact = await f.next()
    expect(compact.context.systemPrompt).toContain('You summarize conversation history for a coding agent.')
    f.reply(compact, text('Summary of the earlier project details.'))
    await f.idle()
    await f.submit('Follow up using the summary.')
    const followup = await f.next()
    for (const request of [first, followup]) expect(request.options?.sessionId).toBe(summary.id)
    expect(titles).toHaveLength(1)
    const auxiliary = [titles[0], judge.options, compact.options]
    expect(auxiliary.map(options => options?.cacheRetention)).toEqual(['none', 'none', 'none'])
    expect(auxiliary.map(options => options?.sessionId)).toEqual([
      expect.stringMatching(/^title:/), expect.stringMatching(/^goal-judge:/), expect.stringMatching(/^compaction:/),
    ])
    expect(new Set(auxiliary.map(options => options?.sessionId)).size).toBe(3)
    f.reply(followup, text())
    await f.idle()
  } finally { await f.close() }
}, 15_000)
