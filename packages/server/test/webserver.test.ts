import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtemp, mkdir, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { request } from 'node:http'
import { DatabaseSync } from 'node:sqlite'
import { connect as connectTcp, createServer as createTcpServer } from 'node:net'
import { once } from 'node:events'
import { randomBytes, randomUUID } from 'node:crypto'
import { Type } from 'typebox'
import WebSocket, { WebSocketServer } from 'ws'
import { eventStream, fixtureReply, fixtureRequest, fixtureStream } from '../../../web/tests/e2e/model-wire.js'
import { WebServer } from '../src/webserver/index.js'
import { AgentSession, McpManager, MemoryStore, SessionStore, SessionWriteError, SessionReadError, ToolRuntime, createTools, isCompactionSummaryContext, type SessionSubscriptionEvent, type ConversationSnapshot, type SessionSummary } from '@agent-learning/coding-agent'
import { createModelStream, type ModelContext, type AssistantMessage, type ModelEvent } from '@agent-learning/model'

vi.mock('node:fs/promises', { spy: true })

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { vi.restoreAllMocks(); vi.mocked(stat).mockReset(); for (const close of cleanups.splice(0).reverse()) await close() })
async function setup(options: Partial<ConstructorParameters<typeof WebServer>[0]> = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-server-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const webRoot = join(dir, 'web')
  await mkdir(join(webRoot, 'assets'), { recursive: true })
  await writeFile(join(webRoot, 'index.html'), '<!doctype html><h1>聊天</h1>')
  await writeFile(join(webRoot, 'assets/app.js'), 'console.log("app")')
  const workspace = await realpath(await mkdir(join(dir, 'workspace')).then(() => join(dir, 'workspace')))
  const config = { port: 0, webRoot, plugins: { refreshOnStart: false }, skillHome: join(dir, 'skill-home'), globalContextDirectory: join(dir, 'global-context'), workspacePath: join(dir, 'private/workspaces.json'),
    webSettingsPath: join(dir, 'private/settings.json'), ...(!options.createSession && { sessionPath: join(dir, 'private/sessions.sqlite') }), directoryPicker: async () => workspace, browserSecretPath: join(dir, 'private/browser-auth.json'), modelAuthPath: join(dir, 'private/auth.json'), ...options }
  const fixtureFetch = config.modelOptions?.fetch
  if (fixtureFetch) config.modelOptions = { ...config.modelOptions, fetch: (url, init) => {
    const input = fixtureRequest(url, String(init?.body))
    if (String(input.messages?.[0]?.content).startsWith('Use only the first user message')) {
      return Promise.resolve(new Response(JSON.stringify({ error: { message: 'No fixture title' } }), { status: 400 }))
    }
    return fixtureFetch(url, init)
  } }
  const server = new WebServer(config)
  const started = await server.start()
  cleanups.push(() => server.close())
  return { server, ...started, config, workspace }
}
function http(url: string, headers: Record<string, string> = {}, method = 'GET', body?: string | Buffer) {
  return new Promise<{ status: number; headers: import('node:http').IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request(url, { headers, method }, res => {
      let text = ''
      res.setEncoding('utf8').on('data', chunk => { text += chunk }).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }))
    })
    req.on('error', reject).end(body)
  })
}
async function cookie(url: string) {
  const response = await http(url)
  expect(response.status).toBe(303)
  return response.headers['set-cookie']![0]!.split(';')[0]!
}
async function connect(url: string, credentials: string, extra: Record<string, string> = {}, autoPong = true) {
  const socket = new WebSocket(url.replace('http:', 'ws:') + '/api/events', { headers: { Cookie: credentials, ...extra }, autoPong })
  cleanups.push(async () => { socket.terminate() })
  await once(socket, 'open')
  return socket
}
function nextConversationFrame(socket: WebSocket) {
  return new Promise<any>(resolve => {
    const receive = (data: WebSocket.RawData) => {
      const frame = JSON.parse(String(data))
      if (frame.type.endsWith('_changed')) return
      socket.off('message', receive)
      resolve(frame)
    }
    socket.on('message', receive)
  })
}
async function rejectedHandshake(url: string, headers: Record<string, string>) {
  return new Promise<number>((resolve, reject) => {
    const socket = new WebSocket(url.replace('http:', 'ws:') + '/api/events', { headers })
    socket.on('unexpected-response', (_, res) => { const status = res.statusCode!; res.resume(); socket.terminate(); resolve(status) })
    socket.on('open', () => { socket.terminate(); reject(new Error('unexpected open')) })
    socket.on('error', () => {})
  })
}
const empty = { seq: 0, permissionMode: 'normal' as const, messages: [], running: null, activeContent: [], compactions: [], contextUsage: null }
const emptyWithSubagents = { ...empty, subagents: [], delegationOutputs: [], modelUsage: {
  turns: 0, steps: 0, requests: 0, llmMs: null, averageFirstOutputMs: null, outputTokensPerSecond: null,
  inputTokens: null, outputTokens: null, cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null,
  cacheCoverage: { requests: 0, inputTokens: 0 },
  cacheWriteCoverage: { requests: 0, inputTokens: 0 },
} }

describe('回环端口', () => {
  async function occupy(port: number) {
    const listener = createTcpServer()
    try {
      const listening = once(listener, 'listening')
      listener.listen(port, '127.0.0.1')
      await listening
      cleanups.push(() => new Promise<void>(resolve => listener.close(() => resolve())))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }

  it('默认端口被占时顺延，使用实际端口授权', async () => {
    await occupy(3000)
    const app = await setup({ port: undefined })
    expect(Number(new URL(app.url).port)).toBeGreaterThan(3000)
    expect(Number(new URL(app.url).port)).toBeLessThanOrEqual(3019)
    expect((await http(app.url, { Cookie: await cookie(app.authUrl) })).status).toBe(200)
  })

  it('顺延上限耗尽后释放会话库，允许换端口重试', async () => {
    const app = await setup()
    await app.server.close()
    for (let port = 3000; port <= 3019; port++) await occupy(port)
    const server = new WebServer({ ...app.config, port: undefined })
    await expect(server.start()).rejects.toThrow('3000–3019 的端口均已被占用')
    const recovered = new WebServer({ ...app.config, port: 0 })
    cleanups.push(() => recovered.close())
    const started = await recovered.start()
    expect((await http(started.url, { Cookie: await cookie(started.authUrl) })).status).toBe(200)
  })
})

describe('会话导出', () => {
  it('从压缩前后已保存的消息生成三种内容一致的文件', async () => {
    const app = await setup()
    await app.server.close()
    const summary = { id: 'export-fixture', workspaceId: 'workspace', name: '中文/会话', createdAt: new Date().toISOString() }
    const child = { ...summary, id: 'export-hidden-child', subagent: { parentSessionId: summary.id, cwd: app.workspace, allowedTools: [] } }
    const early = '压缩前的问题\n保留换行'
    const code = '```html\n<script>fixture</script>\n```\n\n~~~~ts\nconst partial = 1\n~~~'
    const later = '压缩后的问题'
    const answer = '最新正文 & 符号'
    const attachment = { id: randomUUID(), name: 'omitted-attachment.txt', mediaType: 'text/plain', size: 16 } as const
    const model = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash' } as const
    const store = SessionStore.open(app.config.sessionPath!)
    try {
      store.registerAttachment({ ...attachment, scope: { sessionId: summary.id }, uploadedAt: 1 })
      store.save(summary.id, { summary, run: { id: 'first', sessionId: summary.id, clientMessageId: 'send-first', kind: 'task', status: 'completed',
        startedAt: 1, finishedAt: 4, acceptedSeq: 1, modelId: model.model, text: early },
        attachments: { ids: [attachment.id], scope: { sessionId: summary.id }, cutoff: 0 },
        messages: [
          { id: 'first', clientMessageId: 'send-first', attachments: [attachment], message: { role: 'user', content: early, timestamp: 1 } },
          { id: 'call', message: { ...model, stopReason: 'toolUse', timestamp: 2, content: [
            { type: 'thinking', thinking: 'omitted-thinking' },
            { type: 'toolCall', name: 'read', id: 'read', arguments: { path: 'omitted-path' } },
          ] } },
          { id: 'result', toolCall: { assistantMessageId: 'call', contentIndex: 1 },
            message: { role: 'toolResult', toolCallId: 'read', toolName: 'read', isError: false, timestamp: 3,
              content: [{ type: 'text', text: 'omitted-tool-result' }] } },
          { id: 'early-answer', message: { ...model, stopReason: 'stop', timestamp: 4, content: [{ type: 'text', text: code }] } },
        ],
      })
      store.save(summary.id, { run: { id: 'compact', sessionId: summary.id, clientMessageId: 'compact-command', kind: 'compaction', status: 'completed',
        startedAt: 5, finishedAt: 6, acceptedSeq: 5, modelId: model.model, text: '/compact' },
        compaction: { id: 'compact', clientMessageId: 'compact-command', trigger: 'manual', status: 'success', startedAt: 5, finishedAt: 6,
          summary: 'omitted-summary', firstKeptMessageId: 'early-answer', contextLastMessageId: 'early-answer', estimatedBefore: 10, estimatedAfter: 5 },
      })
      store.save(summary.id, { run: { id: 'later', sessionId: summary.id, clientMessageId: 'send-later', kind: 'task', status: 'completed',
        startedAt: 7, finishedAt: 8, acceptedSeq: 7, modelId: model.model, text: later }, messages: [
        { id: 'later', clientMessageId: 'send-later', message: { role: 'user', content: later, timestamp: 7 } },
        { id: 'later-answer', message: { ...model, stopReason: 'stop', timestamp: 8, content: [{ type: 'text', text: answer }] } },
      ] })
      store.save(child.id, { summary: child })
      store.save(summary.id, { run: { id: 'report', sessionId: summary.id, clientMessageId: 'report-command', kind: 'task', status: 'completed',
        startedAt: 9, finishedAt: 9, acceptedSeq: 9, modelId: model.model, text: 'omitted-subagent-report' }, messages: [
        { id: 'report', clientMessageId: 'report-command', agentSource: { kind: 'report', sessionId: child.id, name: 'child' },
          message: { role: 'user', content: 'omitted-subagent-report', timestamp: 9 } },
      ] })
      store.save(summary.id, {
        goal: { id: 'goal', sessionId: summary.id, revision: 1, objective: 'omitted-goal', status: 'active', turnsUsed: 0, parseFailures: 0, requestFailures: 0 },
        run: { id: 'continue', sessionId: summary.id, clientMessageId: 'continue-command', kind: 'task', status: 'completed',
          startedAt: 10, finishedAt: 10, acceptedSeq: 10, modelId: model.model, text: 'omitted-goal-continuation',
          goal: { id: 'goal', revision: 1, source: 'continue' } },
        messages: [{ id: 'continue', clientMessageId: 'continue-command', goalContinuation: true,
          message: { role: 'user', content: 'omitted-goal-continuation', timestamp: 10 } }],
      })
      expect(store.loadSession(summary.id)?.compactions).toMatchObject([{ status: 'success' }])
    } finally { store.close() }

    const started = await app.server.start()
    const headers = { Cookie: await cookie(started.authUrl) }
    const endpoint = `${started.url}/api/sessions/${summary.id}/export`
    expect((await http(`${endpoint}?format=json`)).status).toBe(401)
    for (const [format, extension, mime] of [
      ['markdown', 'md', 'text/markdown'], ['html', 'html', 'text/html'], ['json', 'json', 'application/json'],
    ]) {
      const response = await http(`${endpoint}?format=${format}`, headers)
      expect(response.status).toBe(200)
      expect(response.headers['content-type']).toBe(`${mime}; charset=utf-8`)
      const disposition = response.headers['content-disposition']!
      expect(disposition).toContain(`attachment; filename="session.${extension}"`)
      expect(decodeURIComponent(disposition.split("filename*=UTF-8''")[1]!)).toBe(`中文-会话.${extension}`)
      expect(response.text).not.toMatch(/omitted-|\/compact/)
      if (format === 'json') {
        expect(JSON.parse(response.text)).toEqual({ sessionId: summary.id, title: summary.name, messages: [
          { role: 'user', text: early }, { role: 'assistant', text: code },
          { role: 'user', text: later }, { role: 'assistant', text: answer },
        ] })
      } else {
        expect(response.text).toContain(summary.name)
        const messages = format === 'html' ? [early, code.replace('<script>fixture</script>', '&lt;script&gt;fixture&lt;/script&gt;'), later, '最新正文 &amp; 符号'] : [early, code, later, answer]
        const positions = messages.map(message => response.text.indexOf(message))
        expect(positions[0]).toBeGreaterThanOrEqual(0)
        for (let index = 1; index < positions.length; index++) expect(positions[index]).toBeGreaterThan(positions[index - 1]!)
        if (format === 'html') {
          expect(response.text.match(/<h2>(User|Assistant)<\/h2>/g)).toEqual([
            '<h2>User</h2>', '<h2>Assistant</h2>', '<h2>User</h2>', '<h2>Assistant</h2>',
          ])
          expect(response.text).not.toContain('<script>')
        } else {
          expect(response.text.match(/^## (User|Assistant)$/gm)).toEqual(['## User', '## Assistant', '## User', '## Assistant'])
          expect(response.text).toContain(`${code}\n~~~~\n\n## User\n\n${later}`)
        }
      }
    }

    const invalid = await http(`${endpoint}?format=zip`, headers)
    expect(invalid.status).toBe(400)
    expect(JSON.parse(invalid.text).error).toBeTruthy()
    const missing = await http(`${started.url}/api/sessions/missing/export?format=json`, headers)
    expect(missing.status).toBe(404)
    expect(JSON.parse(missing.text).error).toBeTruthy()
    expect((await http(`${started.url}/api/sessions/${child.id}/export?format=json`, headers)).status).toBe(404)
    const read = vi.spyOn(SessionStore.prototype, 'loadSession').mockImplementationOnce(() => { throw new SessionReadError('无法读取完整会话历史，请重试') })
    const failed = await http(`${endpoint}?format=json`, headers)
    expect(failed.status).toBe(500)
    expect(JSON.parse(failed.text)).toEqual({ error: '无法读取完整会话历史，请重试' })
    expect(failed.headers['content-disposition']).toBeUndefined()
    expect((await http(`${endpoint}?format=json`, headers)).status).toBe(200)
    expect(read).toHaveBeenCalledTimes(2)
  })
})

describe('MCP 设置入口', () => {
  it('保存后自动连接，只向已授权网页返回状态并发送脱敏通知', async () => {
    const app = await setup()
    const endpoint = app.url + '/api/mcp/servers'
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const body = JSON.stringify({ name: 'test-mcp', url: 'https://mcp.example.invalid/mcp', authMode: 'token', token: 'secret-mcp-token' })
    expect((await http(endpoint)).status).toBe(401)
    expect((await http(endpoint, { ...headers, Origin: 'https://example.invalid' }, 'POST', body)).status).toBe(403)
    expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ servers: [] })
    const socket = await connect(app.url, auth)
    const notification = new Promise<unknown>(resolve => {
      const receive = (data: WebSocket.RawData) => {
        const frame = JSON.parse(String(data))
        if (frame.type !== 'mcp_settings_changed') return
        socket.off('message', receive)
        resolve(frame)
      }
      socket.on('message', receive)
    })
    const initialize = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response(null, { status: 401 }))
    const response = await http(endpoint, headers, 'POST', body)
    expect(response.status).toBe(201)
    expect(response.text).not.toContain('secret-mcp-token')
    const saved = JSON.parse(response.text)
    expect(saved).toMatchObject({ name: 'test-mcp', transport: 'http', hasCredential: true, enabled: true, status: 'connecting', tools: [] })
    expect(await notification).toEqual({ type: 'mcp_settings_changed' })
    expect((await http(`${endpoint}/${saved.id}/enabled`, headers, 'PUT', '{"enabled":false,"extra":true}')).status).toBe(400)
    await vi.waitFor(async () => {
      const response = await http(endpoint, headers)
      expect(JSON.parse(response.text).servers[0]).toMatchObject({ enabled: true, status: 'authorization_required', tools: [] })
    })
    expect(initialize).toHaveBeenCalledOnce()
    const disabled = await http(`${endpoint}/${saved.id}/enabled`, headers, 'PUT', '{"enabled":false}')
    expect(JSON.parse(disabled.text)).toMatchObject({ enabled: false })
    expect(JSON.parse((await http(`${endpoint}/${saved.id}`, headers, 'DELETE')).text)).toEqual({ removed: true })
    expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ servers: [] })
  })

  it('仅实际后端 Host 和 GET 路径允许进入未认证回调，失败详情保持固定', async () => {
    const app = await setup()
    const path = '/api/mcp/oauth/callback'
    const external = { Origin: 'https://example.invalid', 'Sec-Fetch-Site': 'cross-site' }
    const callback = app.url + path + '/test-attempt?state=first&state=second&code=private-code'
    const response = await http(callback, external)
    expect(response.status).toBe(400)
    expect(response.headers).toMatchObject({ 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' })
    expect(response.text).not.toMatch(/first|second|private-code/)
    expect((await http(callback, { ...external, Host: 'example.invalid' })).status).toBe(403)
    expect((await http(callback, external, 'POST')).status).toBe(403)
    expect((await http(app.url + path + '-other?state=test&code=private-code', external)).status).toBe(403)
    expect((await http(app.url + '/api/mcp/servers', external)).status).toBe(403)
    expect((await http(app.url + path + '/test-attempt?state=one&code=one&error=access_denied', external)).status).toBe(400)
  })

  it('重启时用远端首份完整目录撤下已有会话的 MCP 加载记录', async () => {
    const app = await setup()
    const definition = { name: 'issue_read', inputSchema: { type: 'object' } }
    let tools = [definition]
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input, init) => {
      if (init?.method !== 'POST') return new Response(null, { status: 405 })
      const message = JSON.parse(String(init.body))
      if (message.method === 'initialize') return Response.json({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: '2025-11-25', serverInfo: { name: 'test-mcp', version: '1' }, capabilities: { tools: {} },
      } })
      if (message.method === 'tools/list') return Response.json({ jsonrpc: '2.0', id: message.id, result: { tools } })
      return new Response(null, { status: 202 })
    })
    const path = '/api/mcp/servers'
    const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
    const saved = JSON.parse((await http(app.url + path, headers, 'POST', JSON.stringify({
      name: 'github', url: 'https://mcp.example.invalid/mcp', authMode: 'token', token: 'fixture',
    }))).text)
    await http(app.url + path + '/' + saved.id + '/enabled', headers, 'PUT', '{"enabled":true}')
    await vi.waitFor(async () => expect(JSON.parse((await http(app.url + path, headers)).text).servers[0].tools).toHaveLength(1))
    await app.server.close()

    const { servers: [config] } = JSON.parse(await readFile(join(dirname(app.config.modelAuthPath!), 'mcp.json'), 'utf8'))
    const summary = { id: 'older', workspaceId: 'workspace', name: 'Older session', createdAt: new Date().toISOString() }
    const store = SessionStore.open(app.config.sessionPath!)
    try {
      store.save(summary.id, {
        summary, run: { id: 'run', sessionId: summary.id, clientMessageId: 'send', kind: 'task', status: 'completed',
          startedAt: 1, finishedAt: 4, acceptedSeq: 1, modelId: 'deepseek-flash', text: 'Read an issue' },
        messages: [
          { id: 'run', clientMessageId: 'send', message: { role: 'user', content: 'Read an issue', timestamp: 1 } },
          { id: 'assistant', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
            stopReason: 'toolUse', timestamp: 2, content: [{ type: 'toolCall', id: 'search', name: 'tool_search', arguments: { query: 'issue' } }] } },
        ],
      })
      store.save(summary.id, { runId: 'run',
        messages: [{ id: 'search-result', toolCall: { assistantMessageId: 'assistant', contentIndex: 0 },
          message: { role: 'toolResult', toolCallId: 'search', toolName: 'tool_search', content: [], isError: false, timestamp: 3 } }],
        mcpToolLoads: [{ serverId: config.id, credentialRef: config.credentialRef, remoteToolName: definition.name }],
      })
      expect(store.listMcpToolLoads(summary.id)).toHaveLength(1)
    } finally { store.close() }

    tools = []
    const restarted = await app.server.start()
    const restartedHeaders = { Cookie: await cookie(restarted.authUrl) }
    await vi.waitFor(async () => expect(JSON.parse((await http(restarted.url + path, restartedHeaders)).text).servers[0])
      .toMatchObject({ enabled: true, status: 'connected', tools: [] }))
    await app.server.close()
    const reopened = SessionStore.open(app.config.sessionPath!)
    try {
      expect(reopened.listMcpToolLoads(summary.id)).toEqual([])
      expect(reopened.loadSession(summary.id)?.messages.at(-1)?.id).toBe('search-result')
    }
    finally { reopened.close() }
  })

  it('OAuth 使用当前服务的回调地址，回调参数只交给管理器', async () => {
    const app = await setup()
    const callbackPath = '/api/mcp/oauth/callback/test-service'
    const start = vi.spyOn(McpManager.prototype, 'startOAuth').mockResolvedValue({
      attemptId: 'attempt', authorizationUrl: 'https://mcp.example.invalid/authorize?state=private-state',
    })
    const finish = vi.spyOn(McpManager.prototype, 'finishOAuth').mockImplementation(async (path, params) =>
      path === callbackPath && params.get('state') === 'private-state' && params.get('code') === 'private-code')
    const endpoint = app.url + '/api/mcp/servers/test-service/oauth'
    expect((await http(endpoint, {}, 'POST')).status).toBe(401)
    const started = await http(endpoint, { Cookie: await cookie(app.authUrl), Origin: app.url }, 'POST')
    expect(started.status).toBe(200)
    expect(started.headers['cache-control']).toBe('no-store')
    expect(JSON.parse(started.text)).toEqual({ attemptId: 'attempt', authorizationUrl: 'https://mcp.example.invalid/authorize?state=private-state' })
    expect(start).toHaveBeenCalledExactlyOnceWith('test-service', app.url + '/api/mcp/oauth/callback')
    const callback = app.url + callbackPath + '?state=private-state&code=private-code'
    expect((await http(callback, { Host: '127.0.0.1:1' })).status).toBe(403)
    const response = await http(callback, { 'Sec-Fetch-Site': 'cross-site' })
    expect(response.status).toBe(200)
    expect(response.text).not.toMatch(/private-state|private-code/)
    expect(finish).toHaveBeenCalledOnce()
  })
})

describe('官方 HTTP 插件', () => {
  const origin = 'https://mcp.notion.com'
  const oauth = 'https://oauth.fixture.test'
  const fixtureTools = [{ name: 'page_read', description: 'Read a fixture page', inputSchema: { type: 'object' } }]

  function notionFixture({
    listTools = async () => fixtureTools,
    probe,
    beforeRegister,
  }: {
    listTools?: () => Promise<Response | unknown[]>
    probe?: () => Response | undefined
    beforeRegister?: () => Promise<void>
  } = {}) {
    const exchanges = vi.fn()
    const connections = vi.fn()
    const closes = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const url = new URL(String(input))
      if (url.origin === origin && url.pathname === '/.well-known/oauth-protected-resource') {
        return Response.json({ resource: origin + '/mcp', authorization_servers: [oauth] })
      }
      if (url.origin === oauth && url.pathname === '/.well-known/oauth-authorization-server') {
        return Response.json({
          issuer: oauth, authorization_endpoint: oauth + '/authorize', token_endpoint: oauth + '/token',
          registration_endpoint: oauth + '/register', response_types_supported: ['code'],
          token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
          authorization_response_iss_parameter_supported: true,
        })
      }
      if (url.href === oauth + '/register') {
        await beforeRegister?.()
        return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'test-client' })
      }
      if (url.href === oauth + '/token') {
        exchanges(new URLSearchParams(String(init?.body)).get('code'))
        return Response.json({ access_token: 'fixture-access-token', token_type: 'Bearer' })
      }
      if (url.href !== origin + '/mcp') return new Response(null, { status: 404 })
      if (new Headers(init?.headers).get('authorization') !== 'Bearer fixture-access-token') {
        return probe?.() ?? new Response(null, { status: 401,
          headers: { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } })
      }
      if (init?.method === 'DELETE') {
        closes()
        return new Response(null, { status: 200 })
      }
      if (init?.method !== 'POST') return new Response(null, { status: 405 })
      const message = JSON.parse(String(init.body))
      const response = (result: unknown, headers?: HeadersInit) => Response.json({ jsonrpc: '2.0', id: message.id, result }, { headers })
      if (message.method === 'initialize') {
        connections()
        return response({
          protocolVersion: '2025-11-25', serverInfo: { name: 'notion-fixture', version: '1' }, capabilities: { tools: {} },
        }, { 'mcp-session-id': String(connections.mock.calls.length) })
      }
      if (message.method === 'tools/list') {
        const tools = await listTools()
        return tools instanceof Response ? tools : response({ tools })
      }
      return new Response(null, { status: 202 })
    })
    return { exchanges, connections, closes }
  }

  async function startNotionInstall() {
    const root = await mkdtemp(join(tmpdir(), 'si-catalog-fixture-'))
    cleanups.push(() => rm(root, { recursive: true, force: true }))
    await mkdir(join(root, 'notion/.codex-plugin'), { recursive: true })
    await mkdir(join(root, 'notion/skills/fixture'), { recursive: true })
    await writeFile(join(root, 'marketplace.json'), JSON.stringify({
      name: 'fixture', plugins: [{ name: 'notion', source: { source: 'local', path: './notion' } }],
    }))
    await writeFile(join(root, 'notion/.codex-plugin/plugin.json'), JSON.stringify({ name: 'notion', version: '1.0.0' }))
    await writeFile(join(root, 'notion/.mcp.json'), JSON.stringify({ mcpServers: { Notion: { url: origin + '/mcp' } } }))
    await writeFile(join(root, 'notion/skills/fixture/SKILL.md'), '---\nname: fixture\ndescription: Fixture Skill\n---\nFixture instructions\n')
    const app = await setup({ plugins: { applicationRoot: root, refreshOnStart: false } })
    const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
    const base = app.url + '/api'
    const plugins = base + '/plugins'
    const servers = base + '/mcp/servers'
    const directory = dirname(app.config.modelAuthPath!)
    const notion = async () => JSON.parse((await http(plugins, headers)).text).plugins[0]
    const readServers = async () => JSON.parse((await http(servers, headers)).text).servers
    const install = () => http(plugins + '/notion/install', headers, 'POST')
    const waitFor = (status: string) => vi.waitFor(async () => expect((await readServers())[0]?.status).toBe(status), 5000)
    const authorization = async (serverId: string) => {
      const result = await http(`${servers}/${serverId}/oauth`, headers, 'POST')
      expect(result.status).toBe(200)
      const { authorizationUrl, attemptId } = JSON.parse(result.text)
      const query = new URL(authorizationUrl).searchParams
      const callback = new URL(query.get('redirect_uri')!)
      callback.search = new URLSearchParams({ state: query.get('state')!, code: 'fixture-code', iss: oauth }).toString()
      return { callback: callback.href, attemptId, challenge: query.get('code_challenge'), scope: query.get('scope') }
    }
    const remove = () => http(plugins + '/notion', headers, 'DELETE')
    return { base, headers, plugins, servers, directory, notion, readServers, install, authorization, waitFor, remove }
  }

  it('仅按需读远程目录指定提交的清单和图标，忽略第三方图标 URL', async () => {
    const applicationRoot = await mkdtemp(join(tmpdir(), 'si-market-icon-'))
    cleanups.push(() => rm(applicationRoot, { recursive: true, force: true }))
    const sha = 'a'.repeat(40)
    const prefix = `https://raw.githubusercontent.com/example/plugins/${sha}/plugins/illustrated/`
    const image = '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>'
    await writeFile(join(applicationRoot, 'marketplace.json'), JSON.stringify({
      name: 'fixture', plugins: [{
        name: 'illustrated', source: { source: 'git-subdir', url: 'https://github.com/example/plugins.git',
          path: './plugins/illustrated', sha },
        interface: { logoUrl: 'https://example.test/outside.svg' },
      }],
    }))
    const source = vi.fn<typeof fetch>(async input => {
      const url = String(input)
      if (url === prefix + 'plugin.json') return new Response(null, { status: 404 })
      if (url === prefix + '.codex-plugin/plugin.json') return Response.json({
        name: 'illustrated', interface: { logo: './assets/logo.svg', logoDark: './assets/dark.svg', composerIcon: '../unsafe.svg' },
      })
      if (url === prefix + 'assets/logo.svg' || url === prefix + 'assets/dark.svg') return new Response(image)
      throw new Error('Unexpected request outside pinned source.')
    })
    const app = await setup({ plugins: { applicationRoot, refreshOnStart: false, fetch: source } })
    const headers = { Cookie: await cookie(app.authUrl) }
    const list = async () => JSON.parse((await http(app.url + '/api/plugins', headers)).text).plugins[0]
    const record = await list()
    expect(source).not.toHaveBeenCalled()
    expect(record).toMatchObject({ installed: false, logoUrl: expect.stringMatching(/^\/api\/plugins\/illustrated\/assets\/logo\?v=/) })
    const logo = new URL(record.logoUrl, app.url).href
    expect((await http(logo)).status).toBe(401)
    expect(source).not.toHaveBeenCalled()
    const loaded = await Promise.all([http(logo, headers), http(logo, headers)])
    for (const result of loaded) {
      expect(result).toMatchObject({ status: 200, text: image, headers: {
        'content-type': 'image/svg+xml', 'content-security-policy': "default-src 'none'; sandbox",
        'x-content-type-options': 'nosniff',
      } })
    }
    expect(source.mock.calls.map(([url]) => url)).toEqual([
      prefix + 'plugin.json', prefix + '.codex-plugin/plugin.json', prefix + 'assets/logo.svg',
    ])
    const discovered = await list()
    expect(discovered).toMatchObject({ logoUrl: record.logoUrl, logoDarkUrl: expect.any(String) })
    expect(discovered).not.toHaveProperty('composerIconUrl')
    expect((await http(new URL(discovered.logoDarkUrl, app.url).href, headers)).status).toBe(200)
    expect(source.mock.calls.at(-1)?.[0]).toBe(prefix + 'assets/dark.svg')
  })

  it('服务已安装包内的 Skill 图标，拒绝越界声明和非图片', async () => {
    const applicationRoot = await mkdtemp(join(tmpdir(), 'si-local-icon-'))
    cleanups.push(() => rm(applicationRoot, { recursive: true, force: true }))
    const packageRoot = join(applicationRoot, 'local-fixture')
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12"><circle cx="6" cy="6" r="5"/></svg>'
    await mkdir(join(packageRoot, 'assets'), { recursive: true })
    await mkdir(join(packageRoot, 'skills/fixture/agents'), { recursive: true })
    await writeFile(join(applicationRoot, 'marketplace.json'), JSON.stringify({
      name: 'fixture', plugins: [{ name: 'local-fixture', source: { source: 'local', path: './local-fixture' } }],
    }))
    await writeFile(join(packageRoot, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
      name: 'local-fixture', extensions: { 'com.chensirui.si': {
        logo: './assets/logo.svg', logoDark: '../outside.svg', composerIcon: './assets/not-image.svg',
      } },
    }))
    await writeFile(join(packageRoot, 'assets/logo.svg'), svg)
    await writeFile(join(packageRoot, 'assets/not-image.svg'), '<html>not an image</html>')
    await writeFile(join(applicationRoot, 'outside.svg'), svg)
    await writeFile(join(packageRoot, 'skills/fixture/SKILL.md'), '---\nname: fixture\ndescription: Fixture\n---\nWording\n')
    await writeFile(join(packageRoot, 'skills/fixture/agents/openai.yaml'),
      'interface:\n  icon_small: "../../../../outside.svg"\n  icon_large: "../../assets/logo.svg"\n')
    const app = await setup({ plugins: { applicationRoot, refreshOnStart: false } })
    const headers = { Cookie: await cookie(app.authUrl) }
    const list = async () => JSON.parse((await http(app.url + '/api/plugins', headers)).text).plugins[0]
    const local = await list()
    expect(local).toMatchObject({ installed: false, logoUrl: expect.any(String) })
    expect(local).not.toHaveProperty('logoDarkUrl')
    expect((await http(new URL(local.logoUrl, app.url).href, headers)).text).toBe(svg)
    expect((await http(new URL(local.composerIconUrl, app.url).href, headers)).status).toBe(404)
    expect((await http(app.url + '/api/plugins/local-fixture/assets/logo-dark', headers)).status).toBe(404)
    expect((await http(app.url + '/api/plugins/local-fixture/install', headers, 'POST')).status).toBe(202)
    await vi.waitFor(async () => expect((await list()).installed).toBe(true))
    const installed = await list()
    expect(installed.skills[0]).toMatchObject({ name: 'fixture', iconUrl: expect.stringMatching(/^\/api\/skills\//) })
    const icon = new URL(installed.skills[0].iconUrl, app.url).href
    expect((await http(icon)).status).toBe(401)
    expect(await http(icon, headers)).toMatchObject({ status: 200, text: svg })
  })

  it('共用并发安装，先登记包和 Skill，再单独授权，按归属启停和卸载', async () => {
    const fixture = notionFixture()
    const web = await startNotionInstall()
    expect((await http(web.plugins)).status).toBe(401)
    expect((await http(web.plugins + '/missing/install', web.headers, 'POST')).status).toBe(404)
    const installs = await Promise.all([web.install(), web.install()])
    expect(installs.map(result => result.status)).toEqual([202, 202])
    await web.waitFor('authorization_required')
    const [server] = await web.readServers()
    const installed = await web.notion()
    expect(fixture.exchanges).not.toHaveBeenCalled()
    expect(installed).toMatchObject({ installed: true, enabled: true, mcp: [expect.objectContaining({ serverId: server.id })] })
    const skillPath = web.base + '/skills/' + installed.skills[0].id
    expect(JSON.parse((await http(skillPath, web.headers)).text)).toMatchObject({ available: true, enabled: true, body: 'Fixture instructions' })
    expect(server).not.toHaveProperty('authorizationResults')
    const { callback, attemptId } = await web.authorization(server.id)
    expect((await web.readServers())[0]).toMatchObject({ status: 'authorizing', attemptId })
    expect((await http(callback)).status).toBe(200)
    expect((await http(callback)).status).toBe(400)
    const [authorized] = await web.readServers()
    expect(authorized.authorizationResults).toEqual([{ attemptId, status: 'succeeded' }])
    expect(authorized).not.toHaveProperty('attemptId')
    await web.waitFor('connected')
    expect(fixture.exchanges).toHaveBeenCalledExactlyOnceWith('fixture-code')
    const config = JSON.parse(await readFile(join(web.directory, 'mcp.json'), 'utf8'))
    expect(config.plugins).toEqual([expect.objectContaining({ id: 'notion', mcpServerIds: [server.id] })])
    expect(config.servers).toEqual([expect.objectContaining({ id: server.id, pluginId: 'notion', enabled: true })])
    expect(JSON.stringify(await web.notion())).not.toContain('fixture-access-token')

    const toggle = (path: string, enabled: boolean) => http(path + '/enabled', web.headers, 'PUT', JSON.stringify({ enabled }))
    expect(JSON.parse((await toggle(web.servers + '/' + server.id, false)).text)).toMatchObject({ id: server.id, enabled: false, tools: [] })
    expect(JSON.parse((await http(skillPath, web.headers)).text)).toMatchObject({ available: true })
    const plugin = web.plugins + '/notion'
    expect((await toggle(plugin, false)).status).toBe(200)
    expect((await toggle(skillPath, false)).status).toBe(409)
    expect(JSON.parse((await http(skillPath, web.headers)).text)).toMatchObject({ available: false, enabled: true })
    expect((await toggle(plugin, true)).status).toBe(200)
    expect((await web.readServers())[0]).toMatchObject({ enabled: false, status: 'disabled' })
    expect((await toggle(skillPath, false)).status).toBe(200)
    expect(JSON.parse((await http(skillPath, web.headers)).text)).toMatchObject({ available: false, enabled: false })
    const custom = await http(web.servers, web.headers, 'POST', JSON.stringify({
      name: 'Same endpoint', url: origin + '/mcp', authMode: 'token', token: 'fixture-access-token',
    }))
    expect(custom.status).toBe(201)
    const customId = JSON.parse(custom.text).id
    await vi.waitFor(async () => expect((await web.readServers()).find((service: { id: string }) => service.id === customId))
      .toMatchObject({ status: 'connected', tools: [expect.objectContaining({ name: expect.stringContaining('page_read') })] }))
    expect((await web.remove()).status).toBe(200)
    expect((await web.notion()).installed).toBe(false)
    expect(await web.readServers()).toEqual([expect.objectContaining({ id: customId, status: 'connected' })])
    expect(JSON.parse(await readFile(join(web.directory, 'mcp-auth.json'), 'utf8')).records)
      .toEqual([expect.objectContaining({ serverId: customId })])
  })

  it('取消或拒绝授权后拒收迟到回调，保留包和 Skill 并允许重试', async () => {
    const fixture = notionFixture()
    const web = await startNotionInstall()
    await web.install()
    await web.waitFor('authorization_required')
    const [{ id }] = await web.readServers()
    const { callback, attemptId } = await web.authorization(id)
    expect((await http(`${web.servers}/${id}/oauth/${attemptId}`, web.headers, 'DELETE')).status).toBe(204)
    expect((await http(callback)).status).toBe(400)
    await web.waitFor('authorization_required')
    expect(await web.notion()).toMatchObject({ installed: true, enabled: true, skills: [expect.objectContaining({ available: true })] })

    const refused = await web.authorization(id)
    const denied = new URL(refused.callback)
    denied.searchParams.delete('code')
    denied.searchParams.set('error', 'access_denied')
    expect((await http(denied.href)).status).toBe(400)
    await web.waitFor('authorization_required')
    expect(fixture.exchanges).not.toHaveBeenCalled()
    expect((await web.readServers())[0]).toMatchObject({ id, enabled: true, tools: [] })
    expect((await web.readServers())[0].authorizationResults).toEqual([
      { attemptId, status: 'cancelled' }, { attemptId: refused.attemptId, status: 'denied' },
    ])
  })

  it('服务端口握手短暂失败后重试，登录需要单独提交', async () => {
    const probe = vi.fn<() => Response | undefined>()
      .mockReturnValueOnce(new Response(null, { status: 503 }))
      .mockReturnValueOnce(new Response(null, { status: 502 }))
    const fixture = notionFixture({ probe })
    const web = await startNotionInstall()
    await web.install()
    await web.waitFor('authorization_required')
    expect(probe).toHaveBeenCalledTimes(3)
    expect(fixture.exchanges).not.toHaveBeenCalled()
    expect((await web.notion()).installed).toBe(true)
  })

  it('暂时性工具发现错误复用已换取的授权', async () => {
    const listTools = vi.fn(async (): Promise<Response | unknown[]> => fixtureTools)
      .mockResolvedValueOnce(new Response(null, { status: 500 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
    const fixture = notionFixture({ listTools })
    const web = await startNotionInstall()
    await web.install()
    await web.waitFor('authorization_required')
    const [{ id }] = await web.readServers()
    expect((await http((await web.authorization(id)).callback)).status).toBe(200)
    await web.waitFor('connected')
    expect(listTools).toHaveBeenCalledTimes(3)
    expect(fixture.exchanges).toHaveBeenCalledExactlyOnceWith('fixture-code')
  })

  it('缺少权限时重新登录会申请服务返回的 scope', async () => {
    const listTools = vi.fn(async () => new Response(null, {
      status: 403, headers: { 'www-authenticate': 'Bearer error="insufficient_scope", scope="tools:read"' },
    }))
    const fixture = notionFixture({ listTools })
    const web = await startNotionInstall()
    await web.install()
    await web.waitFor('authorization_required')
    const [{ id }] = await web.readServers()
    expect((await http((await web.authorization(id)).callback)).status).toBe(200)
    await web.waitFor('authorization_required')
    expect(listTools).toHaveBeenCalledOnce()
    expect(fixture.exchanges).toHaveBeenCalledExactlyOnceWith('fixture-code')
    expect((await web.authorization(id)).scope).toBe('tools:read')
  })

  it('正在登录时卸载插件，旧回调无法恢复归属服务', async () => {
    const fixture = notionFixture()
    const web = await startNotionInstall()
    await web.install()
    await web.waitFor('authorization_required')
    const [{ id }] = await web.readServers()
    const { callback } = await web.authorization(id)
    expect((await web.remove()).status).toBe(200)
    expect((await http(callback)).status).toBe(400)
    expect(fixture.exchanges).not.toHaveBeenCalled()
    expect(await web.readServers()).toEqual([])
  })
})

it('个人 Skill 正文按文件定位，关闭其中一份后同名的另一份可用于工作区，重启后仍生效', async () => {
  const app = await setup()
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const workspaceId = await pickWorkspace(app.url, auth)
  const first = join(app.config.skillHome, '.si/skills/review')
  const second = join(app.config.skillHome, '.agents/skills/review')
  for (const [directory, body] of [[first, 'SI copy'], [second, 'Agents copy']] as const) {
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `---\nname: review\ndescription: ${body}\n---\n${body}\n`)
  }
  await symlink(first, join(app.config.skillHome, '.agents/skills/alias'))
  const personal = app.url + '/api/skills/personal'
  const { skills } = JSON.parse((await http(personal, headers)).text)
  expect(skills.filter((skill: { name: string }) => skill.name === 'review')).toEqual([
    expect.objectContaining({ source: 'user-si', description: 'SI copy' }),
    expect.objectContaining({ source: 'user-agents', description: 'Agents copy' }),
  ])
  const path = app.url + '/api/skills/' + skills[0].id
  expect(JSON.parse((await http(path, headers)).text)).toMatchObject({ body: 'SI copy', enabled: true })
  expect((await http(path + '/enabled', headers, 'PUT', '{"enabled":false}')).status).toBe(200)
  const workspaceSkills = `/api/workspaces/${workspaceId}/skills`
  const summary = async (url: string, requestHeaders: Record<string, string>) =>
    JSON.parse((await http(url + workspaceSkills, requestHeaders)).text).skills.find((skill: { name: string }) => skill.name === 'review')
  expect(await summary(app.url, headers)).toMatchObject({ description: 'Agents copy', source: 'user-agents' })
  await app.server.close()

  const restarted = new WebServer(app.config)
  cleanups.push(() => restarted.close())
  const active = await restarted.start()
  const freshHeaders = { Cookie: await cookie(active.authUrl) }
  expect(await summary(active.url, freshHeaders)).toMatchObject({ description: 'Agents copy', source: 'user-agents' })
  expect(JSON.parse((await http(active.url + '/api/skills/' + skills[0].id, freshHeaders)).text))
    .toMatchObject({ body: 'SI copy', enabled: false })
  await rm(first, { recursive: true })
  expect((await http(active.url + '/api/skills/' + skills[0].id, freshHeaders)).status).toBe(404)
})

it('MCP 设置损坏时普通聊天仍到达模型，Skill 列表保留可读来源', async () => {
  const requests: ReturnType<typeof fixtureRequest>[] = []
  const app = await setup({ modelOptions: { fetch: async (url, init) => {
    requests.push(fixtureRequest(url, String(init?.body)))
    return fixtureReply(url, { content: '收到' }, 'stop', { id: 'degraded-skills' })
  } } })
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const workspaceId = await pickWorkspace(app.url, auth)
  const settings = join(dirname(app.config.modelAuthPath), 'mcp.json')
  const corrupt = '{"version":2,'
  await writeFile(settings, corrupt, { mode: 0o600 })
  for (const [root, name] of [[app.workspace, 'workspace-guide'], [app.config.skillHome, 'personal-guide']]) {
    const directory = join(root, '.si/skills', name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: Fixture skill\n---\nInstructions\n`)
  }
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"fixture-key"}')).status).toBe(200)
  const { id: sessionId } = await createSession(app.url, auth, workspaceId)
  const response = await http(app.url + '/api/messages', headers, 'POST',
    JSON.stringify({ sessionId, text: '你好', modelId: 'deepseek-flash', clientMessageId: randomUUID() }))
  expect(response.status, response.text).toBe(202)
  await vi.waitFor(() => expect(requests).toHaveLength(1))
  expect(requests[0].messages).toContainEqual(expect.objectContaining({ role: 'user', content: '你好' }))
  expect(requests[0].messages[0].content).toContain('<name>workspace-guide</name>')
  expect(requests[0].messages[0].content).not.toContain('<name>personal-guide</name>')

  const list = await http(`${app.url}/api/workspaces/${workspaceId}/skills`, headers)
  expect(list.status).toBe(200)
  expect(JSON.parse(list.text)).toMatchObject({ complete: false, skills: expect.arrayContaining([
    expect.objectContaining({ name: 'workspace-guide', source: 'project-si' }),
    expect.objectContaining({ name: 'personal-guide', source: 'user-si', disableModelInvocation: true }),
  ]) })
  expect((await http(app.url + '/api/plugins', headers)).status).toBe(500)
  expect(await readFile(settings, 'utf8')).toBe(corrupt)

  await writeFile(settings, JSON.stringify({ version: 2, servers: [], plugins: [], disabledPersonalSkills: [] }))
  const workspaceSkills = `${app.url}/api/workspaces/${workspaceId}/skills`
  const healthy = await http(workspaceSkills, headers)
  expect(JSON.parse(healthy.text)).toMatchObject({ complete: true })
  const personal = await http(app.url + '/api/skills/personal', headers)
  expect(personal.status).toBe(200)
  const { id } = JSON.parse(personal.text).skills.find((skill: { name: string }) => skill.name === 'personal-guide')
  const enabled = await http(`${app.url}/api/skills/${id}/enabled`, headers, 'PUT', '{"enabled":false}')
  expect(enabled.status).toBe(200)
  await writeFile(settings, corrupt)
  const degraded = await http(workspaceSkills, headers)
  expect(JSON.parse(degraded.text)).toMatchObject({ complete: false })
  expect(JSON.parse(degraded.text).skills.map((skill: { name: string }) => skill.name)).not.toContain('personal-guide')
  expect(await readFile(settings, 'utf8')).toBe(corrupt)
})

describe('主动中止入口', () => {
  it('沿用来源、授权和 JSON 校验；无效请求不交付 Agent', async () => {
    const abort = vi.fn(async () => true)
    const app = await setup({ createSession: () => ({ ...controlledAgent(), abort }) })
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const url = app.url + '/api/abort'
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const body = JSON.stringify({ sessionId, runId: 'user-1' })
    expect((await http(url, { 'Content-Type': 'application/json' }, 'POST', body)).status).toBe(401)
    for (const invalid of [{ Origin: 'https://evil.example' }, { Host: 'evil.example' }]) {
      expect((await http(url, { ...headers, ...invalid }, 'POST', body)).status).toBe(403)
    }
    expect((await http(url, { Cookie: auth }, 'POST', body)).status).toBe(415)
    expect((await http(url, headers, 'POST', 'x'.repeat(65537))).status).toBe(413)
    const malformed = [{ runId: 0 }, { runId: ' ' }, { runId: 'x'.repeat(129) }, { runId: 'u', extra: true }, { runId: 'u', sessionId: ' ' }]
    for (const value of ['{', 'null', '[]', '{}', ...malformed.map(input => JSON.stringify({ sessionId, ...input }))]) {
      expect((await http(url, headers, 'POST', value)).status).toBe(400)
    }
    expect(abort).not.toHaveBeenCalled()
  })

  it.each([true, false])('等待指定运行收尾后返回同一目标和 handled=%s，无需模型或目录可用', async handled => {
    const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const abort = vi.fn(async () => { entered.resolve(); await release.promise; return handled })
    const app = await setup({ createSession: () => ({ ...controlledAgent(), abort }) })
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    let returned = false
    const pending = http(app.url + '/api/abort', headers, 'POST', JSON.stringify({ sessionId, runId: 'old-user' })).then(value => { returned = true; return value })
    await entered.promise
    expect(returned).toBe(false)
    expect(abort).toHaveBeenCalledExactlyOnceWith('old-user')
    release.resolve()
    const result = await pending
    expect(result.status).toBe(200)
    expect(JSON.parse(result.text)).toEqual({ sessionId, runId: 'old-user', handled })
  })

  it('未装配中止返回 503，内部错误脱敏', async () => {
    const agent = { ...controlledAgent(), abort: undefined as undefined | (() => Promise<boolean>) }
    const app = await setup({ createSession: () => agent })
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const send = () => http(app.url + '/api/abort', headers, 'POST', JSON.stringify({ sessionId, runId: 'user-1' }))
    expect((await send()).status).toBe(503)
    agent.abort = async () => { throw new Error('private-api-key') }
    const result = await send()
    expect(result.status).toBe(500)
    expect(result.text).not.toContain('private-api-key')
  })

  it('HTTP 与订阅断开后已交付的中止仍收尾，重新订阅恢复实际结果', async () => {
    const started = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const agent = new AgentSession({ resolveDirectory: async () => app.workspace, stream: (model, _context, options) => ({
      result: () => new Promise(() => {}),
      async *[Symbol.asyncIterator]() {
        const partial = { role: 'assistant' as const, api: model.api, provider: model.provider, model: model.id, content: [], stopReason: 'pending' as const, timestamp: 1 }
        yield { type: 'start' as const, partial }
        started.resolve()
        if (!options!.signal!.aborted) await new Promise<void>(resolve => options!.signal!.addEventListener('abort', () => resolve(), { once: true }))
        entered.resolve()
        try { yield { type: 'error' as const, reason: 'aborted' as const, error: { ...partial, stopReason: 'aborted' as const } } }
        finally { await release.promise }
      },
    }) })
    const app = await setup({ createSession: () => agent })
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const accepted = await agent.submit({ clientMessageId: 'local', modelId: 'deepseek-flash', text: 'stop me' })
    const socket = await connect(app.url, auth)
    const first = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'first' }))
    expect((await first).snapshot.running).not.toBeNull()
    await started.promise
    const req = request(app.url + '/api/abort', { method: 'POST', headers: { Cookie: auth, 'Content-Type': 'application/json' } })
    req.on('error', () => {})
    req.end(JSON.stringify({ sessionId, runId: accepted.kind === 'message' ? accepted.userMessageId : accepted.compactionId }))
    await entered.promise
    req.destroy()
    socket.terminate()
    release.resolve()
    await vi.waitFor(async () => {
      const controller = new AbortController()
      const state = (await agent.subscribe(controller.signal).next()).value
      controller.abort()
      expect(state).toMatchObject({ snapshot: { running: null } })
    })
    const restored = await connect(app.url, auth)
    const next = nextConversationFrame(restored)
    restored.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'restored' }))
    expect((await next).snapshot).toMatchObject({ running: null, messages: [{}, { message: { stopReason: 'aborted' } }] })
  })
})
function controlledAgent() {
  const active = new Set<AbortSignal>()
  return {
    active,
    subscribe(signal: AbortSignal): AsyncIterable<SessionSubscriptionEvent> {
      active.add(signal)
      signal.addEventListener('abort', () => active.delete(signal), { once: true })
      return (async function* () {
        try {
          yield { type: 'snapshot' as const, snapshot: structuredClone(empty) }
          yield { type: 'update' as const, update: { seq: 1, change: { type: 'accepted' as const, user: { id: 'u1', message: { role: 'user' as const, content: '受控', timestamp: 1 } }, running: { kind: 'task', runId: 'u1', assistantMessageId: 'a1', phase: 'model', activeTools: [] } } } }
          await new Promise<void>(resolve => { if (signal.aborted) resolve(); else signal.addEventListener('abort', () => resolve(), { once: true }) })
        } finally { active.delete(signal) }
      })()
    },
  }
}

describe('Cookie 交换与重启', () => {
  it('303 清理链接、正确 Cookie 属性、有效访问不续期且密钥不泄露', async () => {
    const app = await setup()
    const response = await http(app.authUrl)
    expect(response.status).toBe(303)
    expect(response.headers.location).toBe('./')
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.headers['referrer-policy']).toBe('no-referrer')
    const setCookie = response.headers['set-cookie']![0]!
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    expect(setCookie).toContain('Path=/')
    expect(setCookie).toContain('Max-Age=2592000')
    expect(setCookie).not.toContain('Secure')
    const credentials = setCookie.split(';')[0]!
    const page = await http(app.url, { Cookie: credentials })
    expect(page.status).toBe(200)
    expect(page.text).toContain('聊天')
    expect(page.headers['set-cookie']).toBeUndefined()
    const secret = JSON.parse(await readFile(app.config.browserSecretPath, 'utf8')).secret
    expect(setCookie + response.text + page.text).not.toContain(secret)
    expect((await http(app.authUrl)).status).toBe(303)
    expect((await http(app.url + '/assets/app.js', { Cookie: credentials })).status).toBe(200)
    expect((await http(app.url + '/assets/app.js')).status).toBe(401)
    expect((await http(app.url + '/api/messages', { Cookie: credentials })).status).toBe(404)
  })
  it('未授权、篡改、过期和未来签发时间均拒绝，不为已建立 WS 添加到期关闭', async () => {
    let now = 100000
    const app = await setup({ now: () => now })
    expect((await http(app.url)).status).toBe(401)
    expect((await http(app.url + '/?token=wrong')).status).toBe(401)
    const credentials = await cookie(app.authUrl)
    expect((await http(app.url, { Cookie: credentials + 'x' })).status).toBe(401)
    now--
    expect((await http(app.url, { Cookie: credentials })).status).toBe(401)
    now++
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials)
    now += 30 * 86400000
    expect((await http(app.url, { Cookie: credentials })).status).toBe(401)
    expect(await rejectedHandshake(app.url, { Cookie: credentials })).toBe(401)
    const next = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'after-expiry' }))
    expect((await next).snapshot).toEqual(emptyWithSubagents)
  })
  it('同密钥同地址重启 Cookie 可用，启动令牌更新，换密钥重启后 Cookie 失效', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    const port = new URL(app.url).port
    await app.server.close()
    const second = new WebServer({ ...app.config, port: Number(port) })
    cleanups.push(() => second.close())
    const restarted = await second.start()
    expect(restarted.authUrl).not.toBe(app.authUrl)
    expect((await http(restarted.url, { Cookie: credentials })).status).toBe(200)
    expect((await http(app.authUrl)).status).toBe(401)
    await second.close()
    await writeFile(app.config.browserSecretPath, JSON.stringify({ version: 1, secret: randomBytes(32).toString('base64url') }), { mode: 0o600 })
    const third = new WebServer({ ...app.config, port: Number(port) })
    cleanups.push(() => third.close())
    const changed = await third.start()
    expect((await http(changed.url, { Cookie: credentials })).status).toBe(401)
  })
  it('Cookie 名称和值均绑定地址端口', async () => {
    const first = await setup()
    const second = await setup({ browserSecretPath: first.config.browserSecretPath })
    const a = await cookie(first.authUrl)
    const b = await cookie(second.authUrl)
    expect(a.split('=')[0]).not.toBe(b.split('=')[0])
    expect((await http(second.url, { Cookie: a })).status).toBe(401)
    expect((await http(second.url, { Cookie: b.split('=')[0] + '=' + a.slice(a.indexOf('=') + 1) })).status).toBe(401)
  })
})

describe('阶段二模型配置', () => {
  it('授权查询、保存、替换和删除均返回无 Key 的本地发现', async () => {
    const app = await setup()
    const headers = { Cookie: await cookie(app.authUrl), Origin: app.url, 'Content-Type': 'application/json' }
    const missing = await http(app.url + '/api/models', headers)
    expect(missing.status).toBe(200)
    expect(JSON.parse(missing.text)).toMatchObject({ models: [], providers: expect.arrayContaining([expect.objectContaining({ id: 'deepseek', status: { state: 'missing' } })]) })
    for (const apiKey of ['stage2-first-fake-key', 'stage2-replacement-fake-key']) {
      const response = await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey }))
      expect(response.status).toBe(200)
      expect(JSON.parse(response.text)).toMatchObject({ models: expect.arrayContaining([expect.objectContaining({ id: 'deepseek-flash', provider: 'deepseek' })]),
        defaultSelection: { modelId: 'deepseek-flash', provider: 'deepseek', reasoningEffort: 'high' } })
      expect(response.text).not.toContain(apiKey)
      expect(response.headers['cache-control']).toBe('no-store')
      expect(JSON.parse(await readFile(app.config.modelAuthPath, 'utf8')).deepseek.key).toBe(apiKey)
    }
    const removed = await http(app.url + '/api/providers/deepseek', headers, 'DELETE')
    expect(removed.status).toBe(200)
    expect(JSON.parse(removed.text)).toMatchObject({ models: [], providers: expect.arrayContaining([expect.objectContaining({ id: 'deepseek', status: { state: 'missing' } })]) })
    expect(JSON.parse(await readFile(app.config.modelAuthPath, 'utf8'))).toEqual({})
  })
  it('未授权、跨站和非法输入均拒绝，不能写文件或泄露正文', async () => {
    const app = await setup()
    const url = app.url + '/api/providers/deepseek'
    const secret = 'stage2-never-expose-this'
    const body = JSON.stringify({ apiKey: secret })
    expect((await http(url, { 'Content-Type': 'application/json' }, 'PUT', body)).status).toBe(401)
    const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
    expect((await http(url, { ...headers, Origin: 'https://untrusted.invalid' }, 'PUT', body)).status).toBe(403)
    expect((await http(url, { ...headers, Origin: 'null' }, 'DELETE')).status).toBe(403)
    for (const value of ['{', '{}', '[]', 'null', '{"apiKey":23}', JSON.stringify({ apiKey: secret, path: '/tmp/elsewhere' }), JSON.stringify({ apiKey: 'bad\r\nheader' })]) {
      const response = await http(url, headers, 'PUT', value)
      expect(response.status).toBe(400)
      expect(response.text).not.toContain(secret)
    }
    expect((await http(url, { ...headers, 'Content-Type': 'text/plain' }, 'PUT', body)).status).toBe(415)
    expect((await http(url, headers, 'PUT', JSON.stringify({ apiKey: secret.repeat(4000) }))).status).toBe(413)
    await expect(readFile(app.config.modelAuthPath)).rejects.toMatchObject({ code: 'ENOENT' })
    expect((await http(app.url + '/api/models')).status).toBe(401)
  })
  it('坏模型文件仍能授权和打开设置，更新失败保留原文件并脱敏', async () => {
    const app = await setup()
    const original = '{bad-json-stage2-private-value'
    await writeFile(app.config.modelAuthPath, original, { mode: 0o600 })
    const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
    expect((await http(app.url, headers)).status).toBe(200)
    const models = await http(app.url + '/api/models', headers)
    expect(JSON.parse(models.text)).toMatchObject({ models: [], providers: expect.arrayContaining([expect.objectContaining({ id: 'deepseek', status: expect.objectContaining({ state: 'error' }) })]) })
    for (const method of ['PUT', 'DELETE']) {
      const response = await http(app.url + '/api/providers/deepseek', headers, method, method === 'PUT' ? '{"apiKey":"new-fake-key"}' : undefined)
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.text).not.toContain(original)
      expect(response.text).not.toContain('new-fake-key')
      expect(await readFile(app.config.modelAuthPath, 'utf8')).toBe(original)
    }
  })
  it('成功配置和外部变化通知所有连接，不更改对话序号，关闭后可重启', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const a = await connect(app.url, credentials)
    const b = await connect(app.url, credentials)
    const frames: any[][] = [[], []]
    for (const [index, socket] of [a, b].entries()) {
      socket.on('message', value => frames[index]!.push(JSON.parse(String(value))))
      socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: `models-${index}` }))
    }
    await vi.waitFor(() => expect(frames.every(list => list.some(frame => frame.type === 'snapshot'))).toBe(true))
    const counts = frames.map(list => list.filter(frame => frame.type === 'models_changed').length)
    const headers = { Cookie: credentials, 'Content-Type': 'application/json' }
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"notification-fake-key"}')).status).toBe(200)
    await vi.waitFor(() => expect(frames.every((list, index) => list.filter(frame => frame.type === 'models_changed').length > counts[index]!)).toBe(true))
    const afterFirst = frames.map(list => list.filter(frame => frame.type === 'models_changed').length)
    expect((await http(app.url + '/api/providers/moonshotai-cn', headers, 'PUT', '{"apiKey":"second-provider-fake-key"}')).status).toBe(200)
    await vi.waitFor(() => expect(frames.every((list, index) => list.filter(frame => frame.type === 'models_changed').length > afterFirst[index]!)).toBe(true))
    const view = JSON.parse((await http(app.url + '/api/models', headers)).text)
    expect(new Set(view.models.map((model: { provider: string }) => model.provider))).toEqual(new Set(['deepseek', 'moonshotai-cn']))
    const before = frames.map(list => list.filter(frame => frame.type === 'models_changed').length)
    await writeFile(app.config.modelAuthPath, '{invalid external data', { mode: 0o600 })
    await vi.waitFor(() => expect(frames.every((list, index) => list.filter(frame => frame.type === 'models_changed').length > before[index]!)).toBe(true), { timeout: 5000 })
    expect(JSON.parse((await http(app.url + '/api/models', headers)).text).providers.find((provider: { id: string }) => provider.id === 'deepseek').status.state).toBe('error')
    for (const list of frames) {
      expect(list.filter(frame => frame.type === 'snapshot').map(frame => frame.snapshot.seq)).toEqual([0])
      expect(list.some(frame => frame.type === 'update')).toBe(false)
      expect(JSON.stringify(list)).not.toContain('notification-fake-key')
    }
    await app.server.close()
    const restarted = new WebServer({ ...app.config, port: Number(new URL(app.url).port) })
    cleanups.push(() => restarted.close())
    await restarted.start()
    expect(JSON.parse((await http(app.url + '/api/models', headers)).text).providers.find((provider: { id: string }) => provider.id === 'deepseek').status.state).toBe('error')
  })
})

describe('目标来源拒绝与握手授权', () => {
  it('Host/Origin/显式跨站同样保护 HTTP 和 WS，Origin 缺失不免授权', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    for (const headers of [{ Host: 'attacker.test' }, { Host: '127.0.0.1:1' }, { Origin: 'null' }, { Origin: 'https://attacker.test' }, { Origin: 'http://127.0.0.1:1' }, { Origin: app.url + '/bad' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      expect((await http(app.url, { Cookie: credentials, ...headers })).status).toBe(403)
      expect(await rejectedHandshake(app.url, { Cookie: credentials, ...headers })).toBe(403)
    }
    expect((await http(app.url)).status).toBe(401)
    expect(await rejectedHandshake(app.url, {})).toBe(401)
    const socket = await connect(app.url, credentials, { Origin: app.url })
    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect((await http(app.url, { Cookie: credentials, 'X-Forwarded-Host': 'attacker.test', 'X-Forwarded-Proto': 'https' })).status).toBe(200)
  })
  it('路径穿越不能读取页面目录以外内容，缺失页面不伪装成功', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    expect((await http(app.url + '/%2e%2e%2fprivate/browser-auth.json', { Cookie: credentials })).status).toBe(404)
    expect((await http(app.url + '/missing.js', { Cookie: credentials })).status).toBe(404)
    await rm(join(app.config.webRoot, 'index.html'))
    expect((await http(app.url, { Cookie: credentials })).status).toBe(404)
  })
})

describe('会话订阅转发与清理', () => {
  it('waits for old session cleanup and restores two viewers on their original subscriptions', async () => {
    const entered = Promise.withResolvers<void>()
    const exited = Promise.withResolvers<void>()
    const release = vi.spyOn(McpManager.prototype, 'releaseSession').mockImplementationOnce(async () => {
      entered.resolve()
      await exited.promise
    })
    const app = await setup({ sessionIdleMs: 200 })
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const first = await connect(app.url, auth)
    const second = await connect(app.url, auth)
    const subscribe = (socket: WebSocket, subscriptionId: string) => {
      const next = nextConversationFrame(socket)
      socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId }))
      return next
    }
    try {
      const snapshots = await Promise.all([subscribe(first, 'first'), subscribe(second, 'second')])
      expect(snapshots.map(frame => frame.type)).toEqual(['snapshot', 'snapshot'])
      first.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'first' }))
      await new Promise(resolve => setTimeout(resolve, 230))
      expect(release).not.toHaveBeenCalled()
      second.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'second' }))
      await entered.promise
      const waiting = await Promise.all([subscribe(first, 'restore-first'), subscribe(second, 'restore-second')])
      expect(waiting).toEqual(['restore-first', 'restore-second'].map(subscriptionId =>
        ({ type: 'subscription_restoring', sessionId, subscriptionId })))
      const restored = Promise.all([nextConversationFrame(first), nextConversationFrame(second)])
      exited.resolve()
      const frames = await restored
      expect(frames.map(frame => frame.subscriptionId)).toEqual(['restore-first', 'restore-second'])
      expect(frames.map(frame => frame.snapshot)).toEqual(snapshots.map(frame => frame.snapshot))
      expect(release).toHaveBeenCalledTimes(1)
    } finally { exited.resolve() }
  })

  it('在原连接回应探测并继续发送原订阅的更新', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    const headers = { Cookie: credentials, 'Content-Type': 'application/json' }
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials)
    const snapshot = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'active' }))
    expect(await snapshot).toMatchObject({ type: 'snapshot', subscriptionId: 'active' })

    const reply = Promise.race([
      nextConversationFrame(socket),
      once(socket, 'close').then(([code]) => ({ type: 'closed', code })),
    ])
    socket.send(JSON.stringify({ type: 'ping', probeId: 'check-1' }))
    expect(await reply).toEqual({ type: 'pong', probeId: 'check-1' })

    const update = nextConversationFrame(socket)
    const response = await http(app.url + '/api/sessions/' + sessionId + '/permission', headers, 'PUT', '{"permissionMode":"read-only"}')
    expect(response.status).toBe(200)
    expect(await update).toMatchObject({
      type: 'update', sessionId, subscriptionId: 'active',
      update: { change: { type: 'permission', permissionMode: 'read-only' } },
    })
  })
  it('握手不订阅，目标编号收到真实空快照，多页面共享会话', async () => {
    const app = await setup()
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    for (const subscriptionId of ['one', 'two']) {
      const socket = await connect(app.url, credentials)
      const next = nextConversationFrame(socket)
      socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId }))
      expect(await next).toEqual({ type: 'snapshot', sessionId, subscriptionId, snapshot: emptyWithSubagents })
    }
  })
  it('受控源先快照后更新，替换/取消只释放所属订阅和连接', async () => {
    const agent = controlledAgent()
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials)
    const other = await connect(app.url, credentials)
    expect(agent.active.size).toBe(0)
    const frames: any[] = []
    socket.on('message', data => { const frame = JSON.parse(String(data)); if (!frame.type.endsWith('_changed')) frames.push(frame) })
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'old' }))
    await vi.waitFor(() => expect(frames).toHaveLength(2))
    expect(frames.map(frame => frame.type)).toEqual(['snapshot', 'update'])
    expect(frames[1].update.seq).toBe(1)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'new' }))
    other.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'other' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(2))
    await vi.waitFor(() => expect(frames).toHaveLength(4))
    expect(frames.slice(2).map(frame => frame.subscriptionId)).toEqual(['new', 'new'])
    socket.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'old' }))
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(agent.active.size).toBe(2)
    socket.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: 'new' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    other.close()
    await vi.waitFor(() => expect(agent.active.size).toBe(0))
  })
  it.each(['{', '{"type":"subscribe","subscriptionId":""}', '{"type":"subscribe","subscriptionId":2}', '{"type":"subscribe","subscriptionId":"missing-target"}', '{"type":"ping","probeId":""}', '{"type":"unknown"}'])('非法帧 %s 关闭所属连接且释放订阅', async frame => {
    const agent = controlledAgent()
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const bad = await connect(app.url, credentials)
    const good = await connect(app.url, credentials)
    bad.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'bad' }))
    good.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'good' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(2))
    const closed = once(bad, 'close')
    bad.send(frame)
    expect((await closed)[0]).toBe(1008)
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    expect(good.readyState).toBe(WebSocket.OPEN)
  })
  it('发送失败只清理所属连接与订阅', async () => {
    const agent = controlledAgent()
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const failed = await connect(app.url, credentials)
    const good = await connect(app.url, credentials)
    const original = WebSocket.prototype.send
    vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function(this: WebSocket, data: any, ...args: any[]) {
      const frame = JSON.parse(String(data))
      if (frame.type === 'snapshot' && frame.subscriptionId === 'fail') {
        const callback = args.at(-1)
        callback(new Error('controlled send failure'))
        return
      }
      return original.call(this, data, ...args as [any])
    } as any)
    const closed = once(failed, 'close')
    failed.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'fail' }))
    good.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'good' }))
    await closed
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    expect(good.readyState).toBe(WebSocket.OPEN)
  })
  it('发送缓冲超限只清理慢连接，其他页面仍可订阅', async () => {
    const agent = controlledAgent()
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const slow = await connect(app.url, credentials)
    const good = await connect(app.url, credentials)
    vi.spyOn(WebSocket.prototype, 'bufferedAmount', 'get').mockReturnValueOnce(1024 * 1024 + 1)
    const closed = once(slow, 'close')
    slow.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'slow' }))
    await closed
    const next = nextConversationFrame(good)
    good.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'good' }))
    expect((await next).snapshot).toEqual(empty)
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    expect(good.readyState).toBe(WebSocket.OPEN)
  })
  it('旧订阅取消后延迟报错不能关闭替换的新订阅', async () => {
    let calls = 0
    let failOld!: () => void
    const agent = {
      subscribe(signal: AbortSignal): AsyncIterable<SessionSubscriptionEvent> {
        const old = ++calls === 1
        return (async function* () {
          yield { type: 'snapshot' as const, snapshot: structuredClone(empty) }
          if (old) { await new Promise<void>(resolve => { failOld = resolve }); throw new Error('old failure') }
          await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        })()
      },
    }
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials)
    const frames: any[] = []
    socket.on('message', data => { const frame = JSON.parse(String(data)); if (!frame.type.endsWith('_changed')) frames.push(frame) })
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'old' }))
    await vi.waitFor(() => expect(frames).toHaveLength(1))
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'new' }))
    await vi.waitFor(() => expect(frames).toHaveLength(2))
    failOld()
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(socket.readyState).toBe(WebSocket.OPEN)
    expect(frames[1].subscriptionId).toBe('new')
  })
  it('心跳两次无响应清理失活连接，close 清理剩余连接订阅和定时器', async () => {
    const agent = controlledAgent()
    let heartbeat: (() => void) | undefined
    const clear = vi.spyOn(globalThis, 'clearInterval')
    const interval = vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void, milliseconds: number) => {
      expect(milliseconds).toBe(2000)
      heartbeat = callback
      return { unref() {} } as any
    }) as any)
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials, {}, false)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'heart' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    heartbeat!()
    heartbeat!()
    const closed = once(socket, 'close')
    heartbeat!()
    await closed
    await vi.waitFor(() => expect(agent.active.size).toBe(0))
    const live = await connect(app.url, credentials)
    live.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'live' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    const liveClosed = once(live, 'close')
    await app.server.close()
    await liveClosed
    expect(agent.active.size).toBe(0)
    expect(clear).toHaveBeenCalled()
    interval.mockRestore()
  })
  it('非法帧关闭中的对端不回应时 close 仍立即释放全部连接', async () => {
    const agent = controlledAgent()
    const app = await setup({ createSession: () => agent })
    const credentials = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, credentials)
    const socket = await connect(app.url, credentials)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'paused' }))
    await vi.waitFor(() => expect(agent.active.size).toBe(1))
    socket.pause()
    socket.send('{')
    await vi.waitFor(() => expect(agent.active.size).toBe(0))
    const closing = app.server.close()
    const promptly = await Promise.race([closing.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 150))])
    try { expect(promptly).toBe(true) } finally { socket.terminate(); await closing }
  })
  it('未完成 HTTP 请求不会阻止正常退出', async () => {
    const app = await setup()
    const socket = connectTcp(Number(new URL(app.url).port), '127.0.0.1')
    await once(socket, 'connect')
    socket.write('GET / HTTP/1.1\r\nHost: ' + new URL(app.url).host + '\r\n')
    const closed = once(socket, 'close')
    const closing = app.server.close()
    const promptly = await Promise.race([closing.then(() => true), new Promise<boolean>(resolve => setTimeout(() => resolve(false), 150))])
    try { expect(promptly).toBe(true) } finally { socket.destroy(); await closing; await closed }
  })
  it('端口冲突启动失败、签名初始化失败均安全清理', async () => {
    const app = await setup()
    const conflict = new WebServer({ ...app.config, port: Number(new URL(app.url).port), sessionPath: app.config.sessionPath + '.other' })
    await expect(conflict.start()).rejects.toThrow(`${new URL(app.url).host} 已被占用`)
    await conflict.close()
    const old = await readFile(app.config.browserSecretPath)
    await writeFile(app.config.browserSecretPath, 'bad-json')
    const invalid = new WebServer({ ...app.config, port: 0 })
    await expect(invalid.start()).rejects.toThrow()
    await invalid.close()
    expect(await readFile(app.config.browserSecretPath, 'utf8')).toBe('bad-json')
    await writeFile(app.config.browserSecretPath, old)
    expect((await http(app.url, { Cookie: await cookie(app.authUrl) })).status).toBe(200)
  })
})

describe('消息提交与模型生命周期', () => {
  const baseMessage = { clientMessageId: 'local-http', modelId: 'deepseek-flash', text: '  原文\n保留  ' }

  it('提交沿用授权和来源校验，拒绝无效输入，不写正式消息', async () => {
    const app = await setup()
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const sessionId = await pickSession(app.url, auth)
    const message = { ...baseMessage, sessionId }
    expect((await http(app.url + '/api/messages', {}, 'POST', JSON.stringify(message))).status).toBe(401)
    expect((await http(app.url + '/api/messages', { ...headers, Origin: 'https://evil.invalid' }, 'POST', JSON.stringify(message))).status).toBe(403)
    expect((await http(app.url + '/api/messages', { Cookie: auth }, 'POST', JSON.stringify(message))).status).toBe(415)
    for (const body of ['{', 'null', '{}', JSON.stringify({ ...message, extra: true }), JSON.stringify({ ...message, text: ' \n ' }), JSON.stringify({ ...message, modelId: 'unknown' }), JSON.stringify({ ...message, clientMessageId: 'x'.repeat(129) })]) {
      expect((await http(app.url + '/api/messages', headers, 'POST', body)).status).toBe(400)
    }
    expect((await http(app.url + '/api/messages', headers, 'POST', JSON.stringify({ ...message, text: 'x'.repeat(65536) }))).status).toBe(413)
    const socket = await connect(app.url, auth)
    const first = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'after-rejects' }))
    expect((await first).snapshot).toEqual(emptyWithSubagents)
  })

  it('凭据未配置时拒绝提交并保持会话为空', async () => {
    const app = await setup()
    const auth = await cookie(app.authUrl)
    const sessionId = await pickSession(app.url, auth)
    const response = await http(app.url + '/api/messages', { Cookie: auth, 'Content-Type': 'application/json' }, 'POST', JSON.stringify({ ...baseMessage, sessionId }))
    expect(response.status).toBe(400)
    expect(JSON.parse(response.text).error).toContain('重新选择')
    const snapshot = await serverSnapshot(app.url, auth, sessionId)
    expect(snapshot.running).toBeNull()
    expect(snapshot.messages).toEqual([])
  })

  it('真实 SDK 流跨断线继续，重订阅恢复同一进度；关闭服务取消当前调用', async () => {
    let upstream: ReturnType<typeof fixtureStream> | undefined
    let calls = 0, aborted = false
    const send = (delta: object) => upstream!.delta(delta)
    const controlledFetch: typeof fetch = async (url, init) => {
      calls++
      expect(new Headers(init?.headers).get('authorization')).toBe('Bearer controlled-server-key')
      expect(new URL(String(url)).pathname).toBe('/chat/completions')
      expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'deepseek-flash', stream: true })
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        upstream = fixtureStream(url, frame => controller.enqueue(new TextEncoder().encode(frame)), { id: 'response-1', model: 'provider-model' })
        init?.signal?.addEventListener('abort', () => { aborted = true; controller.error(new DOMException('cancelled', 'AbortError')) }, { once: true })
      } }), { headers: { 'Content-Type': 'text/event-stream' } })
    }
    const app = await setup({ modelOptions: { fetch: controlledFetch } })
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey: 'controlled-server-key' }))).status).toBe(200)
    const sessionId = await pickSession(app.url, auth)
    const socket = await connect(app.url, auth)
    const frames: any[] = []
    socket.on('message', data => frames.push(JSON.parse(String(data))))
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'live' }))
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'snapshot')).toBe(true))
    const message = { ...baseMessage, sessionId }
    const response = await http(app.url + '/api/messages', headers, 'POST', JSON.stringify(message))
    expect(response.status).toBe(202)
    await vi.waitFor(() => expect(calls).toBe(1))
    const duplicate = await http(app.url + '/api/messages', headers, 'POST', JSON.stringify(message))
    expect(duplicate.status).toBe(202)
    expect(JSON.parse(duplicate.text)).toEqual(JSON.parse(response.text))
    expect((await http(app.url + '/api/messages', headers, 'POST', JSON.stringify({ ...message, text: 'different' }))).status).toBe(409)
    expect(calls).toBe(1)
    send({ reasoning_content: '想一想' })
    send({ content: 'A' })
    await vi.waitFor(() => expect(frames.some(frame => frame.update?.change.event?.type === 'text_delta')).toBe(true))
    socket.close()
    await once(socket, 'close')
    expect(aborted).toBe(false)
    send({ content: 'B' })
    const restored = await connect(app.url, auth)
    const first = nextConversationFrame(restored)
    restored.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'restored' }))
    const snapshot = (await first).snapshot
    expect(snapshot.running?.runId).toBe(JSON.parse(response.text).userMessageId)
    expect(snapshot.messages[1].message.content).toEqual([expect.objectContaining({ type: 'thinking', thinking: '想一想' }), { type: 'text', text: 'AB' }])
    expect(calls).toBe(1)
    await app.server.close()
    expect(aborted).toBe(true)
  })
})

it('3 MiB 原始历史快照写完后继续交付紧随增量和配置通知', async () => {
  const longText = 'x'.repeat(3 * 1024 * 1024)
  const snapshot: ConversationSnapshot = {
    ...empty, seq: 1,
    messages: [{ id: 'u-large', message: { role: 'user', content: longText, timestamp: 1 } }],
    compactions: [{ id: 'compact-large', trigger: 'manual', startedAt: 0, status: 'success', finishedAt: 1,
      summary: 'earlier summary', firstKeptMessageId: 'u-large', contextLastMessageId: 'u-large', estimatedBefore: 1_000_000, estimatedAfter: 800_000 }],
  }
  const agent = {
    async *subscribe(signal: AbortSignal): AsyncIterable<SessionSubscriptionEvent> {
      yield { type: 'snapshot', snapshot }
      yield { type: 'update', update: { seq: 2, change: { type: 'task', running: null } } }
      if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
    },
  }
  const app = await setup({ createSession: () => agent })
  const auth = await cookie(app.authUrl)
  const sessionId = await pickSession(app.url, auth)
  const socket = await connect(app.url, auth)
  const frames: any[] = []
  socket.on('message', data => frames.push(JSON.parse(String(data))))
  socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'large' }))
  await vi.waitFor(() => expect(frames.filter(frame => frame.type === 'snapshot' || frame.type === 'update')).toHaveLength(2))
  expect(frames[0].snapshot.messages[0].message.content).toBe(longText)
  expect(frames[0].snapshot.compactions).toEqual(snapshot.compactions)
  expect(frames[1]).toMatchObject({ type: 'update', subscriptionId: 'large', update: { seq: 2 } })
  expect(socket.readyState).toBe(WebSocket.OPEN)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"large-snapshot-key"}')).status).toBe(200)
  await vi.waitFor(() => expect(frames.some(frame => frame.type === 'models_changed')).toBe(true))
})

it('快照发送回调未完成时等待增量并合并重复通知', async () => {
  const app = await setup({ createSession: controlledAgent })
  const auth = await cookie(app.authUrl)
  const sessionId = await pickSession(app.url, auth)
  const socket = await connect(app.url, auth)
  const release = Promise.withResolvers<void>(), releaseNotification = Promise.withResolvers<void>()
  let firstNotification = false
  const original = WebSocket.prototype.send
  vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data: any, ...args: any[]) {
    const frame = JSON.parse(String(data))
    if (frame.type === 'snapshot' && frame.subscriptionId === 'callback') {
      const callback = args.at(-1)
      args[args.length - 1] = (error?: Error) => { if (error) callback(error); else void release.promise.then(() => callback()) }
    } else if (frame.type === 'models_changed' && firstNotification) {
      firstNotification = false
      const callback = args.at(-1)
      args[args.length - 1] = (error?: Error) => { if (error) callback(error); else void releaseNotification.promise.then(() => callback()) }
    }
    return original.call(this, data, ...args as [any])
  } as any)
  const frames: any[] = []
  socket.on('message', data => frames.push(JSON.parse(String(data))))
  socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'callback' }))
  try {
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'snapshot')).toBe(true))
    firstNotification = true
    for (let index = 0; index < 100; index++) (app.server as unknown as { notify(type: string): void }).notify('models_changed')
    expect(frames.filter(frame => frame.type === 'update' || frame.type === 'models_changed')).toHaveLength(0)
    release.resolve()
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'models_changed')).toBe(true))
    expect(frames.filter(frame => frame.type === 'models_changed')).toHaveLength(1)
    ;(app.server as unknown as { notify(type: string): void }).notify('models_changed')
    releaseNotification.resolve()
    await vi.waitFor(() => expect(frames.filter(frame => frame.type === 'models_changed')).toHaveLength(2))
    expect(frames.find(frame => frame.type === 'update').update.seq).toBe(1)
    expect(socket.readyState).toBe(WebSocket.OPEN)
  } finally { release.resolve(); releaseNotification.resolve() }
})

it('发送未完成时反复替换订阅只为最后一个订阅读取新快照', async () => {
  const agent = controlledAgent(), subscribe = vi.spyOn(agent, 'subscribe')
  const app = await setup({ createSession: () => agent })
  const auth = await cookie(app.authUrl)
  const sessionId = await pickSession(app.url, auth)
  const socket = await connect(app.url, auth)
  const release = Promise.withResolvers<void>(), original = WebSocket.prototype.send
  vi.spyOn(WebSocket.prototype, 'send').mockImplementation(function (this: WebSocket, data: any, ...args: any[]) {
    const frame = JSON.parse(String(data))
    if (frame.type === 'snapshot' && frame.subscriptionId === 'blocked') {
      const callback = args.at(-1)
      args[args.length - 1] = (error?: Error) => { if (error) callback(error); else void release.promise.then(() => callback()) }
    }
    return original.call(this, data, ...args as [any])
  } as any)
  const frames: any[] = []
  socket.on('message', data => frames.push(JSON.parse(String(data))))
  socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'blocked' }))
  try {
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'snapshot')).toBe(true))
    for (let index = 0; index < 100; index++) socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: `replacement-${index}` }))
    const pong = once(socket, 'pong')
    socket.ping('processed-replacements')
    await pong
    expect(subscribe).toHaveBeenCalledTimes(1)
    release.resolve()
    await vi.waitFor(() => expect(frames.some(frame => frame.type === 'snapshot' && frame.subscriptionId === 'replacement-99')).toBe(true))
    expect(subscribe).toHaveBeenCalledTimes(2)
    expect(socket.readyState).toBe(WebSocket.OPEN)
  } finally { release.resolve() }
})

async function serverSnapshot(url: string, auth: string, sessionId: string, subscriptionId = 'snapshot') {
  const socket = await connect(url, auth)
  const next = nextConversationFrame(socket)
  socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId }))
  const snapshot = (await next).snapshot as ConversationSnapshot
  socket.terminate()
  return snapshot
}

it('公开会话列表在浏览另一会话时跟踪待回答、已完成与中止，并在重启后保留结果', async () => {
  const turns: ((delta: object, reason: 'stop' | 'tool_calls' | 'length') => void)[] = []
  const app = await setup({ modelOptions: { fetch: async (url, init) => new Response(new ReadableStream({
    start(controller) {
      const upstream = fixtureStream(url, frame => controller.enqueue(new TextEncoder().encode(frame)), { id: 'sidebar-result', model: 'deepseek-flash' })
      turns.push((delta, reason) => { upstream.delta(delta); upstream.finish(reason); controller.close() })
      init?.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')), { once: true })
    },
  }), { headers: { 'Content-Type': 'text/event-stream' } }) } })
  const finish = (turn: number, delta: object, reason: 'stop' | 'tool_calls' | 'length' = 'stop') => turns[turn]!(delta, reason)
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const post = (path: string, data: object) => http(app.url + path, headers, 'POST', JSON.stringify(data))
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey: 'controlled-sidebar-key' }))).status).toBe(200)
  const workspaceId = await pickWorkspace(app.url, auth)
  const session = await createSession(app.url, auth, workspaceId)
  const other = await createSession(app.url, auth, workspaceId)
  const readRow = async (url = app.url, browserCookie = auth) => {
    const response = await http(url + '/api/sessions', { Cookie: browserCookie })
    expect(response.status).toBe(200)
    return (JSON.parse(response.text).sessions as SessionSummary[]).find(row => row.id === session.id)!
  }
  const socket = await connect(app.url, auth)
  const frames: string[] = []
  socket.on('message', data => frames.push(JSON.parse(String(data)).type))
  socket.send(JSON.stringify({ type: 'subscribe', sessionId: other.id, subscriptionId: 'other-chat' }))
  await vi.waitFor(() => expect(frames).toContain('snapshot'))
  const first = await post('/api/messages', { sessionId: session.id, modelId: 'deepseek-flash', clientMessageId: randomUUID(), text: '请选一个' })
  expect(first.status).toBe(202)
  const runId = JSON.parse(first.text).userMessageId
  await vi.waitFor(() => expect(turns).toHaveLength(1))
  const running = await readRow()
  expect(running).toMatchObject({ activity: 'running', lastUserMessageAt: expect.any(Number) })
  expect(running.lastResult).toBeUndefined()
  await vi.waitFor(() => expect(frames).toContain('session_activity_changed'))

  finish(0, { tool_calls: [{ index: 0, id: 'sidebar-question', type: 'function', function: {
    name: 'ask_user_question', arguments: JSON.stringify({ timeout: -1, questions: [{ id: 'answer', question: '选 A 吗？' }] }),
  } }] }, 'tool_calls')
  await vi.waitFor(async () => expect((await readRow()).activity).toBe('waiting'))
  const gate = (await serverSnapshot(app.url, auth, session.id)).interaction!.questions[0]!
  expect((await post(`/api/sessions/${session.id}/questions/${gate.id}/reply`, { replyId: 'sidebar-answer', answers: [{ id: 'answer', selected: [], custom: 'A' }] })).status).toBe(200)
  await vi.waitFor(() => expect(turns).toHaveLength(2))
  expect((await readRow()).activity).toBe('running')
  finish(1, { content: '已选择 A。' })
  await vi.waitFor(async () => expect((await readRow()).lastResult).toMatchObject({ runId, status: 'completed', finishedAt: expect.any(Number) }))
  const completed = await readRow()
  expect(completed.activity).toBeUndefined()
  expect(completed.lastUserMessageAt).toBe(running.lastUserMessageAt)

  const next = await post('/api/messages', { sessionId: session.id, modelId: 'deepseek-flash', clientMessageId: randomUUID(), text: '中止此轮' })
  expect(next.status).toBe(202)
  await vi.waitFor(() => expect(turns).toHaveLength(3))
  expect((await post('/api/abort', { sessionId: session.id, runId: JSON.parse(next.text).userMessageId })).status).toBe(200)
  const stopped = await readRow()
  expect(stopped.activity).toBeUndefined()
  expect(stopped.lastResult).toEqual(completed.lastResult)
  expect(stopped.lastUserMessageAt).toBeGreaterThan(running.lastUserMessageAt!)

  await app.server.close()
  const restarted = new WebServer(app.config)
  cleanups.push(() => restarted.close())
  const { url, authUrl } = await restarted.start()
  expect(await readRow(url, await cookie(authUrl))).toEqual(stopped)
}, 15000)

function summaryProvider() {
  let calls = 0, summaryCalls = 0, aborted = false
  let summary: ReadableStreamDefaultController<Uint8Array> | undefined
  let finishSummary: (() => void) | undefined
  const options = { id: 'controlled-compaction', model: 'deepseek-flash', usage: { prompt_tokens: 200, completion_tokens: 20, total_tokens: 220 } }
  const controlledFetch: typeof fetch = async (url, init) => {
    const body = fixtureRequest(url, String(init?.body))
    if (String(body.messages.at(-1)?.content).startsWith('You are now acting as a context compaction engine for a coding agent.')) {
      summaryCalls++
      return new Response(new ReadableStream<Uint8Array>({ start(controller) {
        summary = controller
        const upstream = fixtureStream(url, frame => controller.enqueue(new TextEncoder().encode(frame)), options)
        const abort = () => { aborted = true; controller.error(new DOMException('cancelled', 'AbortError')) }
        init?.signal?.addEventListener('abort', abort, { once: true })
        finishSummary = () => {
          init?.signal?.removeEventListener('abort', abort)
          upstream.delta({ content: '项目青禾；仅修改临时工作区。' })
          upstream.finish()
          controller.close()
        }
      } }), eventStream)
    }
    calls++
    return fixtureReply(url, { content: '任务进展已记录。' }, 'stop', options)
  }
  return {
    fetch: controlledFetch,
    get calls() { return calls }, get summaryCalls() { return summaryCalls }, get aborted() { return aborted },
    finish(failed = false) {
      if (failed) summary!.error(new Error('controlled summary failure'))
      else finishSummary!()
    },
  }
}

describe('压缩的正式 HTTP/WS 生命周期', () => {
  it('没有可整理历史时返回独立命令回执和未执行记录，不新增聊天消息', async () => {
    const app = await setup()
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const sessionId = await pickSession(app.url, auth)
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"compaction-fixture-key"}')).status).toBe(200)
    const response = await http(app.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId, clientMessageId: 'empty-compact', modelId: 'deepseek-flash', text: ' /compact\n',
    }))
    expect(response.status).toBe(202)
    const accepted = JSON.parse(response.text)
    expect(accepted).toMatchObject({ kind: 'compaction', clientMessageId: 'empty-compact', compactionId: expect.any(String) })
    expect(accepted.userMessageId).toBeUndefined()
    await vi.waitFor(async () => {
      const snapshot = await serverSnapshot(app.url, auth, sessionId)
      expect(snapshot.running).toBeNull()
      expect(snapshot.messages).toEqual([])
      expect(snapshot.compactions).toMatchObject([{ id: accepted.compactionId, status: 'skipped', clientMessageId: 'empty-compact' }])
    })
  })

  it.each(['success', 'failed', 'aborted'] as const)('断线后压缩 %s 的原始历史和结果可恢复，命令只执行一次', async outcome => {
    const provider = summaryProvider()
    const app = await setup({ compaction: { triggerTokens: 100_000, keepRecentTokens: 30 }, modelOptions: { fetch: provider.fetch } })
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const sessionId = await pickSession(app.url, auth)
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"compaction-fixture-key"}')).status).toBe(200)
    const submit = (clientMessageId: string, text: string) => http(app.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId, clientMessageId, modelId: 'deepseek-flash', text,
    }))
    for (let index = 0; index < 2; index++) {
      expect((await submit(`seed-${index}`, `项目青禾；仅修改临时工作区。${'earlier data '.repeat(300)}`)).status).toBe(202)
      await vi.waitFor(async () => expect((await serverSnapshot(app.url, auth, sessionId)).running).toBeNull())
    }
    const before = await serverSnapshot(app.url, auth, sessionId)
    const response = await submit('manual-compact', '/compact')
    expect(response.status).toBe(202)
    const accepted = JSON.parse(response.text)
    expect(accepted.kind).toBe('compaction')
    await vi.waitFor(() => expect(provider.summaryCalls).toBe(1))
    const socket = await connect(app.url, auth), first = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'during' }))
    expect((await first).snapshot).toMatchObject({ running: { kind: 'compaction', runId: accepted.compactionId }, compactions: [{ status: 'running' }] })
    expect((await submit('rejected-busy', '/compact')).status).toBe(409)
    socket.close()
    await once(socket, 'close')
    expect(provider.aborted).toBe(false)
    expect((await http(app.url + '/api/abort', headers, 'POST', JSON.stringify({ sessionId, runId: 'stale-id' }))).text).toContain('"handled":false')
    if (outcome === 'aborted') {
      const stopped = await http(app.url + '/api/abort', headers, 'POST', JSON.stringify({ sessionId, runId: accepted.compactionId }))
      expect(JSON.parse(stopped.text)).toEqual({ sessionId, runId: accepted.compactionId, handled: true })
    } else if (outcome === 'success') {
      const crossing = await connect(app.url, auth), frames: any[] = []
      crossing.on('message', data => { const frame = JSON.parse(String(data)); if (frame.type === 'snapshot' || frame.type === 'update') frames.push(frame) })
      crossing.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'commit-crossing' }))
      provider.finish()
      await vi.waitFor(() => expect(frames.some(frame => frame.snapshot?.compactions.some((record: any) => record.status === 'success')
        || frame.update?.change.type === 'compaction' && frame.update.change.record.status === 'success')).toBe(true))
      const sequences = frames.map(frame => frame.snapshot?.seq ?? frame.update.seq)
      for (let index = 1; index < sequences.length; index++) expect(sequences[index]).toBe(sequences[index - 1] + 1)
      crossing.terminate()
    } else provider.finish(true)
    let restored!: ConversationSnapshot
    await vi.waitFor(async () => {
      restored = await serverSnapshot(app.url, auth, sessionId, 'restored')
      expect(restored.running).toBeNull()
      expect(restored.compactions).toMatchObject([{ id: accepted.compactionId, status: outcome }])
    })
    expect(restored.messages).toEqual(before.messages)
    expect(restored.compactions).toHaveLength(1)
    expect(provider.summaryCalls).toBe(1)
    expect(provider.calls).toBe(2)
    expect(provider.aborted).toBe(outcome !== 'success')
    expect(restored.contextUsage?.breakdown).toBeDefined()
    if (outcome === 'success') {
      expect(restored.compactions[0]).toMatchObject({ summary: '项目青禾；仅修改临时工作区。', summaryUsage: { input: 200 } })
    }
  })

  it('真实暂停读取的连接超过缓冲阈值被清理，后台摘要仍成功且新连接可恢复大快照', async () => {
    let heartbeat!: () => void
    vi.spyOn(globalThis, 'setInterval').mockImplementation(((callback: () => void) => {
      heartbeat = callback
      return { unref() {} } as any
    }) as any)
    const provider = summaryProvider()
    const agent = new AgentSession({ resolveDirectory: async () => app.workspace, compaction: { triggerTokens: 100_000, keepRecentTokens: 30 },
      stream: createModelStream({ readApiKey: async () => 'compaction-fixture-key' }, { fetch: provider.fetch }) })
    const state = (agent as unknown as { state: ConversationSnapshot }).state
    state.messages.push(
      { id: 'old-large', message: { role: 'user', content: 'x'.repeat(3 * 1024 * 1024), timestamp: 1 } },
      { id: 'recent-user', message: { role: 'user', content: 'recent '.repeat(100), timestamp: 2 } },
    )
    const app = await setup({ createSession: () => agent })
    const auth = await cookie(app.authUrl), sessionId = await pickSession(app.url, auth)
    const accepted = await http(app.url + '/api/messages', { Cookie: auth, 'Content-Type': 'application/json' }, 'POST', JSON.stringify({
      sessionId, modelId: 'deepseek-flash', clientMessageId: 'slow-compact', text: '/compact',
    }))
    expect(accepted.status).toBe(202)
    await vi.waitFor(() => expect(provider.summaryCalls).toBe(1))
    let serverSocket!: WebSocket
    const handleUpgrade = WebSocketServer.prototype.handleUpgrade
    vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementationOnce(function (
      this: WebSocketServer, req, socket, head, accept,
    ) {
      handleUpgrade.call(this, req, socket, head, (client, request) => {
        serverSocket = client
        accept(client, request)
      })
    })
    const slow = await connect(app.url, auth)
    slow.pause()
    slow.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'slow-large' }))
    await vi.waitFor(() => expect(serverSocket.bufferedAmount).toBeGreaterThan(1024 * 1024))
    heartbeat()
    await vi.waitFor(() => expect(serverSocket.readyState).toBe(WebSocket.CLOSED))
    slow.terminate()
    expect(provider.aborted).toBe(false)
    provider.finish()
    await vi.waitFor(() => expect(state.running).toBeNull())
    const restored = await serverSnapshot(app.url, auth, sessionId)
    expect(restored.messages[0].message.content).toBe('x'.repeat(3 * 1024 * 1024))
    expect(restored.compactions).toMatchObject([{ status: 'success' }])
    expect(provider.summaryCalls).toBe(1)
  })
})

async function pickWorkspace(url: string, auth: string) {
  const picked = await http(url + '/api/workspaces/pick', { Cookie: auth }, 'POST')
  expect(picked.status).toBe(200)
  return JSON.parse(picked.text).workspaceId as string
}

async function createSession(url: string, auth: string, workspaceId: string) {
  const response = await http(url + '/api/sessions', { Cookie: auth, 'Content-Type': 'application/json' }, 'POST', JSON.stringify({ workspaceId }))
  expect(response.status).toBe(201)
  return JSON.parse(response.text) as SessionSummary
}

async function pickSession(url: string, auth: string) {
  return (await createSession(url, auth, await pickWorkspace(url, auth))).id
}

it('publishes the same request totals over WebSocket and a reopened SQLite session', async () => {
  const app = await setup({ modelOptions: { fetch: async url => {
    return fixtureReply(url, { content: 'Controlled reply.' }, 'stop', {
      usage: { prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 },
    })
  } } })
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey: 'controlled-key' }))).status).toBe(200)
  const id = await pickSession(app.url, auth)
  const socket = await connect(app.url, auth)
  const updates: unknown[] = []
  socket.on('message', data => {
    const frame = JSON.parse(String(data))
    if (frame.type === 'update' && frame.update.modelUsage) updates.push(frame.update.modelUsage)
  })
  const initial = nextConversationFrame(socket)
  socket.send(JSON.stringify({ type: 'subscribe', sessionId: id, subscriptionId: 'model-usage' }))
  expect((await initial).snapshot.modelUsage).toMatchObject({ requests: 0, cacheHitRate: null })
  for (const prompt of ['First', 'Second']) {
    const accepted = await http(app.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId: id, modelId: 'deepseek-flash', clientMessageId: randomUUID(), text: prompt,
    }))
    expect(accepted.status).toBe(202)
    await vi.waitFor(async () => expect((await serverSnapshot(app.url, auth, id)).running).toBeNull())
  }
  const expected = (await serverSnapshot(app.url, auth, id)).modelUsage
  expect(expected).toMatchObject({ turns: 2, steps: 2, requests: 2, inputTokens: 240, outputTokens: 16, cacheReadTokens: null })
  expect(updates).toContainEqual(expected)
  socket.terminate()
  await app.server.close()
  const reopened = new WebServer(app.config)
  cleanups.push(() => reopened.close())
  const started = await reopened.start()
  const nextAuth = await cookie(started.authUrl)
  const snapshot = await serverSnapshot(started.url, nextAuth, id, 'reopen-usage')
  expect(snapshot.modelUsage).toEqual(expected)
  expect(snapshot.messages.every(entry => entry.message.role !== 'system')).toBe(true)
})

it('后台任务跨轮管理，线程隔离，正常关闭时收尾且重启后编号失效', async () => {
  const app = await setup({ modelOptions: { fetch: async (url, init) => {
    const message = fixtureRequest(url, String(init?.body)).messages.at(-1)
    const call = message?.role === 'user' ? JSON.parse(String(message.content)) : undefined
    const delta = call ? { tool_calls: [{ index: 0, id: call.id, type: 'function', function: {
      name: call.name, arguments: JSON.stringify(call.args),
    } }] } : { content: '完成' }
    return fixtureReply(url, delta, call ? 'tool_calls' : 'stop', { id: 'background-test' })
  } } })
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const workspaceId = await pickWorkspace(app.url, auth)
  const a = (await createSession(app.url, auth, workspaceId)).id
  const b = (await createSession(app.url, auth, workspaceId)).id
  const runTool = async (sessionId: string, name: string, args: object) => {
    const id = randomUUID()
    const result = await http(app.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId, modelId: 'deepseek-flash', clientMessageId: id, text: JSON.stringify({ id, name, args }),
    }))
    expect(result.status).toBe(202)
    let toolResult: Extract<ConversationSnapshot['messages'][number]['message'], { role: 'toolResult' }> | undefined
    await vi.waitFor(async () => {
      const snapshot = await serverSnapshot(app.url, auth, sessionId)
      expect(snapshot.running).toBeNull()
      toolResult = snapshot.messages.map(({ message }) => message).find(message => message.role === 'toolResult' && message.toolCallId === id)
      expect(toolResult).toBeDefined()
    })
    return toolResult!
  }
  const jobsUrl = (sessionId: string) => app.url + '/api/sessions/' + sessionId + '/jobs'
  const list = async (sessionId: string) => {
    const result = await http(jobsUrl(sessionId), headers)
    expect(result.status).toBe(200)
    return JSON.parse(result.text).jobs
  }
  const launch = async (command: string) => {
    const result = await runTool(a, 'bash', { command, background: true, timeout: 30 })
    expect(result.isError).toBeFalsy()
    return JSON.parse(result.content[0]!.text).jobId as string
  }
  await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"test-key"}')
  expect(await list(a)).toEqual([])
  expect((await http(jobsUrl(a))).status).toBe(401)
  expect((await http(jobsUrl('%ff'), headers)).status).toBe(400)
  expect((await http(jobsUrl('unknown'), headers)).status).toBe(404)

  const command = 'echo "$$" > leader; printf "ready\\n"; sleep 30'
  const jobId = await launch(command)
  const pid = Number(await readFile(join(app.workspace, 'leader'), 'utf8'))
  expect(await list(a)).toEqual([{ jobId, command, status: 'running' }])
  expect(await list(b)).toEqual([])
  const manage = (sessionId: string, action: string) => runTool(sessionId, 'process', { action, jobId })
  for (const action of ['status', 'log', 'stop']) {
    expect(await manage(b, action)).toMatchObject({ isError: true, content: [{ type: 'text', text: 'Background job record unavailable' }] })
  }
  const stopPath = (sessionId: string) => jobsUrl(sessionId) + '/' + jobId + '/stop'
  expect((await http(stopPath(b), headers, 'POST')).status).toBe(404)
  expect((await http(stopPath(a), { ...headers, Origin: 'https://untrusted.example' }, 'POST')).status).toBe(403)
  expect(() => process.kill(pid, 0)).not.toThrow()
  expect(JSON.parse((await manage(a, 'status')).content[0]!.text)).toMatchObject({ jobId, status: 'running' })
  expect((await manage(a, 'log')).content[0]!.text).toContain('ready')
  const stopped = JSON.parse((await manage(a, 'stop')).content[0]!.text)
  expect(stopped).toMatchObject({ jobId, status: 'stopped' })
  const repeated = await http(stopPath(a), headers, 'POST')
  expect(repeated.status).toBe(200)
  expect(JSON.parse(repeated.text)).toEqual({ sessionId: a, job: stopped })
  expect(await list(a)).toEqual([])
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))

  const shutdownJob = await launch('sleep 30 & echo "$!" > child; echo "$$" > parent; echo ready > ready; wait')
  await vi.waitFor(async () => expect(await readFile(join(app.workspace, 'ready'), 'utf8')).toBe('ready\n'))
  const pids = await Promise.all(['parent', 'child'].map(async name => Number(await readFile(join(app.workspace, name), 'utf8'))))
  await app.server.close()
  await vi.waitFor(() => {
    for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  })
  const restarted = new WebServer(app.config)
  cleanups.push(() => restarted.close())
  const next = await restarted.start()
  const nextHeaders = { Cookie: await cookie(next.authUrl) }
  const path = next.url + '/api/sessions/' + a + '/jobs'
  expect(JSON.parse((await http(path, nextHeaders)).text)).toEqual({ sessionId: a, jobs: [] })
  expect(await http(path + '/' + shutdownJob + '/stop', nextHeaders, 'POST')).toMatchObject({
    status: 404, text: '{"error":"后台任务记录不可用"}',
  })
})

it('取消不写入登记，旧登记兼容，符号链接复用目录，目录不可用时保留历史，重启恢复会话', async () => {
  let selected: string | null = null
  const requests: any[] = []
  const app = await setup({ directoryPicker: async () => selected, modelOptions: { fetch: async (url, init) => {
    const body = fixtureRequest(url, String(init?.body))
    requests.push(body)
    const first = requests.length === 1
    const delta = first ? { tool_calls: [{ index: 0, id: 'write-1', type: 'function', function: { name: 'write', arguments: '{"path":"written.txt","content":"working-directory"}' } }] } : { content: '完成' }
    return fixtureReply(url, delta, first ? 'tool_calls' : 'stop', { id: 'controlled' })
  } } })
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const send = (sessionId?: string) => http(app.url + '/api/messages', headers, 'POST', JSON.stringify({ text: '写入', modelId: 'deepseek-flash', clientMessageId: randomUUID(), sessionId }))
  expect((await send()).status).toBe(400)
  expect((await send('unknown')).status).toBe(404)
  expect((await http(app.url + '/api/workspaces/pick', {}, 'POST')).status).toBe(401)
  const cancelled = await http(app.url + '/api/workspaces/pick', headers, 'POST')
  expect(JSON.parse(cancelled.text)).toEqual({ cancelled: true })
  await expect(readFile(app.config.workspacePath)).rejects.toMatchObject({ code: 'ENOENT' })

  const first = { id: 'old-workspace', path: app.workspace }
  await writeFile(app.config.workspacePath, JSON.stringify({ workspaces: [first], boundWorkspaceId: first.id }), { mode: 0o600 })
  selected = join(app.workspace, '..', 'alias')
  await symlink(app.workspace, selected)
  const duplicate = JSON.parse((await http(app.url + '/api/workspaces/pick', { Cookie: auth }, 'POST')).text)
  expect(duplicate).toMatchObject({ cancelled: false, workspaceId: first.id, created: false })
  const secondPath = join(app.workspace, '..', 'second')
  await mkdir(secondPath)
  selected = await realpath(secondPath)
  const added = JSON.parse((await http(app.url + '/api/workspaces/pick', { Cookie: auth }, 'POST')).text)
  expect(added).toMatchObject({ cancelled: false, workspaceId: expect.any(String), created: true })
  const second = { id: added.workspaceId, path: selected }
  const view = { workspaces: [{ ...first, name: 'workspace', available: true }, { ...second, name: 'second', available: true }] }
  expect(added.view).toEqual(view)
  expect(JSON.parse(await readFile(app.config.workspacePath, 'utf8'))).toEqual({ workspaces: [first, second] })
  expect(JSON.parse((await http(app.url + '/api/workspaces', headers)).text)).toEqual(view)

  const { stat: realStat } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
  const fixtureRoot = join(app.workspace, '..') + '/'
  vi.mocked(stat).mockImplementation((path, ...args) => {
    if (typeof path === 'string' && !path.startsWith(fixtureRoot) && /\/(?:AGENTS|CLAUDE)(?:\.override)?\.md$/i.test(path)) {
      return Promise.reject(Object.assign(new Error('fixture has no ancestor instructions'), { code: 'ENOENT' }))
    }
    return realStat(path, ...args)
  })
  const { id: sessionId } = await createSession(app.url, auth, first.id)
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"test-key"}')).status).toBe(200)
  expect((await send(sessionId)).status).toBe(202)
  await vi.waitFor(() => expect(requests).toHaveLength(2))
  expect(stat).toHaveBeenCalledWith('/AGENTS.override.md')
  const systemPrompt = requests[0].messages[0].content
  expect(systemPrompt).toContain('<name>agents-md</name>')
  expect(systemPrompt).toContain('You are a coding assistant in SI. Help users inspect files, run commands, edit code, and research the web.')
  expect(systemPrompt).toContain(fileURLToPath(new URL('../../../docs/skills.md', import.meta.url)))
  expect(systemPrompt).toContain(app.workspace)
  expect(systemPrompt).not.toMatch(/\p{Script=Han}/u)
  for (const request of requests) {
    expect(request.messages[0].content).toContain('## Record Long-Term Memory')
    expect(request.messages[0].content).toBe(systemPrompt)
    expect(request.tools).toHaveLength(17)
    expect(JSON.stringify(request.tools)).not.toMatch(/\p{Script=Han}/u)
    expect(request.messages).toContainEqual(expect.objectContaining({ role: 'user', content: '写入' }))
    expect(request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'ask_user_question' }) }))
    expect(request.tools).toContainEqual(expect.objectContaining({ function: expect.objectContaining({ name: 'todo_write' }) }))
    expect(request.tools.at(-1)).toMatchObject({ function: { name: 'memory' } })
  }
  expect(requests[1].messages.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'write-1' })
  expect(await readFile(join(app.workspace, 'written.txt'), 'utf8')).toBe('working-directory')
  let history!: ConversationSnapshot
  await vi.waitFor(async () => {
    history = await serverSnapshot(app.url, auth, sessionId)
    expect(history.running).toBeNull()
    expect(history.messages).toHaveLength(4)
  })
  await rm(app.workspace, { recursive: true })
  expect((await send(sessionId)).status).toBe(409)
  expect(requests).toHaveLength(2)
  expect(await serverSnapshot(app.url, auth, sessionId)).toEqual(history)
  expect(JSON.parse((await http(app.url + '/api/workspaces', headers)).text).workspaces[0]).toMatchObject({ id: first.id, available: false })

  await app.server.close()
  const restarted = new WebServer(app.config)
  cleanups.push(() => restarted.close())
  const next = await restarted.start()
  const newCookie = await cookie(next.authUrl)
  expect(JSON.parse((await http(next.url + '/api/workspaces', { Cookie: newCookie })).text)).toEqual({
    workspaces: view.workspaces.map(workspace => workspace.id === first.id ? { ...workspace, available: false } : workspace),
  })
  expect(JSON.parse((await http(next.url + '/api/sessions', { Cookie: newCookie })).text)).toEqual({ sessions: [expect.objectContaining({ id: sessionId, workspaceId: first.id })] })
  const socket = await connect(next.url, newCookie)
  const snapshot = nextConversationFrame(socket)
  socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: 'restarted' }))
  expect(await snapshot).toMatchObject({ type: 'snapshot', sessionId, subscriptionId: 'restarted',
    snapshot: { messages: history.messages, running: null, runs: [expect.objectContaining({ status: 'completed' })] } })
  const unavailable = await http(next.url + '/api/messages', { Cookie: newCookie, 'Content-Type': 'application/json' },
    'POST', JSON.stringify({ sessionId, text: '继续', modelId: 'deepseek-flash', clientMessageId: randomUUID() }))
  expect(unavailable.status).toBe(409)
  expect(requests).toHaveLength(2)
})

it('persists the memory switch independently of other local settings', async () => {
  const app = await setup()
  const endpoint = app.url + '/api/settings/memory'
  const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
  expect((await http(endpoint)).status).toBe(401)
  const initial = await http(endpoint, headers)
  expect(initial.status).toBe(200)
  expect(JSON.parse(initial.text)).toEqual({ memoryEnabled: true })
  expect((await http(endpoint, headers, 'PUT', '{"memoryEnabled":"false"}')).status).toBe(400)

  const [memory, language] = await Promise.all([
    http(endpoint, headers, 'PUT', '{"memoryEnabled":false}'),
    http(app.url + '/api/settings/language', headers, 'PUT', '{"language":"zh-CN"}'),
  ])
  expect(memory.status).toBe(200)
  expect(JSON.parse(memory.text)).toEqual({ memoryEnabled: false })
  expect(language.status).toBe(200)
  expect(JSON.parse(await readFile(app.config.webSettingsPath, 'utf8'))).toEqual({
    memoryEnabled: false, locale: { preference: 'zh-CN' },
  })
  await app.server.close()
  const next = new WebServer(app.config)
  const restarted = await next.start()
  cleanups.push(() => next.close())
  const persisted = await http(restarted.url + '/api/settings/memory', { Cookie: await cookie(restarted.authUrl) })
  expect(JSON.parse(persisted.text)).toEqual({ memoryEnabled: false })
})

it('edits personal memory while automation is off and rejects stale or oversized drafts', async () => {
  const app = await setup()
  const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
  const endpoint = app.url + '/api/memory/user'
  expect((await http(app.url + '/api/settings/memory', headers, 'PUT', '{"memoryEnabled":false}')).status).toBe(200)
  const initial = await http(endpoint, headers)
  expect(initial.status).toBe(200)
  const { revision } = JSON.parse(initial.text)
  expect(JSON.parse(initial.text)).toEqual({ markdown: '', revision })
  const markdown = '## 沟通\n先说用户会看到什么。\n'
  const save = (draft: string, expectedRevision: number) => http(endpoint, headers, 'PUT', JSON.stringify({
    markdown: draft, expectedRevision,
  }))
  const saved = await save(markdown, revision)
  expect(saved.status).toBe(200)
  const view = JSON.parse(saved.text)
  expect(view).toEqual({ markdown, revision: expect.any(Number) })
  expect(view.revision).toBeGreaterThan(revision)

  const stale = await save('另一份草稿', revision)
  expect(stale.status).toBe(409)
  expect(JSON.parse(stale.text)).toMatchObject({ code: 'version_conflict' })
  const tooLong = await save('早'.repeat(1376), view.revision)
  expect(tooLong.status).toBe(422)
  expect(JSON.parse(tooLong.text)).toMatchObject({ code: 'capacity_exceeded' })
  expect(JSON.parse((await http(endpoint, headers)).text)).toEqual(view)
})

it('lists populated project memory and deletes only the current note revision', async () => {
  const app = await setup()
  const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
  const endpoint = app.url + '/api/memory/projects'
  expect((await http(endpoint)).status).toBe(401)
  expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ projects: [] })
  const store = new MemoryStore(join(app.config.globalContextDirectory, 'memory'))
  const project = await store.resolveProject(app.workspace)
  await store.apply('project', project, [{
    operation: 'write', type: 'feedback', title: '测试数据库', summary: '运行前检查迁移', content: '测试需要连接真实数据库。',
  }], { sessionId: 'source-session' })
  const listed = await http(endpoint, headers)
  expect(listed.status).toBe(200)
  const { projects } = JSON.parse(listed.text)
  expect(projects).toHaveLength(1)
  const [view] = projects
  expect(view).toMatchObject({ ...project, count: 1, directoryPath: expect.stringContaining('MEMORY.md'),
    markdown: expect.stringContaining('运行前检查迁移'), entries: [{ title: '测试数据库', summary: '运行前检查迁移', path: expect.any(String) }] })
  expect(listed.text).not.toContain('测试需要连接真实数据库。')
  expect(listed.text).not.toContain('source-session')
  const [entry] = view.entries
  const remove = (id: string, expectedRevision: number) => {
    const body = JSON.stringify({ expectedRevision })
    return http(`${endpoint}/${project.projectId}/entries/${encodeURIComponent(id)}`,
      { ...headers, 'Content-Length': String(Buffer.byteLength(body)) }, 'DELETE', body)
  }
  const traversal = await remove('../USER.md', entry.revision)
  expect(traversal.status).toBe(400)
  const absent = await remove(randomUUID(), entry.revision)
  expect(absent.status).toBe(200)
  expect(JSON.parse(absent.text)).toEqual({ project: view })
  const stale = await remove(entry.entryId, entry.revision + 1)
  expect(stale.status).toBe(409)
  expect(JSON.parse(stale.text)).toMatchObject({ code: 'version_conflict' })
  const deleted = await remove(entry.entryId, entry.revision)
  expect(deleted.status).toBe(200)
  expect(JSON.parse(deleted.text)).toEqual({ project: null })
  expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ projects: [] })
  await expect(stat(entry.path)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('language settings validate, share the settings file safely and survive a restart', async () => {
  const app = await setup({ webProviders: [
    { id: 'tavily', name: 'Tavily', search: async () => [], fetch: async () => '' },
    { id: 'alternate', name: 'Alternate', search: async () => [] },
  ] })
  const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
  const endpoint = app.url + '/api/settings/language'
  const filename = app.config.webSettingsPath
  expect((await http(endpoint)).status).toBe(401)
  expect((await http(endpoint, { ...headers, Origin: 'https://untrusted.invalid' }, 'PUT', '{"language":"zh-CN"}')).status).toBe(403)
  expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ language: 'en' })
  await expect(stat(filename)).rejects.toMatchObject({ code: 'ENOENT' })
  const web = { searchProvider: 'tavily', fetchProvider: 'tavily' }
  const original = JSON.stringify({ web, locale: { preference: 'ja', other: true }, custom: 42 })
  await writeFile(filename, original, { mode: 0o600 })
  expect(JSON.parse((await http(endpoint, headers)).text)).toEqual({ language: 'en' })
  for (const body of ['{"language":"ja"}', '{"language":"en","extra":true}', 'null']) {
    expect((await http(endpoint, headers, 'PUT', body)).status).toBe(400)
  }
  expect(await readFile(filename, 'utf8')).toBe(original)

  const [language, tools] = await Promise.all([
    http(endpoint, headers, 'PUT', '{"language":"zh-CN"}'),
    http(app.url + '/api/web/settings', headers, 'PUT', JSON.stringify({ ...web, searchProvider: 'alternate' })),
  ])
  expect(language.status).toBe(200)
  expect(JSON.parse(language.text)).toEqual({ language: 'zh-CN' })
  expect(tools.status).toBe(200)
  expect(JSON.parse(await readFile(filename, 'utf8'))).toEqual({
    web: { ...web, searchProvider: 'alternate' }, locale: { preference: 'zh-CN', other: true }, custom: 42,
  })
  await app.server.close()
  const next = new WebServer(app.config)
  const restarted = await next.start()
  cleanups.push(() => next.close())
  expect(JSON.parse((await http(restarted.url + '/api/settings/language', { Cookie: await cookie(restarted.authUrl) })).text)).toEqual({ language: 'zh-CN' })
})

it('language settings preserve a damaged settings file', async () => {
  const app = await setup()
  const headers = { Cookie: await cookie(app.authUrl), 'Content-Type': 'application/json' }
  const endpoint = app.url + '/api/settings/language'
  await writeFile(app.config.webSettingsPath, '{"locale":', { mode: 0o600 })
  expect((await http(endpoint, headers)).status).toBe(500)
  expect((await http(endpoint, headers, 'PUT', '{"language":"zh-CN"}')).status).toBe(500)
  expect(await readFile(app.config.webSettingsPath, 'utf8')).toBe('{"locale":')
})

it('P1: saves capability choices independently of the shared Tavily credential and notifies without secrets', async () => {
  const app = await setup()
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const socket = await connect(app.url, auth)
  const frames: string[] = []
  socket.on('message', data => { frames.push(String(data)) })
  const settings = app.url + '/api/web/settings'
  const provider = app.url + '/api/web/providers/tavily'
  expect((await http(settings)).status).toBe(401)
  const defaults = { searchProvider: 'tavily', fetchProvider: 'tavily' }
  expect(JSON.parse((await http(settings, headers)).text)).toMatchObject({ ...defaults, providers: [{ id: 'tavily', capabilities: ['search', 'fetch'], status: { state: 'missing' } }] })
  expect((await http(settings, headers, 'PUT', '{"searchProvider":"unknown","fetchProvider":"tavily"}')).status).toBe(400)
  expect((await http(settings, headers, 'PUT', JSON.stringify(defaults))).status).toBe(200)
  expect(JSON.parse(await readFile(app.config.webSettingsPath, 'utf8'))).toEqual({ web: defaults })
  await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"model-test-key"}')
  for (const key of ['first-web-test-key', 'next-web-test-key']) {
    const saved = await http(provider, headers, 'PUT', JSON.stringify({ apiKey: key }))
    expect(saved.status).toBe(200)
    expect(saved.text).not.toContain(key)
    expect(JSON.parse(saved.text)).toMatchObject({ ...defaults, providers: [{ id: 'tavily', status: { state: 'configured' } }] })
  }
  expect(JSON.parse(await readFile(app.config.modelAuthPath, 'utf8'))).toMatchObject({ deepseek: { key: 'model-test-key' }, tavily: { key: 'next-web-test-key' } })
  expect(JSON.parse((await http(provider, headers, 'DELETE')).text)).toMatchObject({ ...defaults, providers: [{ id: 'tavily', status: { state: 'missing' } }] })
  expect(JSON.parse(await readFile(app.config.modelAuthPath, 'utf8'))).toEqual({ deepseek: { key: 'model-test-key', type: 'api_key' } })
  await vi.waitFor(() => expect(frames.some(frame => JSON.parse(frame).type === 'web_settings_changed')).toBe(true))
  expect(frames.join('')).not.toContain('test-key')
})

describe('首次发送', () => {
  it('接受原文后才列出会话，并发和完成后的重试只运行一次', async () => {
    const validating = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const stream = vi.fn<NonNullable<ConstructorParameters<typeof AgentSession>[0]['stream']>>((model) => ({
      result: async () => { throw new Error('unexpected result call') },
      async *[Symbol.asyncIterator]() {
        yield { type: 'done' as const, reason: 'stop' as const, message: {
          role: 'assistant' as const, api: model.api, provider: model.provider, model: model.id,
          content: [{ type: 'text' as const, text: '回复' }], stopReason: 'stop' as const, timestamp: 1,
        } }
      },
    }))
    const app = await setup({ createSession: resolveDirectory => new AgentSession({ stream, resolveDirectory: async () => {
      validating.resolve()
      await release.promise
      return resolveDirectory()
    } }) })
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const input = { workspaceId: await pickWorkspace(app.url, auth), clientMessageId: randomUUID(), modelId: 'deepseek-flash', text: '你好' }
    const start = (value = input) => http(app.url + '/api/sessions/start', headers, 'POST', JSON.stringify(value))
    const list = async () => JSON.parse((await http(app.url + '/api/sessions', headers)).text).sessions
    const socket = await connect(app.url, auth)
    const frames: any[] = []
    socket.on('message', data => frames.push(JSON.parse(String(data))))
    const first = start()
    // Race the validation gate against an early response so a missing route fails immediately.
    try {
      expect(await Promise.race([validating.promise.then(() => 'validating'), first.then(response => response.status)])).toBe('validating')
      const duplicate = start()
      expect(await list()).toEqual([])
      const notYet = nextConversationFrame(socket)
      socket.send(JSON.stringify({ type: 'subscribe', sessionId: input.clientMessageId, subscriptionId: 'pending' }))
      expect(await notYet).toMatchObject({ type: 'subscription_error' })
      expect(frames).not.toContainEqual({ type: 'sessions_changed' })
      expect((await start({ ...input, text: '不同的原文' })).status).toBe(409)
      release.resolve()

      const [a, b] = await Promise.all([first, duplicate])
      expect(a.status).toBe(202)
      expect(b.status).toBe(202)
      const accepted = JSON.parse(a.text)
      expect(accepted).toEqual({
        session: { id: input.clientMessageId, workspaceId: input.workspaceId, name: '新会话', createdAt: expect.any(String) },
        accepted: { sessionId: input.clientMessageId, clientMessageId: input.clientMessageId, kind: 'message', userMessageId: expect.any(String), acceptedSeq: 1 },
      })
      expect(JSON.parse(b.text)).toEqual(accepted)
      await vi.waitFor(async () => {
        const snapshot = await serverSnapshot(app.url, auth, input.clientMessageId)
        expect(snapshot.messages).toMatchObject([
          { id: accepted.accepted.userMessageId, clientMessageId: input.clientMessageId, message: { role: 'user', content: '你好' } },
          { message: { role: 'assistant', content: [{ type: 'text', text: '回复' }] } },
        ])
      })
      const after = await start()
      expect(after.status).toBe(202)
      expect(JSON.parse(after.text)).toEqual(accepted)
      expect((await start({ ...input, modelId: 'deepseek-pro' })).status).toBe(409)
      expect((await start({ ...input, text: '/compact' })).status).toBe(409)
      expect(await list()).toEqual([accepted.session])
      expect(frames.filter(frame => frame.type === 'sessions_changed')).toHaveLength(1)
      expect(stream).toHaveBeenCalledTimes(1)
    } finally { release.resolve() }
  })

  it('关闭服务时停止尚未接受首条消息的会话', async () => {
    const validating = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const stream = vi.fn<NonNullable<ConstructorParameters<typeof AgentSession>[0]['stream']>>(() => { throw new Error('unexpected stream call') })
    const app = await setup({ createSession: resolveDirectory => new AgentSession({ stream, resolveDirectory: async () => {
      validating.resolve()
      await release.promise
      return resolveDirectory()
    } }) })
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const input = { workspaceId: await pickWorkspace(app.url, auth), clientMessageId: randomUUID(), modelId: 'deepseek-flash', text: '关闭前' }
    const first = http(app.url + '/api/sessions/start', headers, 'POST', JSON.stringify(input)).then(response => response.status, () => 'disconnected')
    try {
      expect(await Promise.race([validating.promise.then(() => 'validating'), first])).toBe('validating')
      let closed = false
      const closing = app.server.close().then(() => { closed = true })
      await Promise.resolve()
      expect(closed).toBe(false)
      release.resolve()
      await closing
      expect([503, 'disconnected']).toContain(await first)
      const reopened = await app.server.start()
      const reopenedCookie = await cookie(reopened.authUrl)
      expect(JSON.parse((await http(reopened.url + '/api/sessions', { Cookie: reopenedCookie })).text)).toEqual({ sessions: [] })
      expect(stream).not.toHaveBeenCalled()
    } finally { release.resolve() }
  })

  it('拒绝无效首条消息和不可用目录，不留下空会话', async () => {
    const app = await setup()
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const input = { workspaceId: await pickWorkspace(app.url, auth), clientMessageId: randomUUID(), modelId: 'deepseek-flash', text: '你好' }
    const start = (value: object) => http(app.url + '/api/sessions/start', headers, 'POST', JSON.stringify({ ...input, ...value }))
    for (const invalid of [{ text: ' /compact ' }, { text: '  ' }, { clientMessageId: 'invalid' }, { modelId: 'invalid' }, { extra: true }]) {
      expect((await start(invalid)).status).toBe(400)
    }
    expect((await start({ workspaceId: 'unknown' })).status).toBe(409)
    await rm(app.workspace, { recursive: true })
    expect((await start({})).status).toBe(409)
    expect(JSON.parse((await http(app.url + '/api/sessions', headers)).text)).toEqual({ sessions: [] })
  })
})

describe('会话路由', () => {
  it('列出同一工作区的两个独立会话，未知订阅后用原连接打开已知会话', async () => {
    const app = await setup()
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const path = app.url + '/api/sessions'
    expect((await http(path)).status).toBe(401)
    expect((await http(path, { 'Content-Type': 'application/json' }, 'POST', '{}')).status).toBe(401)
    expect(JSON.parse((await http(path, headers)).text)).toEqual({ sessions: [] })
    for (const body of ['{}', '{"workspaceId":" "}', '{"workspaceId":"unknown","path":"/tmp"}']) {
      expect((await http(path, headers, 'POST', body)).status).toBe(400)
    }
    const picked = await http(app.url + '/api/workspaces/pick', { Cookie: auth }, 'POST')
    const { workspaceId } = JSON.parse(picked.text)
    expect((await http(path, headers, 'POST', '{"workspaceId":"absent"}')).status).toBe(409)
    const socket = await connect(app.url, auth)
    const notification = once(socket, 'message')
    const first = await http(path, headers, 'POST', JSON.stringify({ workspaceId }))
    expect(first.status).toBe(201)
    expect(JSON.parse(String((await notification)[0]))).toEqual({ type: 'sessions_changed' })
    const second = await http(path, headers, 'POST', JSON.stringify({ workspaceId }))
    expect(second.status).toBe(201)
    const a = JSON.parse(first.text), b = JSON.parse(second.text)
    expect(a).toMatchObject({ id: expect.any(String), workspaceId, name: '新会话', createdAt: expect.any(String) })
    expect(b).toMatchObject({ id: expect.any(String), workspaceId, name: '新会话', createdAt: expect.any(String) })
    expect(a.id).not.toBe(b.id)
    expect(JSON.parse((await http(path, headers)).text)).toEqual({ sessions: [a, b] })
    const subscribe = (sessionId: string, subscriptionId: string) => {
      const frame = nextConversationFrame(socket)
      socket.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId }))
      return frame
    }
    expect(await subscribe(a.id, 'open-a')).toEqual({ type: 'snapshot', sessionId: a.id, subscriptionId: 'open-a', snapshot: emptyWithSubagents })
    expect(await subscribe('missing', 'unknown')).toMatchObject({ type: 'subscription_error', sessionId: 'missing', subscriptionId: 'unknown', error: expect.any(String) })
    expect(await subscribe(b.id, 'open-b')).toEqual({ type: 'snapshot', sessionId: b.id, subscriptionId: 'open-b', snapshot: emptyWithSubagents })
  })
})

it('并行会话的相对路径和中止各自归属，另一会话继续完成', async () => {
  let selected = ''
  const requests = new Map<string, ReturnType<typeof fixtureRequest>['messages'][]>()
  const pending = new Map<string, ReturnType<typeof fixtureStream>>()
  const aborted = new Set<string>()
  const controlledFetch: typeof fetch = async (url, init) => {
    const { messages } = fixtureRequest(url, String(init?.body))
    const name = String(messages.find(message => message.role === 'user')?.content)
    const turns = requests.get(name) ?? []
    turns.push(messages)
    requests.set(name, turns)
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      const upstream = fixtureStream(url, frame => controller.enqueue(new TextEncoder().encode(frame)), { id: 'controlled-session', model: 'deepseek-flash' })
      const abort = () => {
        aborted.add(name)
        controller.error(new DOMException('cancelled', 'AbortError'))
      }
      init?.signal?.addEventListener('abort', abort, { once: true })
      pending.set(name, { delta: upstream.delta, finish(reason) {
        init?.signal?.removeEventListener('abort', abort)
        upstream.finish(reason)
        controller.close()
      } })
    } }), { headers: { 'Content-Type': 'text/event-stream' } })
  }
  const finish = (name: string, delta: object, reason: 'stop' | 'tool_calls' | 'length') => {
    const upstream = pending.get(name)!
    upstream.delta(delta)
    upstream.finish(reason)
  }
  const app = await setup({ directoryPicker: async () => selected, modelOptions: { fetch: controlledFetch } })
  const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const post = (path: string, value: unknown) => http(app.url + path, headers, 'POST', JSON.stringify(value))
  const submit = (sessionId: string, text: string) => post('/api/messages', {
    sessionId, text, modelId: 'deepseek-flash', clientMessageId: 'shared-client-id',
  })
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"session-fixture-key"}')).status).toBe(200)
  const aPath = app.workspace, bPath = join(app.workspace, '..', 'workspace-b')
  await mkdir(bPath)
  await Promise.all([writeFile(join(aPath, 'note.txt'), '青禾独有'), writeFile(join(bPath, 'note.txt'), '白榆独有')])
  selected = aPath
  const a = await pickSession(app.url, auth)
  const aResponse = await submit(a, '项目青禾')
  expect(aResponse.status).toBe(202)
  const { userMessageId: aRun } = JSON.parse(aResponse.text)
  expect(JSON.parse(aResponse.text)).toMatchObject({ sessionId: a, clientMessageId: 'shared-client-id' })
  await vi.waitFor(() => expect(pending.has('项目青禾')).toBe(true))
  const observer = await connect(app.url, auth)
  const observe = (sessionId: string) => {
    const frame = nextConversationFrame(observer)
    observer.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId: sessionId }))
    return frame
  }
  expect(await observe(a)).toMatchObject({ type: 'snapshot', sessionId: a, snapshot: { running: { runId: aRun } } })

  selected = await realpath(bPath)
  const b = await pickSession(app.url, auth)
  expect(await observe(b)).toMatchObject({ type: 'snapshot', sessionId: b, snapshot: empty })
  const bResponse = await submit(b, '项目白榆')
  expect(bResponse.status).toBe(202)
  const { userMessageId: bRun } = JSON.parse(bResponse.text)
  expect(JSON.parse(bResponse.text)).toMatchObject({ sessionId: b, clientMessageId: 'shared-client-id' })
  await vi.waitFor(() => expect(pending.has('项目白榆')).toBe(true))
  const [aPending, bPending] = await Promise.all([serverSnapshot(app.url, auth, a), serverSnapshot(app.url, auth, b)])
  expect(aPending.running).toMatchObject({ runId: aRun })
  expect(bPending.running).toMatchObject({ runId: bRun })
  expect((await submit(a, '同一会话第二条')).status).toBe(409)
  expect((await submit('不存在', '不能投递')).status).toBe(404)
  expect((await post('/api/abort', { sessionId: '不存在', runId: aRun })).status).toBe(404)
  const mismatch = await post('/api/abort', { sessionId: b, runId: aRun })
  expect(JSON.parse(mismatch.text)).toEqual({ sessionId: b, runId: aRun, handled: false })
  expect(aborted.size).toBe(0)

  for (const name of ['项目白榆', '项目青禾']) {
    finish(name, { tool_calls: [{ index: 0, id: 'read-note', type: 'function', function: { name: 'read', arguments: '{"path":"note.txt"}' } }] }, 'tool_calls')
    await vi.waitFor(() => expect(requests.get(name)).toHaveLength(2))
  }
  await vi.waitFor(() => expect([...requests.values()].map(turns => turns.length)).toEqual([2, 2]))
  for (const [name, directory, ownResult, otherResult] of [
    ['项目青禾', aPath, '青禾独有', '白榆独有'],
    ['项目白榆', selected, '白榆独有', '青禾独有'],
  ] as const) {
    const [, followup] = requests.get(name)!
    expect(followup![0]!.content).toContain(directory)
    expect(followup!.at(-1)).toMatchObject({ role: 'tool', tool_call_id: 'read-note', content: expect.stringContaining(ownResult) })
    expect(JSON.stringify(followup)).not.toContain(otherResult)
  }
  pending.get('项目青禾')!.delta({ content: '青禾进行中' })
  await vi.waitFor(async () => expect((await serverSnapshot(app.url, auth, a)).messages.at(-1)?.message).toMatchObject({
    role: 'assistant', content: [{ type: 'text', text: '青禾进行中' }],
  }))
  const stopped = await post('/api/abort', { sessionId: a, runId: aRun })
  expect(JSON.parse(stopped.text)).toEqual({ sessionId: a, runId: aRun, handled: true })
  expect([...aborted]).toEqual(['项目青禾'])
  const aStopped = await serverSnapshot(app.url, auth, a)
  expect(aStopped.running).toBeNull()
  expect(aStopped.messages.at(-1)?.message).toMatchObject({
    role: 'assistant', stopReason: 'aborted', content: [{ type: 'text', text: '青禾进行中' }],
  })
  expect((await serverSnapshot(app.url, auth, b)).running).toMatchObject({ runId: bRun })
  finish('项目白榆', { content: '白榆完成' }, 'stop')
  await vi.waitFor(async () => {
    const bDone = await serverSnapshot(app.url, auth, b)
    expect(bDone.running).toBeNull()
    expect(bDone.messages.at(-1)?.message).toMatchObject({
      role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: '白榆完成' }],
    })
  })
})

it('服务关闭同时停止两个会话并等待各自收尾', async () => {
  const tasks = Array.from({ length: 2 }, () => ({
    entered: Promise.withResolvers<void>(),
    cancelled: Promise.withResolvers<void>(),
    finish: Promise.withResolvers<void>(),
  }))
  let created = 0
  const app = await setup({
    createSession(resolveDirectory) {
      const task = tasks[created++]!
      return new AgentSession({ resolveDirectory, stream: (model, _context, options) => ({
        result: () => new Promise(() => {}),
        async *[Symbol.asyncIterator]() {
          const partial = { role: 'assistant' as const, api: model.api, provider: model.provider, model: model.id, content: [], stopReason: 'pending' as const, timestamp: 1 }
          yield { type: 'start' as const, partial }
          const signal = options!.signal!
          task.entered.resolve()
          if (!signal.aborted) await once(signal, 'abort')
          task.cancelled.resolve()
          await task.finish.promise
          yield { type: 'error' as const, reason: 'aborted' as const, error: { ...partial, stopReason: 'aborted' as const } }
        },
      }) })
    },
  })
  const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const workspaceId = await pickWorkspace(app.url, auth)
  const sessions = await Promise.all([createSession(app.url, auth, workspaceId), createSession(app.url, auth, workspaceId)])
  expect(sessions.map(session => session.name)).toEqual(['新会话', '新会话'])
  try {
    const replies = await Promise.all(sessions.map(({ id: sessionId }) => http(app.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId, clientMessageId: 'closing', modelId: 'deepseek-flash', text: '等待关闭',
    }))))
    expect(replies.map(reply => reply.status)).toEqual([202, 202])
    await Promise.all(tasks.map(task => task.entered.promise))
    let closed = false
    const closing = app.server.close().then(() => { closed = true })
    await Promise.all(tasks.map(task => task.cancelled.promise))
    expect(closed).toBe(false)
    const rejected = await http(app.url + '/api/sessions', headers, 'POST', JSON.stringify({ workspaceId }))
    expect(rejected.status).toBe(503)
    tasks[0]!.finish.resolve()
    await new Promise(resolve => setImmediate(resolve))
    expect(closed).toBe(false)
    tasks[1]!.finish.resolve()
    await closing
    expect(closed).toBe(true)
  } finally { for (const task of tasks) task.finish.resolve() }
})

it('首发按绑定工作区选说明，真实 edit 后续轮刷新，同目录的会话历史各自独立', async () => {
  const requests: ReturnType<typeof fixtureRequest>['messages'][] = []
  let selected = ''
  const app = await setup({ directoryPicker: async () => selected, modelOptions: { fetch: async (url, init) => {
    const { messages } = fixtureRequest(url, String(init?.body))
    requests.push(messages)
    const edit = messages.at(-1)?.content === '首发 B'
    const delta = edit ? { tool_calls: [
      { index: 0, id: 'read-context', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: 'AGENTS.md' }) } },
      { index: 1, id: 'edit-context', type: 'function', function: {
        name: 'edit', arguments: JSON.stringify({ path: 'AGENTS.md', edits: [{ oldText: '项目说明 B 旧版', newText: '项目说明 B 新版' }] }),
      } },
    ] } : { content: '任务已完成' }
    return fixtureReply(url, delta, edit ? 'tool_calls' : 'stop', { id: 'project-context' })
  } } })
  const aPath = app.workspace, bPath = join(aPath, '..', 'workspace-b')
  await mkdir(bPath)
  await mkdir(app.config.globalContextDirectory)
  await Promise.all([
    writeFile(join(aPath, 'AGENTS.md'), '项目说明 A'),
    writeFile(join(bPath, 'AGENTS.md'), '项目说明 B 旧版'),
    writeFile(join(app.config.globalContextDirectory, 'AGENTS.md'), '测试全局说明'),
  ])
  const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const post = (route: string, payload: object) => http(app.url + route, headers, 'POST', JSON.stringify(payload))
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"test-key"}')).status).toBe(200)
  selected = aPath
  const a = await pickSession(app.url, auth)
  selected = bPath
  const workspaceId = await pickWorkspace(app.url, auth)
  const input = { modelId: 'deepseek-flash' }
  const first = await post('/api/sessions/start', { ...input, workspaceId, clientMessageId: randomUUID(), text: '首发 B' })
  expect(first.status).toBe(202)
  const { session: b } = JSON.parse(first.text) as { session: SessionSummary }
  expect(b.workspaceId).toBe(workspaceId)
  const idle = async (id: string, count: number) => {
    let result!: ConversationSnapshot
    await vi.waitFor(async () => {
      expect(requests).toHaveLength(count)
      result = await serverSnapshot(app.url, auth, id)
      expect(result.running).toBeNull()
    })
    return result
  }
  const afterEdit = await idle(b.id, 2)
  expect(afterEdit.messages).toContainEqual(expect.objectContaining({
    message: expect.objectContaining({ role: 'toolResult', toolCallId: 'edit-context', isError: false }),
  }))
  expect(await readFile(join(bPath, 'AGENTS.md'), 'utf8')).toBe('项目说明 B 新版')
  expect(requests[0][0].content).toContain('项目说明 B 旧版')
  expect(requests[0][0].content).not.toContain('项目说明 A')
  expect(requests[1][0]).toEqual(requests[0][0])
  expect(requests[1].slice(-2)).toMatchObject([
    { role: 'tool', tool_call_id: 'edit-context' },
    { role: 'system', content: expect.stringContaining('项目说明 B 新版') },
  ])
  expect(requests[0][0].content.indexOf('测试全局说明')).toBeLessThan(requests[0][0].content.indexOf('项目说明 B 旧版'))
  expect(requests[0][0].content).toContain('测试全局说明')

  const submit = (sessionId: string, text: string) => post('/api/messages', { ...input, sessionId, clientMessageId: randomUUID(), text })
  expect((await submit(a, '会话 A 私有消息')).status).toBe(202)
  await idle(a, 3)
  expect(requests[2][0].content).toContain('项目说明 A')
  expect(requests[2][0].content).not.toContain('项目说明 B')
  const c = await createSession(app.url, auth, workspaceId)
  expect((await submit(c.id, '会话 C 私有消息')).status).toBe(202)
  await idle(c.id, 4)
  expect((await submit(b.id, '继续 B')).status).toBe(202)
  await idle(b.id, 5)
  expect((await submit(c.id, '继续 C')).status).toBe(202)
  await idle(c.id, 6)
  expect(requests[4][0]).toEqual(requests[0][0])
  expect(requests[5][0].content).toContain('项目说明 B 新版')
  expect(requests[4].slice(1).filter(message => message.role === 'system').map(message => message.content))
    .toEqual(expect.arrayContaining([expect.stringContaining('项目说明 B 新版')]))
  expect(requests[4].filter(message => message.role === 'user').map(message => message.content)).toEqual(['首发 B', '继续 B'])
  expect(requests[5].filter(message => message.role === 'user').map(message => message.content)).toEqual(['会话 C 私有消息', '继续 C'])
})

type Content = AssistantMessage['content']

function controlledStream(reply: (context: ModelContext) => readonly Content[number][]) {
  const calls: ModelContext[] = []
  const stream: NonNullable<ConstructorParameters<typeof AgentSession>[0]['stream']> = (model, context) => {
    calls.push(structuredClone(context))
    const content = [...reply({ ...context, messages: context.messages.filter(message => message.role !== 'system') })]
    const stopReason = content.some(block => block.type === 'toolCall') ? 'toolUse' : 'stop'
    const message: AssistantMessage = { role: 'assistant', model: model.id, provider: model.provider, api: model.api,
      content, stopReason, timestamp: Date.now(), usage: { input: 120 } }
    return {
      result: async () => message,
      async *[Symbol.asyncIterator](): AsyncGenerator<ModelEvent> {
        yield { type: 'start', partial: { ...message, stopReason: 'pending', content: [] } }
        yield { type: 'done', reason: stopReason, message }
      },
    }
  }
  return { stream, calls }
}

describe('Feature 10 会话库', () => {
  const answer = [{ type: 'text', text: '已完成本轮' }] as const
  const modelId = 'deepseek-flash'
  type Write = Parameters<SessionStore['save']>[1]
  function writes(shouldFail: (data: Write) => boolean = () => false) {
    const original = SessionStore.prototype.save
    const saved: Write[] = []
    const attempted: Write[] = []
    let store!: SessionStore
    vi.spyOn(SessionStore.prototype, 'save').mockImplementation(function (this: SessionStore, id, data) {
      store = this
      attempted.push(structuredClone(data))
      if (shouldFail(data)) throw new SessionWriteError('storage-full')
      original.call(this, id, data)
      saved.push(structuredClone(data))
    })
    return { saved, attempted, load: (id: string) => store.loadSession(id) }
  }

  async function client(app: { url: string; authUrl: string }) {
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const post = (path: string, data: object) => http(app.url + path, headers, 'POST', JSON.stringify(data))
    return {
      auth,
      first: (workspaceId: string, text: string, clientMessageId = randomUUID()) => post('/api/sessions/start', { workspaceId, clientMessageId, modelId, text }),
      send: (sessionId: string, text: string, clientMessageId = randomUUID()) => post('/api/messages', { sessionId, clientMessageId, modelId, text }),
      abort: (sessionId: string, runId: string) => post('/api/abort', { sessionId, runId }),
      list: async () => JSON.parse((await http(app.url + '/api/sessions', headers)).text).sessions as SessionSummary[],
      snapshot: (id: string) => serverSnapshot(app.url, auth, id),
      idle: async (id: string) => {
        let snapshot!: ConversationSnapshot
        await vi.waitFor(async () => { snapshot = await serverSnapshot(app.url, auth, id); expect(snapshot.running).toBeNull() })
        return snapshot
      },
    }
  }

  it('01/03/04/05 先提交首发三项才调用模型，保存拒绝不启动，重启重试返回原回执和空会话', async () => {
    const storage = writes(data => data.run?.status === 'running' && data.run.text === '磁盘拒绝')
    const provider = controlledStream(() => {
      expect(storage.saved[0]).toMatchObject({
        summary: { id: expect.any(String) },
        run: { status: 'running' }, messages: [{ message: { role: 'user', content: '记住代号青禾' } }],
      })
      return answer
    })
    const dir = await mkdtemp(join(tmpdir(), 'feature10-retry-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const app = await setup({
      sessionPath: join(dir, 'sessions.sqlite'),
      createSession: (resolveDirectory, persistence) => new AgentSession({ resolveDirectory, persistence, stream: provider.stream }),
    })
    const ui = await client(app)
    const workspaceId = await pickWorkspace(app.url, ui.auth)
    const rejected = await ui.first(workspaceId, '磁盘拒绝')
    expect(rejected.status).toBe(507)
    expect(JSON.parse(rejected.text)).toMatchObject({ code: 'save_rejected' })
    expect(await ui.list()).toEqual([])
    expect(provider.calls).toHaveLength(0)
    const clientId = randomUUID()
    const first = await ui.first(workspaceId, '记住代号青禾', clientId)
    expect(first.status).toBe(202)
    const { session, accepted } = JSON.parse(first.text)
    expect(storage.load(clientId)?.runs[0]?.id).toBe(accepted.userMessageId)
    const settled = await ui.idle(session.id)
    expect(settled.runs?.[0]).toMatchObject({ status: 'completed' })
    const before = storage.load(session.id)
    expect((await ui.send(session.id, '磁盘拒绝')).status).toBe(507)
    expect(storage.load(session.id)).toEqual(before)
    expect(await ui.snapshot(session.id)).toEqual(settled)
    expect(provider.calls).toHaveLength(1)

    const emptySession = await createSession(app.url, ui.auth, workspaceId)
    await app.server.close()
    const restarted = new WebServer(app.config)
    cleanups.push(() => restarted.close())
    const reopened = await client(await restarted.start())
    expect(await reopened.list()).toEqual([{
      ...session, lastUserMessageAt: settled.messages[0]!.message.timestamp,
      lastResult: { runId: accepted.userMessageId, status: 'completed', finishedAt: settled.runs?.[0]?.finishedAt },
    }, emptySession])
    expect(await reopened.snapshot(emptySession.id)).toMatchObject({ messages: [], running: null })
    const replayed = await reopened.first(workspaceId, '记住代号青禾', clientId)
    expect(replayed.status).toBe(202)
    expect(JSON.parse(replayed.text)).toEqual(JSON.parse(first.text))
    expect((await reopened.first(workspaceId, '另一条原文', clientId)).status).toBe(409)
    expect((await reopened.snapshot(session.id)).messages).toEqual(settled.messages)
    expect(provider.calls).toHaveLength(1)
  })

  it.each(['tool-call', 'sequential', 'parallel', 'parallel-fail', 'tool-error', 'abort'] as const)(
    '06–10/13/16 工具保存关口与收尾 %s', async scenario => {
      const gates = Array.from({ length: 3 }, () => Promise.withResolvers<void>())
      const stopped = Promise.withResolvers<void>()
      const started: string[] = [], completed: string[] = []
      const calls = ['A', 'B', 'C'].map(id => ({ type: 'toolCall' as const, id, name: 'probe', arguments: { id } }))
      const provider = controlledStream(context => context.messages.at(-1)?.role === 'user' ? calls : answer)
      const storage = writes(data => {
        const message = data.messages?.[0]?.message
        return scenario === 'tool-call' && message?.role === 'assistant' && message.stopReason === 'toolUse'
          || (scenario === 'sequential' || scenario === 'parallel-fail') && message?.role === 'toolResult' && message.toolCallId === 'B'
      })
      const app = await setup({
        sessionPath: ':memory:',
        createSession: (resolveDirectory, persistence) => new AgentSession({
          resolveDirectory, persistence, stream: provider.stream,
          tools: cwd => [{
            name: 'probe', description: '验证工具写入时序', parameters: Type.Object({ id: Type.String() }),
            executionMode: scenario === 'sequential' ? 'sequential' : 'parallel',
            execute: async ({ id }, { signal }) => {
              signal.addEventListener('abort', () => stopped.resolve(), { once: true })
              const name = String(id)
              expect(storage.saved.some(data => data.messages?.[0]?.message.role === 'assistant')).toBe(true)
              started.push(name)
              await gates[['A', 'B', 'C'].indexOf(name)]!.promise
              if (scenario === 'tool-error' && name === 'A') throw new Error('文件不存在')
              await writeFile(join(cwd, name), '实际执行')
              completed.push(name)
              return name
            },
          }],
        }),
      })
      const ui = await client(app)
      const workspaceId = await pickWorkspace(app.url, ui.auth)
      try {
        const response = await ui.first(workspaceId, '执行三个工具')
        expect(response.status).toBe(202)
        const { session, accepted } = JSON.parse(response.text)
        const savedCalls = () => storage.load(session.id)?.messages.flatMap(({ message }) => message.role === 'toolResult' ? [message.toolCallId] : [])
        const socket = await connect(app.url, ui.auth)
        const notifications: string[] = []
        socket.on('message', data => {
          const message = JSON.parse(String(data)).update?.change?.message?.message
          if (message?.role === 'toolResult') notifications.push(message.toolCallId)
        })
        const subscribed = nextConversationFrame(socket)
        socket.send(JSON.stringify({ type: 'subscribe', sessionId: session.id, subscriptionId: 'tool-checkpoints' }))
        await subscribed
        if (scenario === 'tool-call') {
          const done = await ui.idle(session.id)
          expect(done.saveFailures).toEqual([expect.objectContaining({ stage: 'tool-call' })])
          expect(storage.load(session.id)?.messages.filter(entry => entry.message.role !== 'system')).toHaveLength(1)
          expect(started).toEqual([])
          await expect(readFile(join(app.workspace, 'A'))).rejects.toMatchObject({ code: 'ENOENT' })
        } else if (scenario === 'sequential') {
          await vi.waitFor(() => expect(started).toEqual(['A']))
          gates[0]!.resolve()
          await vi.waitFor(() => expect(started).toEqual(['A', 'B']))
          expect(savedCalls()).toEqual(['A'])
          gates[1]!.resolve()
        } else {
          await vi.waitFor(() => expect(started).toEqual(['A', 'B', 'C']))
          gates[2]!.resolve()
          await vi.waitFor(() => expect(completed).toEqual(['C']))
          expect(savedCalls()).toEqual([])
          expect(notifications).toEqual([])
          expect((await ui.snapshot(session.id)).messages.map(entry => entry.message.role)).toEqual(['user', 'assistant'])
          if (scenario === 'abort') {
            const stop = ui.abort(session.id, accepted.userMessageId)
            await stopped.promise
            gates[0]!.resolve()
            gates[1]!.resolve()
            expect(JSON.parse((await stop).text).handled).toBe(true)
          } else {
            gates[0]!.resolve()
            gates[1]!.resolve()
          }
        }

        const snapshot = await ui.idle(session.id)
        const order = scenario === 'tool-call' ? [] : scenario === 'sequential' || scenario === 'parallel-fail' ? ['A'] : ['A', 'B', 'C']
        expect(savedCalls()).toEqual(order)
        await vi.waitFor(() => expect(notifications).toEqual(order))
        expect(provider.calls).toHaveLength(scenario === 'parallel' || scenario === 'tool-error' ? 2 : 1)
        if (scenario === 'abort') expect(snapshot.runs?.[0]?.status).toBe('aborted')
        if (scenario === 'sequential' || scenario === 'parallel-fail') {
          expect(snapshot.saveFailures).toEqual([{ runId: accepted.userMessageId, stage: 'tool-result', reason: 'storage-full',
            toolCall: { assistantMessageId: snapshot.messages[1]?.id, contentIndex: 1 } }])
          expect(snapshot.runs?.[0]?.status).toBe('failed')
          expect(await readFile(join(app.workspace, 'B'), 'utf8')).toBe('实际执行')
          expect(started.includes('C')).toBe(scenario === 'parallel-fail')
          expect((await ui.snapshot(session.id)).saveFailures).toEqual(snapshot.saveFailures)
        }
        if (scenario === 'tool-error') {
          expect(provider.calls[1]?.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'A', isError: true,
            content: [{ type: 'text', text: '文件不存在' }] }))
        }
      } finally { for (const gate of gates) gate.resolve() }
    },
  )

  it.each([1, 2])('11/12 最终文字事务重试，模拟 %i 次写入失败', async failureCount => {
    let attempts = 0
    const storage = writes(data => data.messages?.[0]?.message.role === 'assistant' && ++attempts <= failureCount)
    const provider = controlledStream(() => answer)
    const app = await setup({
      sessionPath: ':memory:',
      createSession: (resolveDirectory, persistence) => new AgentSession({ resolveDirectory, persistence, stream: provider.stream }),
    })
    const ui = await client(app)
    const workspaceId = await pickWorkspace(app.url, ui.auth)
    const { session } = JSON.parse((await ui.first(workspaceId, '核对启动命令')).text)
    const snapshot = await ui.idle(session.id)
    expect(snapshot.messages.at(-1)?.message.content).toEqual(answer)
    expect((await ui.list()).find(row => row.id === session.id)).toMatchObject({
      lastResult: { runId: snapshot.runs?.[0]?.id, status: failureCount === 1 ? 'completed' : 'failed', finishedAt: expect.any(Number) },
    })
    expect(attempts).toBe(2)
    expect(provider.calls).toHaveLength(1)
    const history = storage.load(session.id)
    if (failureCount === 1) {
      expect(history?.messages.filter(entry => entry.message.role !== 'system')).toHaveLength(2)
      expect(history?.runs[0].status).toBe('completed')
      expect(snapshot.saveFailures).toBeUndefined()
    } else {
      expect(history?.messages.filter(entry => entry.message.role !== 'system')).toHaveLength(1)
      expect(history?.runs[0].status).toBe('running')
      expect(snapshot.saveFailures).toEqual([expect.objectContaining({ stage: 'answer' })])
      expect(snapshot.runs?.[0]?.status).toBe('failed')
    }
  })

  it('15 新摘要的写入失败不替换原摘要，也不影响下一轮使用原上下文', async () => {
    let failCompaction = false
    const storage = writes(data => failCompaction && data.compaction?.status === 'success')
    const provider = controlledStream(context => !isCompactionSummaryContext(context)
      ? [{ type: 'text', text: '已记录。'.repeat(30) }] : [{ type: 'text', text: '旧事实是青禾。' }])
    const app = await setup({
      sessionPath: ':memory:',
      createSession: (resolveDirectory, persistence) => new AgentSession({ resolveDirectory, persistence, stream: provider.stream,
        compaction: { triggerTokens: 20_000, keepRecentTokens: 30 } }),
    })
    const ui = await client(app)
    const id = await pickSession(app.url, ui.auth)
    for (const prompt of ['旧事实青禾'.repeat(100), '第一段近期'.repeat(100), '/compact']) {
      expect((await ui.send(id, prompt)).status).toBe(202)
      await ui.idle(id)
    }
    const previous = storage.load(id)?.compactions[0]
    expect(previous).toMatchObject({ status: 'success' })
    expect((await ui.send(id, '另一段近期'.repeat(100))).status).toBe(202)
    await ui.idle(id)
    failCompaction = true
    expect((await ui.send(id, '/compact')).status).toBe(202)
    const failed = await ui.idle(id)
    expect(failed.saveFailures).toEqual([expect.objectContaining({ stage: 'compaction' })])
    expect(failed.compactions.map(record => record.status)).toEqual(['success', 'failed'])
    expect(storage.load(id)?.compactions[0]).toMatchObject({ id: previous?.id, status: 'success' })
    expect((await ui.send(id, '继续原会话')).status).toBe(202)
    await ui.idle(id)
    expect(provider.calls.at(-1)?.messages.find(message => message.role === 'user')).toMatchObject({ content: expect.stringContaining('旧事实是青禾。') })
  })

  it('28 历史读取失败只返回错误，重新订阅可取得同一段完整记录', async () => {
    const app = await setup()
    const ui = await client(app)
    const id = await pickSession(app.url, ui.auth)
    await app.server.close()
    const restarted = new WebServer(app.config)
    cleanups.push(() => restarted.close())
    const next = await restarted.start()
    const reopened = await client(next)
    expect((await reopened.list()).map(item => item.id)).toEqual([id])
    const load = vi.spyOn(SessionStore.prototype, 'loadSession')
    load.mockImplementationOnce(() => { throw new SessionReadError('无法读取完整会话历史，请重试') })
    const socket = await connect(next.url, reopened.auth)
    const first = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId: id, subscriptionId: 'failed-read' }))
    expect(await first).toEqual({ type: 'subscription_error', sessionId: id, subscriptionId: 'failed-read', error: '无法读取完整会话历史，请重试' })
    load.mockImplementationOnce(() => { throw new SessionReadError('无法读取完整会话历史，请重试') })
    expect((await reopened.send(id, '不能在半份历史上发送')).status).toBe(500)
    const second = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId: id, subscriptionId: 'retry-read' }))
    expect(await second).toMatchObject({ type: 'snapshot', subscriptionId: 'retry-read', snapshot: { messages: [], running: null } })
  })
})

it('旧格式的首次发送仍须与已配置的默认模型一致', async () => {
  const app = await setup()
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const workspaceId = await pickWorkspace(app.url, auth)
  expect((await http(app.url + '/api/providers/moonshotai-cn', headers, 'PUT', '{"apiKey":"configured-for-moonshot"}')).status).toBe(200)
  const input = { clientMessageId: randomUUID(), workspaceId, modelId: 'deepseek-flash', text: '第一次发送' }
  const result = await http(app.url + '/api/sessions/start', headers, 'POST', JSON.stringify(input))
  expect(result.status).toBe(409)
  expect(JSON.parse(result.text)).toMatchObject({ code: 'model_selection_changed' })
  expect(JSON.parse((await http(app.url + '/api/sessions', headers)).text)).toEqual({ sessions: [] })
})

it('模型选择保存被回滚时，接口、默认值和会话快照保留上次确认的选择', async () => {
  const app = await setup()
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const sessionId = await pickSession(app.url, auth)
  expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"configured-for-test"}')).status).toBe(200)
  const first = { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' }
  const save = (selection: typeof first) =>
    http(app.url + '/api/model-selection', headers, 'PUT', JSON.stringify({ ...selection, sessionId }))
  expect((await save(first)).status).toBe(200)
  const reject = vi.spyOn(SessionStore.prototype, 'saveModelSelection').mockImplementationOnce(() => { throw new SessionWriteError('write-failed') })
  try {
    const failed = await save({ ...first, reasoningEffort: 'low' })
    expect(failed.status).toBe(507)
    expect(JSON.parse(failed.text)).toMatchObject({ code: 'save_rejected' })
    expect(JSON.parse((await http(app.url + '/api/models', headers)).text).defaultSelection).toEqual({ ...first, directoryVersion: 1 })
    expect((await serverSnapshot(app.url, auth, sessionId)).modelSelection).toEqual({ ...first, directoryVersion: 1 })
  } finally { reject.mockRestore() }
})

it('permission settings persist and initialize only new sessions', async () => {
  const app = await setup()
  const auth = await cookie(app.authUrl)
  const headers = { Cookie: auth, 'Content-Type': 'application/json' }
  const settings = app.url + '/api/settings/permission'
  expect(JSON.parse((await http(settings, headers)).text)).toEqual({ defaultPermissionMode: 'normal' })
  const old = await pickSession(app.url, auth)
  const untouched = await pickSession(app.url, auth)
  expect((await http(settings, headers, 'PUT', JSON.stringify({ defaultPermissionMode: 'other' }))).status).toBe(400)
  expect((await http(settings, headers, 'PUT', JSON.stringify({ defaultPermissionMode: 'read-only' }))).status).toBe(200)
  const fresh = await pickSession(app.url, auth)
  expect((await serverSnapshot(app.url, auth, old)).permissionMode).toBe('normal')
  expect((await serverSnapshot(app.url, auth, fresh)).permissionMode).toBe('read-only')
  const change = await http(app.url + '/api/sessions/' + old + '/permission', headers, 'PUT', JSON.stringify({ permissionMode: 'read-only' }))
  expect(change.status).toBe(200)
  expect((await serverSnapshot(app.url, auth, untouched)).permissionMode).toBe('normal')
  await app.server.close()
  const restarted = new WebServer(app.config)
  cleanups.push(() => restarted.close())
  const start = await restarted.start()
  const reopened = await cookie(start.authUrl)
  expect(JSON.parse((await http(start.url + '/api/settings/permission', { Cookie: reopened })).text)).toEqual({ defaultPermissionMode: 'read-only' })
  expect((await serverSnapshot(start.url, reopened, old)).permissionMode).toBe('read-only')
})

describe('权限管理', () => {
  const readOnly = ['codemode', 'find', 'grep', 'ls', 'present', 'read']
  const edit = { type: 'toolCall' as const, id: 'edit-1', name: 'edit',
    arguments: { path: 'README.md', edits: [{ oldText: '青禾原文', newText: '改过' }] } }
  const read = { type: 'toolCall' as const, id: 'read-1', name: 'read', arguments: { path: 'README.md' } }
  const answer = [{ type: 'text' as const, text: '本轮完成' }]

  async function fixture(reply: Parameters<typeof controlledStream>[0], sequential = false, sessionPath = ':memory:') {
    const provider = controlledStream(reply)
    const runtime = new ToolRuntime()
    cleanups.push(() => runtime.close())
    const app = await setup({ sessionPath,
      createSession: (resolveDirectory, persistence, permissionMode) => new AgentSession({
        resolveDirectory, persistence, permissionMode, stream: provider.stream,
        tools: (cwd, versions) => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd, undefined, undefined, versions)
          .map(tool => sequential && tool.name === 'bash' ? { ...tool, executionMode: 'sequential' } : tool),
      }),
    })
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const workspaceId = await pickWorkspace(app.url, auth)
    await mkdir(join(app.workspace, 'src'))
    await writeFile(join(app.workspace, 'src/index.ts'), '青禾')
    await writeFile(join(app.workspace, '.gitignore'), '')
    const path = join(app.workspace, 'README.md')
    await writeFile(path, '青禾原文')
    const call = (route: string, body: object, method = 'POST') => http(app.url + route, headers, method, JSON.stringify(body))
    const makeFirst = () => ({ workspaceId, clientMessageId: randomUUID(), modelId: 'deepseek-flash', text: '查看 README' })
    const first = (input: ReturnType<typeof makeFirst> & { permissionMode?: string }) => call('/api/sessions/start', input)
    const change = (id: string, permissionMode: string) => call('/api/sessions/' + id + '/permission', { permissionMode }, 'PUT')
    const send = (id: string) => call('/api/messages', { ...makeFirst(), workspaceId: undefined, sessionId: id })
    const snapshot = (id: string) => serverSnapshot(app.url, auth, id)
    const idle = async (id: string) => {
      await vi.waitFor(async () => expect((await snapshot(id)).running).toBeNull(), { timeout: 4000 })
      return snapshot(id)
    }
    return { ...app, auth, provider, path, first, makeFirst, change, send, snapshot, idle, call }
  }

  it('01–03 declarations, real filesystem effects and matched denied results', async () => {
    const calls = ['ls', 'find', 'grep', 'read'].map((name, index) => ({
      type: 'toolCall' as const, id: name + '-1', name,
      arguments: ([{}, { pattern: 'index.ts' }, { pattern: '青禾', path: 'src' }, read.arguments][index])!,
    }))
    const app = await fixture(context => context.messages.at(-1)?.role !== 'user' ? answer
      : context.tools?.length === readOnly.length ? [...calls, edit] : [edit, {
        type: 'toolCall', id: 'bash-1', name: 'bash', arguments: { command: 'cat README.md' },
      }], true)
    const input = { ...app.makeFirst(), permissionMode: 'read-only' }
    expect((await app.first(input)).status).toBe(202)
    const first = await app.idle(input.clientMessageId)
    expect(app.provider.calls[0]?.tools?.map(tool => tool.name).sort()).toEqual(readOnly)
    expect(app.provider.calls[0]?.systemPrompt).toContain('- ls: ')
    expect(app.provider.calls[0]?.systemPrompt).not.toContain('- edit: ')
    const results = first.messages.filter(entry => entry.message.role === 'toolResult')
    for (const [index, [id, text]] of [
      ['ls-1', '.gitignore\nREADME.md\nsrc/'], ['find-1', 'src/index.ts'], ['grep-1', 'index.ts:1:'], ['read-1', '青禾'],
    ].entries()) {
      expect(results[index]?.message).toMatchObject({ toolCallId: id, isError: false,
        content: [expect.objectContaining({ text: expect.stringContaining(text) })] })
    }
    expect(results[4]).toMatchObject({ toolErrorCode: 'permission_denied',
      message: { toolCallId: 'edit-1', isError: true, content: [{ type: 'text', text: expect.stringContaining('read-only') }] } })
    expect(app.provider.calls[1]?.messages.slice(-2)).toMatchObject([
      { role: 'toolResult', toolCallId: 'read-1' }, { role: 'toolResult', toolCallId: 'edit-1', isError: true },
    ])
    expect(await readFile(app.path, 'utf8')).toBe('青禾原文')
    expect((await app.change(input.clientMessageId, 'normal')).status).toBe(200)
    expect((await app.send(input.clientMessageId)).status).toBe(202)
    const second = await app.idle(input.clientMessageId)
    expect(app.provider.calls[2]?.tools?.map(tool => tool.name)).toEqual(['read', 'find', 'grep', 'ls', 'present', 'codemode', 'bash', 'process', 'edit', 'write', 'web_search', 'web_fetch', 'todo_write'])
    expect(await readFile(app.path, 'utf8')).toBe('改过')
    expect(second.messages.find(entry => entry.message.role === 'toolResult' && entry.message.toolCallId === 'bash-1')?.message)
      .toMatchObject({ isError: false, content: [{ text: expect.stringContaining('改过') }] })
  })

  it.each([false, true])('15/16 checks permission when a queued tool starts, stop=%s', async stop => {
    const bash = { type: 'toolCall' as const, id: 'gate', name: 'bash',
      arguments: { command: 'touch started; while [ ! -f release ]; do sleep 0.05; done; printf finished', timeout: 10 } }
    const app = await fixture(context => context.messages.at(-1)?.role === 'user' ? [bash, edit] : answer, true)
    const input = app.makeFirst()
    expect((await app.first(input)).status).toBe(202)
    const id = input.clientMessageId
    await vi.waitFor(() => stat(join(app.workspace, 'started')))
    const active = await app.snapshot(id)
    expect(active.running).toMatchObject({ phase: 'tools', activeTools: [{ contentIndex: 0 }] })
    const socket = await connect(app.url, app.auth)
    const subscribed = nextConversationFrame(socket)
    socket.send(JSON.stringify({ type: 'subscribe', sessionId: id, subscriptionId: 'permission' }))
    expect(await subscribed).toMatchObject({ type: 'snapshot', snapshot: { permissionMode: 'normal' } })
    const update = nextConversationFrame(socket)
    expect((await app.change(id, 'read-only')).status).toBe(200)
    expect(await update).toMatchObject({ update: { change: { type: 'permission', permissionMode: 'read-only' } } })
    expect((await app.snapshot(id)).running).toMatchObject({ phase: 'tools', activeTools: [{ contentIndex: 0 }] })
    if (stop) {
      const result = await app.call('/api/abort', { sessionId: id, runId: active.running?.runId })
      expect(JSON.parse(result.text).handled).toBe(true)
    } else await writeFile(join(app.workspace, 'release'), '')
    const completed = await app.idle(id)
    const results = completed.messages.filter(entry => entry.message.role === 'toolResult')
    expect(await readFile(app.path, 'utf8')).toBe('青禾原文')
    if (stop) {
      expect(results).toHaveLength(1)
      expect(results[0]).toMatchObject({ toolErrorCode: 'interrupted', message: { toolCallId: 'gate', isError: true } })
    } else {
      expect(results).toMatchObject([
        { message: { toolCallId: 'gate', isError: false, content: [{ text: expect.stringContaining('finished') }] } },
        { toolErrorCode: 'permission_denied', message: { toolCallId: 'edit-1', isError: true } },
      ])
      expect(app.provider.calls[1]?.tools?.map(tool => tool.name).sort()).toEqual(readOnly)
    }
  })

  it.each(['write-failed', 'unconfirmed'] as const)('19/20 gates new calls after permission write %s', async reason => {
    const app = await fixture(context => context.messages.at(-1)?.role === 'user' ? [read, edit] : answer)
    const id = await pickSession(app.url, app.auth)
    const save = SessionStore.prototype.save
    vi.spyOn(SessionStore.prototype, 'save').mockImplementation(function (this: SessionStore, sessionId, data) {
      if (data.permissionMode === 'read-only') throw new SessionWriteError(reason)
      return save.call(this, sessionId, data)
    })
    const failed = await app.change(id, 'read-only')
    expect(failed.status).toBe(reason === 'unconfirmed' ? 500 : 507)
    expect((await app.snapshot(id)).permissionMode).toBe('normal')
    expect((await app.send(id)).status).toBe(202)
    const completed = await app.idle(id)
    const result = completed.messages.find(entry => entry.message.role === 'toolResult' && entry.message.toolCallId === 'edit-1')
    if (reason === 'unconfirmed') {
      expect(result).toMatchObject({ toolErrorCode: 'permission_denied',
        message: { isError: true, content: [{ text: expect.stringContaining('Restart the server') }] } })
      expect(await readFile(app.path, 'utf8')).toBe('青禾原文')
    } else {
      expect(result?.message).toMatchObject({ isError: false })
      expect(await readFile(app.path, 'utf8')).toBe('改过')
    }
  })

  it('25/27 rejects a failed first transaction and a retry with changed permissions', async () => {
    const app = await fixture(() => answer)
    const input = { ...app.makeFirst(), permissionMode: 'read-only' }
    const fail = vi.spyOn(SessionStore.prototype, 'save').mockImplementationOnce(() => { throw new SessionWriteError('storage-full') })
    expect((await app.first(input)).status).toBe(507)
    expect(app.provider.calls).toHaveLength(0)
    expect(JSON.parse((await http(app.url + '/api/sessions', { Cookie: app.auth })).text).sessions).toEqual([])
    fail.mockRestore()
    expect((await app.first(input)).status).toBe(202)
    await app.idle(input.clientMessageId)
    expect((await app.first({ ...input, permissionMode: 'normal' })).status).toBe(409)
    expect(app.provider.calls).toHaveLength(1)
    expect((await app.snapshot(input.clientMessageId)).permissionMode).toBe('read-only')
  })

  it('26 replays the original first permission after restart and a default change', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-permission-replay-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const app = await fixture(() => answer, false, join(dir, 'sessions.sqlite'))
    expect((await app.call('/api/settings/permission', { defaultPermissionMode: 'read-only' }, 'PUT')).status).toBe(200)
    const input = { ...app.makeFirst(), permissionMode: 'read-only' }
    const response = await app.first(input)
    expect(response.status).toBe(202)
    await app.idle(input.clientMessageId)
    expect((await app.call('/api/settings/permission', { defaultPermissionMode: 'normal' }, 'PUT')).status).toBe(200)
    await app.server.close()
    const restarted = new WebServer(app.config)
    cleanups.push(() => restarted.close())
    const next = await restarted.start()
    const auth = await cookie(next.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const replayed = await http(next.url + '/api/sessions/start', headers, 'POST', JSON.stringify(input))
    expect(replayed.status).toBe(202)
    expect(JSON.parse(replayed.text)).toEqual(JSON.parse(response.text))
    const snapshot = await serverSnapshot(next.url, auth, input.clientMessageId)
    expect(snapshot).toMatchObject({ permissionMode: 'read-only', runs: [{ restored: true, status: 'completed' }] })
    expect(app.provider.calls).toHaveLength(1)
  })

  it('21/22/28 declares the saved permission after restart and defaults old records to normal', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agent-permission-restore-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const sessionPath = join(dir, 'sessions.sqlite')
    const app = await fixture(() => answer, false, sessionPath)
    expect((await app.call('/api/settings/permission', { defaultPermissionMode: 'read-only' }, 'PUT')).status).toBe(200)
    const modern = await pickSession(app.url, app.auth)
    const legacy = await pickSession(app.url, app.auth)
    await app.server.close()
    const db = new DatabaseSync(sessionPath)
    try { db.prepare('DELETE FROM session_permissions WHERE session_id = ?').run(legacy) }
    finally { db.close() }
    const restarted = new WebServer(app.config)
    cleanups.push(() => restarted.close())
    const next = await restarted.start()
    const auth = await cookie(next.authUrl)
    expect((await serverSnapshot(next.url, auth, legacy)).permissionMode).toBe('normal')
    expect((await serverSnapshot(next.url, auth, modern)).permissionMode).toBe('read-only')
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const send = (sessionId: string) => http(next.url + '/api/messages', headers, 'POST', JSON.stringify({
      sessionId, clientMessageId: randomUUID(), modelId: 'deepseek-flash', text: '继续',
    }))
    expect((await send(modern)).status).toBe(202)
    await vi.waitFor(() => expect(app.provider.calls).toHaveLength(1))
    expect(app.provider.calls[0]?.tools?.map(tool => tool.name).sort()).toEqual(readOnly)
  })
})

describe('Feature 4 personal extensions from the HTTP entry', () => {
  it.each([false, true])('waits for the startup Hook before replying or closing (shutdown: %s)', async shutdown => {
    const profile = await mkdtemp(join(tmpdir(), 'si-hook-gate-'))
    cleanups.push(() => rm(profile, { recursive: true, force: true }))
    const directory = join(profile, 'extensions')
    await mkdir(join(directory, 'package'), { recursive: true })
    const installed = join(profile, 'installed')
    await writeFile(join(directory, 'package', 'index.ts'), `
      import { appendFile } from 'node:fs/promises'
      export default si => si.on('session_start', () => appendFile(${JSON.stringify(installed)}, ${JSON.stringify('loaded\n')}))
    `)
    const marker = join(directory, 'timeline')
    const release = join(directory, 'release')
    await writeFile(join(directory, 'gate.ts'), `
      import { appendFile, access } from 'node:fs/promises'
      import { setTimeout } from 'node:timers/promises'
      const mark = text => appendFile(${JSON.stringify(marker)}, text + '\\n')
      export default si => {
        si.on('session_start', async event => { await mark(event.reason) })
        si.on('input', ({ text }, ctx) => {
          if (text === 'ping') { ctx.ui.notify('pong'); return { action: 'handled' } }
          return { action: 'transform', text: 'transformed' }
        })
        si.on('before_agent_start', async (_event, ctx) => {
          const abort = () => { void mark('aborted') }
          ctx.signal.addEventListener('abort', abort, { once: true })
          try {
            await mark('waiting')
            while (!await access(${JSON.stringify(release)}).then(() => true, () => false)) await setTimeout(5)
            await mark('released')
            return { systemPrompt: 'override' }
          } finally { ctx.signal.removeEventListener('abort', abort) }
        })
        si.on('after_provider_response', async e => { await mark('http ' + e.status) })
        let seenStream = false
        si.on('provider_stream_event', async e => {
          if (!seenStream && e.data?.id) {
            seenStream = true
            await mark([e.provider, e.api, e.model, e.data.id].join(' '))
          }
        })
        si.on('session_shutdown', async () => { await mark('shutdown') })
      }
    `)
    await writeFile(join(directory, 'bad.ts'), 'export default {}')
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const requests: string[] = []
    const openStore = vi.spyOn(SessionStore, 'open')
    const app = await setup({ globalContextDirectory: profile, modelOptions: {
      fetch: async (url, request) => {
        requests.push(String(request?.body))
        return fixtureReply(url, { content: '模型完成' }, 'stop', { id: 'response' })
      },
    } })
    expect(error).toHaveBeenCalledWith('个人扩展加载失败', join(directory, 'bad.ts'), expect.any(Error))
    const projectDirectory = join(app.workspace, '.si', 'extensions')
    await mkdir(projectDirectory, { recursive: true })
    await writeFile(join(projectDirectory, 'index.ts'), `
      import { appendFile } from 'node:fs/promises'
      export default si => si.on('session_start', () => appendFile(${JSON.stringify(installed)}, ${JSON.stringify('project\n')}))
    `)
    const auth = await cookie(app.authUrl), headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const post = (path: string, value: object) => http(app.url + path, headers, 'POST', JSON.stringify(value))
    const base = { workspaceId: await pickWorkspace(app.url, auth), modelId: 'deepseek-flash' }
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', '{"apiKey":"configured-for-test"}')).status).toBe(200)
    const list = async () => JSON.parse((await http(app.url + '/api/sessions', headers)).text).sessions
    const trace = async () => (await readFile(marker, 'utf8').catch(() => '')).trim().split('\n')
    const ping = { ...base, clientMessageId: randomUUID(), text: 'ping' }
    const pingResponse = await post('/api/sessions/start', ping)
    expect(pingResponse.status).toBe(202)
    const handled = { kind: 'handled', clientMessageId: ping.clientMessageId, draftSessionId: ping.clientMessageId,
      notices: [{ message: 'pong', level: 'info' }] }
    expect(JSON.parse(pingResponse.text)).toEqual(handled)
    expect(JSON.parse((await post('/api/sessions/start', ping)).text)).toEqual(handled)
    expect(await list()).toEqual([])
    expect(requests).toEqual([])
    expect(await readFile(installed, 'utf8')).toBe('loaded\n')
    const first = { ...base, clientMessageId: randomUUID(), text: 'original', draftSessionId: ping.clientMessageId }
    let status: number | undefined
    const waiting = post('/api/sessions/start', first).then(response => { status = response.status; return response }, () => undefined)
    const store = openStore.mock.results[0]!.value as SessionStore
    try {
      await vi.waitFor(async () => expect(await trace()).toEqual(['new', 'waiting']))
      expect(status).toBeUndefined()
      expect(await list()).toEqual([])
      expect(store.loadSession(first.draftSessionId)).toBeUndefined()
      expect(requests).toEqual([])
      if (shutdown) {
        let closed = false
        const close = app.server.close().then(() => { closed = true })
        await vi.waitFor(async () => expect(await trace()).toEqual(['new', 'waiting', 'aborted']))
        expect(closed).toBe(false)
        expect(store.listSessions()).toEqual([])
        await writeFile(release, '')
        await close
        await waiting
        expect(status).not.toBe(202)
        expect(requests).toEqual([])
        const stored = SessionStore.open(app.config.sessionPath!)
        try { expect(stored.listSessions()).toEqual([]) }
        finally { stored.close() }
        expect(await trace()).toEqual(['new', 'waiting', 'aborted', 'released', 'shutdown'])
      } else {
        const duplicate = post('/api/sessions/start', first)
        expect((await post('/api/sessions/start', { ...first, text: 'collision' })).status).toBe(409)
        await writeFile(release, '')
        const response = (await waiting)!
        expect(response.status).toBe(202)
        expect(JSON.parse((await duplicate).text)).toEqual(JSON.parse(response.text))
        const accepted = JSON.parse(response.text)
        expect(accepted).toMatchObject({ session: { id: first.draftSessionId },
          accepted: { clientMessageId: first.clientMessageId, kind: 'message' } })
        expect(store.loadSession(first.draftSessionId)).toMatchObject({
          runs: [{ text: 'original', finalText: 'transformed' }], messages: [{ message: { role: 'user', content: 'transformed' } }],
        })
        await vi.waitFor(() => expect(requests).toHaveLength(1))
        expect(requests[0]).toContain('override')
        expect(requests[0]).toContain('transformed')
        await vi.waitFor(() => expect(store.loadSession(first.draftSessionId)?.runs[0]?.status).toBe('completed'))
        await app.server.close()
        const restarted = await app.server.start()
        const auth = await cookie(restarted.authUrl)
        const responseAfterRestart = await http(restarted.url + '/api/sessions/start',
          { Cookie: auth, 'Content-Type': 'application/json' }, 'POST', JSON.stringify(first))
        expect(JSON.parse(responseAfterRestart.text)).toEqual(accepted)
        const socket = await connect(restarted.url, auth)
        const restored = nextConversationFrame(socket)
        socket.send(JSON.stringify({ type: 'subscribe', sessionId: first.draftSessionId, subscriptionId: 'restored' }))
        expect(await restored).toMatchObject({ type: 'snapshot', snapshot: { messages: [
          { message: { content: 'transformed' } }, { message: { content: [{ text: '模型完成' }] } },
        ] } })
        await vi.waitFor(async () => expect(await trace()).toEqual(['new', 'waiting', 'released', 'http 200',
          'deepseek openai-completions deepseek-flash response', 'shutdown', 'resume']))
      }
    } finally {
      await writeFile(release, '')
    }
  })
})

describe('聊天页附件与引用', () => {
  it('其他会话不能使用附件 ID（12）', async () => {
    const upstream = vi.fn<typeof fetch>(async () => new Response('', { status: 400 }))
    const app = await setup({ modelOptions: { fetch: upstream } })
    const auth = await cookie(app.authUrl)
    const workspace = await pickWorkspace(app.url, auth)
    const owner = await createSession(app.url, auth, workspace)
    const other = await createSession(app.url, auth, workspace)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey: 'fake-test-key' }))).status).toBe(200)
    const upload = await http(app.url + '/api/attachments?sessionId=' + owner.id,
      { Cookie: auth, 'Content-Type': 'application/octet-stream', 'X-Attachment-Name': 'notes.txt' }, 'POST', '启动日志')
    expect(upload.status).toBe(201)
    const id = JSON.parse(upload.text).id as string
    const send = (sessionId: string) => http(app.url + '/api/messages', headers, 'POST',
      JSON.stringify({ sessionId, clientMessageId: 'upload-test', text: '查看', modelId: 'deepseek-flash', attachmentIds: [id] }),
    )
    expect((await send(other.id)).text).toContain('不属于此会话草稿')
    expect((await serverSnapshot(app.url, auth, owner.id)).messages).toEqual([])
    expect((await serverSnapshot(app.url, auth, other.id)).messages).toEqual([])
    expect(upstream).not.toHaveBeenCalled()
    expect((await http(app.url + '/api/attachments/' + id, headers)).status).toBe(404)
    expect((await send(owner.id)).status).toBe(202)
    const sent = await http(app.url + '/api/attachments/' + id, headers)
    expect(sent.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(sent.text).toBe('启动日志')
    expect((await http(app.url + '/api/attachments/' + id)).status).toBe(401)
  })

  it('从发送时的已提交可见正文引用其他工作区，去重、限制数量并保留原请求回执（14/17/20）', async () => {
    const requests: ReturnType<typeof fixtureRequest>[] = []
    const app = await setup({ modelOptions: { fetch: async (url, init) => {
      requests.push(fixtureRequest(url, String(init?.body)))
      return fixtureReply(url, { content: '已确认原决定' }, 'stop', { id: 'refs-controlled' })
    } } })
    const auth = await cookie(app.authUrl)
    const headers = { Cookie: auth, 'Content-Type': 'application/json' }
    const post = (path: string, body: unknown) => http(app.url + path, headers, 'POST', JSON.stringify(body))
    const work = await pickWorkspace(app.url, auth)
    const externalPath = join(app.workspace, '..', 'reference-workspace')
    await mkdir(externalPath)
    const externalId = randomUUID()
    const file = JSON.parse(await readFile(app.config.workspacePath, 'utf8'))
    file.workspaces.push({ id: externalId, path: externalPath })
    await writeFile(app.config.workspacePath, JSON.stringify(file))
    expect((await http(app.url + '/api/providers/deepseek', headers, 'PUT', JSON.stringify({ apiKey: 'controlled-test-key' }))).status).toBe(200)

    const sources = await Promise.all(Array.from({ length: 4 }, () => createSession(app.url, auth, externalId)))
    const source = sources[0]!
    const target = await createSession(app.url, auth, work)
    const send = (sessionId: string, text: string, referenceSessionIds: string[] = []) => post('/api/messages', {
      sessionId, modelId: 'deepseek-flash', text, clientMessageId: 'same-id-within-session', referenceSessionIds,
    })
    expect((await send(source.id, '原决定：使用青色与白色')).status).toBe(202)
    await vi.waitFor(async () => expect((await serverSnapshot(app.url, auth, source.id)).running).toBeNull())
    expect((await send(target.id, '依照引用总结', sources.map(item => item.id))).text).toContain('最多引用 3 个会话')
    expect((await send(target.id, '依照引用总结', ['missing'])).text).toContain('无法读取引用会话')
    expect((await serverSnapshot(app.url, auth, target.id)).messages).toEqual([])
    const references = [source.id, source.id, sources[1]!.id, sources[2]!.id]
    const accepted = await send(target.id, '依照引用总结', references)
    expect(accepted.status).toBe(202)
    expect(JSON.parse((await send(target.id, '依照引用总结', [...new Set(references)])).text)).toEqual(JSON.parse(accepted.text))
    expect((await send(target.id, '依照引用总结', [source.id])).status).toBe(409)
    await vi.waitFor(() => expect(requests).toHaveLength(2))
    const input = requests[1]!.messages.at(-1)!.content
    expect(input).toContain('原决定：使用青色与白色')
    expect(input).toContain('已确认原决定')
    expect(input).not.toContain('"snapshot"')
    const user = (await serverSnapshot(app.url, auth, target.id)).messages[0]!
    expect(user.message.content).toBe('依照引用总结')
    expect(user.references).toHaveLength(3)
    expect(user.references?.[0]).toEqual({ sourceSessionId: source.id, label: '原决定：使用青色与白色' })
  })
})
