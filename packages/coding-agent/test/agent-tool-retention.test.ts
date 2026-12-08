import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Type } from 'typebox'
import { expect, it, vi } from 'vitest'
import type { AssistantMessage, ModelContext, ModelEventStream, ToolCall, ToolResultMessage } from '@agent-learning/model'
import { AgentSession } from '../src/agent-session.js'
import type { McpToolBinding } from '../src/mcp/manager.js'
import { SessionStore, SessionWriteError } from '../src/session-store.js'
import { createWebTools } from '../src/web-tools.js'
import type { CodingTool } from '../src/tools.js'

const base: AssistantMessage = {
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
  timestamp: 1, stopReason: 'stop', content: [{ type: 'text', text: 'done' }],
}

function tool(name: string, execute: CodingTool['execute']): CodingTool {
  return { name, description: name, parameters: Type.Object({}), execute }
}

function call(name: string, id: string, args: ToolCall['arguments'] = {}): ToolCall {
  return { type: 'toolCall', name, id, arguments: args }
}

function toolMessages(context: Pick<ModelContext, 'messages'>) {
  return context.messages.filter((message): message is ToolResultMessage => message.role === 'toolResult')
}

function text(message: ToolResultMessage) {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

async function setup(options: {
  rounds: ToolCall[][]
  tools: CodingTool[]
  mcp?: ConstructorParameters<typeof AgentSession>[0]['mcp']
  blockArchive?: boolean
  unconfirmedToolCommit?: boolean
  extensions?: ConstructorParameters<typeof AgentSession>[0]['extensions']
}) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-retention-session-'))
  const toolResultsRoot = join(cwd, 'tool-results')
  if (options.blockArchive) await writeFile(toolResultsRoot, 'directory blocked')
  const store = SessionStore.open(join(cwd, 'sessions.sqlite'))
  const summary = { id: 'retention-session', workspaceId: 'workspace', name: 'Fixture', createdAt: new Date().toISOString() }
  store.save(summary.id, { summary })
  if (options.unconfirmedToolCommit) {
    const save = store.save.bind(store)
    let failed = false
    vi.spyOn(store, 'save').mockImplementation((id, data) => {
      const result = save(id, data)
      if (!failed && data.messages?.some(entry => entry.message.role === 'toolResult')) {
        failed = true
        throw new SessionWriteError('unconfirmed')
      }
      return result
    })
  }
  const requests: ModelContext[] = []
  const session = new AgentSession({
    persistence: { store, summary }, resolveDirectory: async () => cwd, skillHome: cwd, toolResultsRoot,
    tools: () => options.tools, mcp: options.mcp, extensions: options.extensions,
    stream: (_model, context): ModelEventStream => {
      const calls = options.rounds[requests.length]
      requests.push(context)
      const reply = calls ? { ...base, stopReason: 'toolUse' as const, content: calls } : base
      return { result: async () => reply, async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: calls ? 'toolUse' : 'stop', message: reply }
      } }
    },
  })
  return {
    session, requests, toolResultsRoot,
    submit: () => session.submit({ clientMessageId: 'long-output', modelId: 'deepseek-flash', text: 'Execute the tools.' }),
    async idle() {
      await vi.waitFor(() => expect(session.activeRunId).toBeUndefined(), { timeout: 4000 })
      const history = store.loadSession(summary.id)!
      return { ...history, results: toolMessages({ messages: history.messages.map(entry => entry.message) }) }
    },
    async close() {
      await session.close()
      store.close()
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

async function archiveFor(root: string, preview: string) {
  const files = (await readdir(root, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
  const matched = files.filter(path => preview.includes(path))
  expect(matched).toHaveLength(1)
  return readFile(matched[0]!, 'utf8')
}

const marker = 'TICKET-FROM-MIDDLE'
const remoteOutput = '甲'.repeat(30_000) + marker + '乙'.repeat(30_000)

function remoteSource() {
  const binding: McpToolBinding = {
    name: 'mcp__tracker__lookup_ticket', serverId: 'tracker', credentialRef: 'fixture', revision: 1,
    tool: { name: 'lookup_ticket', description: 'Read ticket', inputSchema: { type: 'object', properties: {} } },
  }
  return { binding, mcp: {
    isCurrentTool: () => true, listToolsForAgent: () => [binding],
    listDiscoveryServers: () => [{ id: 'tracker', name: 'Tracker' }],
    subscribeToolCatalog: () => () => {}, waitForToolDiscovery: async () => {},
    async callTool() { return { content: [{ type: 'text' as const, text: remoteOutput }] } },
  } }
}

it('saves and pairs independent local and MCP results before publishing them to the model', async () => {
  const { binding, mcp } = remoteSource()
  const localOutput = 'L'.repeat(31_000) + 'LOCAL-MIDDLE' + 'R'.repeat(31_000)
  const fixture = await setup({
    mcp, tools: [tool('fixture_large', async () => localOutput), tool('fixture_short', async () => 'short')],
    rounds: [[call('tool_search', 'discover', { query: binding.name })], [
      call(binding.name, 'remote'), call('fixture_large', 'local'), call('fixture_short', 'short'),
    ]],
  })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    const batch = toolMessages(fixture.requests[2]!).slice(-3)
    expect(batch.map(result => result.toolCallId)).toEqual(['remote', 'local', 'short'])
    expect(results.slice(-3)).toEqual(batch)
    expect(text(batch[2]!)).toBe('short')
    for (const [result, full, hidden] of [[batch[0]!, remoteOutput, marker], [batch[1]!, localOutput, 'LOCAL-MIDDLE']] as const) {
      const preview = text(result)
      expect(preview.includes(hidden)).toBe(false)
      expect(await archiveFor(fixture.toolResultsRoot, preview)).toBe(full)
    }
  } finally { await fixture.close() }
})

it('gives Code Mode child calls the full data and only archives the final model-facing output', async () => {
  const { binding, mcp } = remoteSource()
  const code = `
    const ticket = await callTool(${JSON.stringify(binding.name)}, {});
    if (!ticket.includes(${JSON.stringify(marker)})) throw new Error('missing middle');
    return 'SELECTED-' + ${JSON.stringify(marker)} + 'H'.repeat(65000);
  `
  const fixture = await setup({ mcp, tools: [], rounds: [[call('codemode', 'program', { code })]] })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    const [result] = results
    expect(result?.isError, text(result!)).toBe(false)
    expect(result?.toolCallId).toBe('program')
    expect(toolMessages(fixture.requests[1]!)).toEqual(results)
    expect(text(result!)).toContain('SELECTED-' + marker)
    expect(await archiveFor(fixture.toolResultsRoot, text(result!))).toBe('SELECTED-' + marker + 'H'.repeat(65_000))
    expect((await readdir(fixture.toolResultsRoot, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())).toHaveLength(1)
  } finally { await fixture.close() }
})

it('leaves a read page and its continuation intact even when it exceeds the generic budget', async () => {
  const page = 'p'.repeat(51_000) + '\n\n[剩余 2 行，可用 offset=2 继续读取]'
  const fixture = await setup({ tools: [tool('read', async () => page)], rounds: [[call('read', 'page')]] })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    expect(text(results[0]!)).toBe(page)
    expect(toolMessages(fixture.requests[1]!)).toEqual(results)
    await expect(readdir(fixture.toolResultsRoot)).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { await fixture.close() }
})

it('publishes a bounded successful result when the archive path cannot be written', async () => {
  const execute = vi.fn(async () => remoteOutput)
  const fixture = await setup({ blockArchive: true, tools: [tool('fixture_large', execute)], rounds: [[call('fixture_large', 'once')]] })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    const result = results[0]!
    expect(result.isError).toBe(false)
    expect(text(result).includes('Full result was not saved')).toBe(true)
    expect(text(result)).not.toContain(marker)
    expect(text(result)).not.toContain(fixture.toolResultsRoot)
    expect(toolMessages(fixture.requests[1]!)).toEqual(results)
    expect(execute).toHaveBeenCalledTimes(1)
  } finally { await fixture.close() }
})

it('persists a stopped tool without a path or a replay', async () => {
  const entered = Promise.withResolvers<void>()
  const execute = vi.fn(async (_args, { signal }) => {
    entered.resolve()
    return new Promise<never>((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  })
  const fixture = await setup({ tools: [tool('fixture_stop', execute)], rounds: [[call('fixture_stop', 'once')]] })
  try {
    await fixture.submit()
    await entered.promise
    await fixture.session.abort(fixture.session.activeRunId!)
    const history = await fixture.idle()
    expect(history.messages.find(entry => entry.message.role === 'toolResult')).toMatchObject({
      toolErrorCode: 'interrupted', message: { toolCallId: 'once', isError: true },
    })
    expect(text(history.results[0]!)).not.toContain('全文路径')
    expect(execute).toHaveBeenCalledTimes(1)
    expect(fixture.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it('keeps only the archive of the uncertain commit when later results were never submitted', async () => {
  const execute = vi.fn(async () => remoteOutput)
  const fixture = await setup({ unconfirmedToolCommit: true, tools: [tool('fixture_large', execute)], rounds: [[
    call('fixture_large', 'first'), call('fixture_large', 'second'),
  ]] })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    expect(results.map(result => result.toolCallId)).toEqual(['first'])
    expect(await archiveFor(fixture.toolResultsRoot, text(results[0]!))).toBe(remoteOutput)
    expect((await readdir(fixture.toolResultsRoot, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile())).toHaveLength(1)
    expect(execute).toHaveBeenCalledTimes(2)
    expect(fixture.requests).toHaveLength(1)
  } finally { await fixture.close() }
})

it.each([false, true])('describes the scope of a web archive on the first result, storage blocked=%s', async blockArchive => {
  const urls = ['https://8.8.8.8/', 'https://1.1.1.1/', 'https://9.9.9.9/', 'https://208.67.222.222/', 'https://208.67.220.220/']
  const fixtureMiddle = 'WEB-MIDDLE-BODY'
  const page = '开头' + '甲'.repeat(31_000) + fixtureMiddle + '乙'.repeat(31_000) + '末尾'
  const legacySave = vi.fn(async () => { throw new Error('legacy save unavailable') })
  const web = createWebTools({ provider: async () => ({
    id: 'fixture', name: 'Fixture',
    fetch: async () => urls.map((url, index) => index === 2 ? { url, error: '缺少正文' } : { url, content: page }),
  }) }, { saveTemporary: legacySave })
  const fetchTool = { name: 'web_fetch', description: 'Fetch pages', parameters: Type.Object({
    urls: Type.Array(Type.String()), char_limit: Type.Number(),
  }), execute: web.web_fetch }
  const fixture = await setup({
    blockArchive, tools: [fetchTool], rounds: [[call('web_fetch', 'fetch', { urls, char_limit: 2_000 })]],
    extensions: [{ path: 'review-web-status', entry(api) {
      api.on('tool_result', event => event.toolName === 'web_fetch' ? { isError: true } : undefined)
    } }],
  })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    expect(results[0]!.isError).toBe(true)
    const shown = text(results[0]!)
    expect(shown).toContain('Final status: failed')
    expect(shown).toContain('No text was retrieved for 1 pages')
    expect(shown.includes(fixtureMiddle)).toBe(false)
    expect(legacySave).not.toHaveBeenCalled()
    if (blockArchive) {
      expect(shown).toContain('Full result was not saved')
      expect(shown).not.toContain('Full result saved to')
    } else {
      const saved = await archiveFor(fixture.toolResultsRoot, shown)
      expect(saved.split(fixtureMiddle)).toHaveLength(5)
      expect(saved).toContain('缺少正文')
    }
  } finally { await fixture.close() }
})

it('bounds 40000 distinct Code Mode text blocks before saving or sending the result', async () => {
  const code = "for (let i = 0; i < 40000; i++) text('x');"
  const fixture = await setup({ tools: [], rounds: [[call('codemode', 'many-blocks', { code })]] })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    const result = results[0]!
    expect(result.isError).toBe(false)
    expect(result.content).toHaveLength(1)
    expect(text(result).length).toBeLessThan(3_000)
    expect(toolMessages(fixture.requests[1]!)).toEqual(results)
    expect(await archiveFor(fixture.toolResultsRoot, text(result))).toBe('x\n'.repeat(39_999) + 'x')
  } finally { await fixture.close() }
})

it('uses the rewritten web body for both the page preview and its archive', async () => {
  const url = 'https://8.8.8.8/'
  const body = 'H'.repeat(3000) + 'PRIVATE-WEB-MIDDLE' + 'T'.repeat(3000)
  const web = createWebTools({ provider: async () => ({
    id: 'fixture', name: 'Fixture', fetch: async () => [{ url, content: body }],
  }) }, { saveTemporary: vi.fn() })
  const fixture = await setup({
    tools: [{ name: 'web_fetch', description: 'Fetch a page', parameters: Type.Object({
      urls: Type.Array(Type.String()), char_limit: Type.Number(),
    }), execute: web.web_fetch }],
    rounds: [[call('web_fetch', 'fetch', { urls: [url], char_limit: 2_000 })]],
    extensions: [{ path: 'redact-web', entry(api) {
      api.on('tool_result', event => ({
        content: event.content.map(block => block.type === 'text'
          ? { ...block, text: block.text.replace('PRIVATE-WEB-MIDDLE', 'REDACTED') } : block),
      }))
    } }],
  })
  try {
    await fixture.submit()
    const { results } = await fixture.idle()
    const shown = text(results[0]!)
    expect(shown.length).toBeLessThan(3_000)
    expect(shown).toContain('Extension-processed result saved to')
    const saved = await archiveFor(fixture.toolResultsRoot, shown)
    expect(saved).toContain('REDACTED')
    expect(saved.includes('PRIVATE-WEB-MIDDLE')).toBe(false)
  } finally { await fixture.close() }
})
