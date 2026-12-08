import { randomUUID } from 'node:crypto'
import { on, once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { withCredentialFileLock } from '@agent-learning/credentials'
import WebSocket from 'ws'
import { startModelServer } from '../../../web/tests/e2e/model-server.js'
import { WebServer } from '../src/webserver/index.js'
import type { ServerFrame } from '../src/webserver/protocol.js'
import { finish, type Exchange } from './collaboration-fixture.js'
import { composioFixture, gate } from './composio-fixture.js'

const gmailRead = 'mcp__Gmail__GMAIL_FETCH_EMAILS'
const gmailSend = 'mcp__Gmail__GMAIL_SEND_EMAIL'
const ordinaryRead = 'mcp__Ordinary__ordinary_lookup'
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function ordinaryMcp() {
  let calls = 0
  const remote = createServer(async (request, response) => {
    if (request.method !== 'POST') { response.writeHead(405).end(); return }
    if (request.headers.authorization !== 'Bearer ordinary-key') { response.writeHead(401).end(); return }
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const { id, method, params } = JSON.parse(body)
    if (id === undefined) { response.writeHead(202).end(); return }
    let result
    if (method === 'initialize') result = {
      protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'ordinary-test', version: '1' },
    }
    if (method === 'tools/list') result = { tools: [{ name: 'ordinary_lookup', inputSchema: { type: 'object' } }] }
    if (method === 'tools/call') { calls++; result = { content: [{ type: 'text', text: 'ordinary result' }] } }
    response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  cleanup.push(() => {
    remote.closeAllConnections()
    return new Promise<void>(resolve => { remote.close(() => resolve()) })
  })
  const address = remote.address()
  if (!address || typeof address === 'string') throw new Error('普通 MCP 未启动')
  return { url: `http://127.0.0.1:${address.port}/mcp`, calls: () => calls }
}

async function harness({ gmailConnected = true } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'si-app-permissions-'))
  cleanup.push(() => rm(directory, { recursive: true, force: true }))
  const model = await startModelServer()
  cleanup.push(model.close)
  const ordinary = await ordinaryMcp()
  const composio = composioFixture()
  const roles = join(directory, 'home', '.si', 'agents')
  await mkdir(roles, { recursive: true })
  await writeFile(join(roles, 'mcp-reader.md'), [
    '---', 'name: mcp-reader', 'description: Inspect using MCP read tools',
    `tools: [${gmailRead}, ${ordinaryRead}]`, '---', 'Only use the delegated read tools.',
  ].join('\n'))
  let now = Date.parse('2026-11-21T00:00:00Z')
  const server = new WebServer({
    port: 0, now: () => now, plugins: { refreshOnStart: false },
    appConnections: composio.options, modelOptions: { baseURL: model.baseURL },
    directoryPicker: async () => directory, globalContextDirectory: directory, skillHome: join(directory, 'home'),
    extensionsDirectory: join(directory, 'extensions'), mcpConfigDirectory: join(directory, 'mcp'), sessionPath: join(directory, 'sessions.sqlite'),
    browserSecretPath: join(directory, 'browser.json'), modelAuthPath: join(directory, 'auth.json'),
    workspacePath: join(directory, 'workspaces.json'), webSettingsPath: join(directory, 'settings.json'),
  })
  cleanup.push(() => server.close())
  const entry = await server.start()
  const auth = await fetch(entry.authUrl, { redirect: 'manual' })
  const cookie = auth.headers.getSetCookie()[0]!.split(';')[0]!
  async function request(path: string, method = 'GET', body?: unknown) {
    const response = await fetch(entry.url + path, {
      method, headers: { cookie, origin: entry.url, 'content-type': 'application/json' },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    })
    const data = await response.json()
    expect(response.ok, JSON.stringify(data)).toBe(true)
    return data
  }
  async function snapshot(id: string) {
    const signal = AbortSignal.timeout(3000)
    const socket = new WebSocket(entry.url.replace('http:', 'ws:') + '/api/events', { headers: { cookie } })
    try {
      await once(socket, 'open', { signal })
      const incoming = on(socket, 'message', { signal })
      socket.send(JSON.stringify({ type: 'subscribe', sessionId: id, subscriptionId: randomUUID() }))
      for await (const [data] of incoming) {
        const frame = JSON.parse(String(data)) as ServerFrame
        if (frame.type === 'snapshot') return frame.snapshot
        if (frame.type === 'subscription_error') throw new Error(frame.error)
      }
      throw new Error('会话快照未返回')
    } finally { socket.terminate() }
  }
  await request('/api/providers/deepseek', 'PUT', { apiKey: 'controlled-stage3-key' })
  await request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  const gmailStatus = async () => (await request('/api/app-connections')).apps.find((app: { id: string }) => app.id === 'gmail')?.status
  if (gmailConnected) {
    const authorization = await request('/api/app-connections/gmail/connect', 'POST', { attemptId: randomUUID() })
    expect(authorization.authorization.url).toContain('connect.composio.dev')
    composio.links[0]!.active = true
    await expect.poll(gmailStatus).toBe('enabled')
  }
  await request('/api/mcp/servers', 'POST', { name: 'Ordinary', url: ordinary.url, authMode: 'token', token: 'ordinary-key' })
  await expect.poll(async () => (await request('/api/mcp/servers')).servers.map((service: { status: string }) => service.status))
    .toEqual(['connected'])
  const { workspaceId } = await request('/api/workspaces/pick', 'POST')
  let round = 0
  return {
    composio, ordinary, request, snapshot, gmailStatus, connectionFile: join(directory, 'mcp', 'app-connections.json'),
    newSession: async (permissionMode = 'normal') => (await request('/api/sessions', 'POST', { workspaceId, permissionMode })).id as string,
    send: (sessionId: string, text: string) => request('/api/messages', 'POST',
      { sessionId, modelId: 'deepseek-flash', clientMessageId: randomUUID(), text }),
    idle: (id: string) => vi.waitFor(async () => expect((await snapshot(id)).running).toBeNull()),
    async next() {
      const index = round++
      await vi.waitFor(() => expect(model.exchanges[index]).toBeDefined())
      return model.exchanges[index]!
    },
    async runDue(at: number) { now = at; await server.scanScheduledTasks() },
  }
}

const tools = (exchange: Exchange) => (exchange.body.tools as { function: { name: string } }[]).map(tool => tool.function.name)
function invoke(exchange: Exchange, ...calls: { name: string; args?: object; id?: string }[]) {
  exchange.delta({ role: 'assistant', tool_calls: calls.map(({ name, args = {}, id }, index) => ({
    index, id: id ?? 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) },
  })) })
  exchange.finish('tool_calls')
}
const discovery = [
  { name: 'tool_search', args: { query: 'Gmail', limit: 4 }, id: 'discover-gmail' },
  { name: 'tool_search', args: { query: 'ordinary_lookup', limit: 1 }, id: 'discover-ordinary' },
]
const remoteReads = [
  { name: gmailRead, args: { subject: 'acceptance-read' } },
  { name: ordinaryRead },
]
const expectBlocked = (exchange: Exchange) => {
  const names = tools(exchange)
  for (const name of ['tool_search', gmailRead, gmailSend, ordinaryRead]) expect(names).not.toContain(name)
}

it('keeps the new active Session after a stale Gmail restoration returns', async () => {
  const app = await harness()
  const initial = app.composio.created[0]!
  app.composio.sessions.delete(initial.id)
  const recovery = gate()
  app.composio.creationGates.set('trs_fixture_2', recovery)
  const connect = () => app.request('/api/app-connections/gmail/connect', 'POST', { attemptId: randomUUID() })
  const disable = () => app.request('/api/app-connections/gmail/disable', 'POST', {})
  const restoring = connect()
  void restoring.catch(() => {})
  try {
    await expect.poll(() => app.composio.created).toHaveLength(2)
    const stale = app.composio.created[1]!
    expect((await disable()).app.status).toBe('disabled')
    expect((await connect()).app.status).toBe('enabled')
    const active = app.composio.created[2]!

    recovery.release()
    await restoring
    const { apps } = JSON.parse(await readFile(app.connectionFile, 'utf8'))
    expect(apps.gmail.session.id).toBe(active.id)
    const chat = await app.newSession()
    await app.send(chat, 'Read Gmail after the old Session restoration returned.')
    invoke(await app.next(), discovery[0]!)
    invoke(await app.next(), remoteReads[0]!)
    const answered = await app.next()
    finish(answered)
    await app.idle(chat)
    expect(answered.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call-' + gmailRead,
      content: expect.stringContaining(initial.account) }))
    expect(app.composio.requests.filter(request => request.tool === 'GMAIL_FETCH_EMAILS').map(request => request.id)).toEqual([active.id])

    expect((await disable()).app.status).toBe('disabled')
    await expect.poll(() => app.composio.deleted).toEqual(expect.arrayContaining([initial.id, stale.id, active.id]))
    expect(app.composio.sessions.size).toBe(0)
  } finally {
    recovery.release()
    await restoring.catch(() => {})
  }
})

it('publishes Gmail discovery only after the enabled state has been written', async () => {
  const app = await harness({ gmailConnected: false })
  const listing = gate()
  app.composio.toolLists.set('gmail', listing)
  const chat = await app.newSession()
  const locked = gate()
  const release = gate()
  let pending: Promise<void> | undefined
  try {
    const started = await app.request('/api/app-connections/gmail/connect', 'POST', { attemptId: randomUUID() })
    expect(started.authorization.url).toContain('connect.composio.dev')
    app.composio.links[0]!.active = true
    await expect.poll(() => app.composio.requests.some(request => request.method === 'tools/list')).toBe(true)

    pending = withCredentialFileLock(app.connectionFile, async () => { locked.release(); await release.promise })
    await Promise.race([locked.promise, pending])
    listing.release()
    expect(await app.gmailStatus()).toBe('connecting')
    await app.send(chat, 'Check whether Gmail can be found before enabling is saved.')
    invoke(await app.next(), discovery[0]!)
    const before = await app.next()
    finish(before)
    expect(tools(before)).not.toContain(gmailRead)
    const { apps } = JSON.parse(await readFile(app.connectionFile, 'utf8'))
    expect(apps.gmail.enabled).toBe(false)
    expect(await app.gmailStatus()).toBe('connecting')
  } finally {
    listing.release()
    release.release()
    await pending
  }

  await expect.poll(app.gmailStatus).toBe('enabled')
  await app.idle(chat)
  await app.send(chat, 'Check that Gmail can now be found.')
  invoke(await app.next(), discovery[0]!)
  const after = await app.next()
  finish(after)
  expect(tools(after)).toContain(gmailRead)
  await app.idle(chat)
})

it('recreates a missing Gmail Session for new discovery without replaying the failed tool call', async () => {
  const app = await harness()
  const chat = await app.newSession()
  const original = app.composio.created[0]!
  const calls = () => app.composio.requests.filter(request => request.tool === 'GMAIL_FETCH_EMAILS')
    .map(request => [request.id, request.arguments])
  app.composio.sessionTools.set('trs_fixture_2', ['GMAIL_FETCH_EMAILS', 'GMAIL_RECREATED_ACTION'])

  await app.send(chat, 'Find Gmail, then try a query after its Session expires.')
  invoke(await app.next(), discovery[0]!)
  const discovered = await app.next()
  expect(tools(discovered)).toContain(gmailRead)
  app.composio.sessions.delete(original.id)
  invoke(discovered, { name: gmailRead, id: 'expired-call', args: { subject: 'expired-call' } })
  const expired = await app.next()
  finish(expired)
  expect(expired.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'expired-call',
    content: expect.stringContaining('Tool call failed') }))
  expect(tools(expired)).not.toContain(gmailRead)
  await app.idle(chat)
  expect(calls()).toEqual([[original.id, { subject: 'expired-call' }]])

  await app.send(chat, 'Find Gmail again and use a new query.')
  invoke(await app.next(), { ...discovery[0]!, id: 'new-discovery' })
  const ready = await app.next()
  expect(tools(ready)).toContain('mcp__Gmail__GMAIL_RECREATED_ACTION')
  expect(tools(ready)).not.toContain('mcp__Gmail__GMAIL_ARCHIVE_EMAIL')
  invoke(ready, { name: gmailRead, id: 'new-call', args: { subject: 'new-call' } })
  const recovered = await app.next()
  finish(recovered)
  expect(recovered.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'new-call',
    content: expect.stringContaining(original.account) }))
  await app.idle(chat)
  expect(app.composio.restored).toContain(original.id)
  expect(app.composio.created).toHaveLength(2)
  expect(app.composio.links).toHaveLength(1)
  expect(calls()).toEqual([[original.id, { subject: 'expired-call' }], [app.composio.created[1]!.id, { subject: 'new-call' }]])
  expect(await app.gmailStatus()).toBe('enabled')
})

it('07, 09: launches managed and ordinary tools through the same chat, code, delegation, schedule, and goal policies', async () => {
  const app = await harness()
  const session = await app.newSession()
  const managedCalls = () => app.composio.requests.filter(request => request.method === 'tools/call')
  const assertCallResults = (exchange: Exchange, expected: readonly { id: string; text: string }[]) => {
    for (const { id, text } of expected) {
      expect(exchange.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: id, content: expect.stringContaining(text) }))
    }
  }
  await app.send(session, 'Discover and use the Gmail and ordinary MCP tools.')
  invoke(await app.next(), ...discovery)
  const found = await app.next()
  const managed = tools(found).filter(name => name.startsWith('mcp__Gmail__'))
  expect(managed.sort()).toEqual([
    'mcp__Gmail__GMAIL_ARCHIVE_EMAIL', gmailRead, 'mcp__Gmail__GMAIL_NEW_ACTION', gmailSend,
  ])
  expect(tools(found)).toContain(ordinaryRead)
  invoke(found, ...remoteReads, { name: gmailSend, args: { subject: 'fixture-only-send' } })
  const answered = await app.next()
  const binding = app.composio.created[0]!
  assertCallResults(answered, [
    { id: 'call-' + gmailRead, text: binding.account },
    { id: 'call-' + gmailSend, text: binding.account },
    { id: 'call-' + ordinaryRead, text: 'ordinary result' },
  ])
  expect(managedCalls().map(request => [request.id, request.tool, request.arguments])).toEqual([
    [binding.id, 'GMAIL_FETCH_EMAILS', { subject: 'acceptance-read' }],
    [binding.id, 'GMAIL_SEND_EMAIL', { subject: 'fixture-only-send' }],
  ])
  expect(app.ordinary.calls()).toBe(1)
  finish(answered)
  await app.idle(session)

  const code = { name: 'codemode', args: {
    code: `return [await tools.${gmailRead}({subject: 'code'}), await tools.${ordinaryRead}({})].join(' | ')`,
  } }
  await app.send(session, 'Use both tools in Code Mode.')
  invoke(await app.next(), code)
  const codeResult = await app.next()
  assertCallResults(codeResult, [{ id: 'call-codemode', text: binding.account }, { id: 'call-codemode', text: 'ordinary result' }])
  expect(managedCalls()).toHaveLength(3)
  expect(app.ordinary.calls()).toBe(2)
  finish(codeResult)
  await app.idle(session)

  await app.send(session, 'Delegate reading to mcp-reader.')
  invoke(await app.next(), { name: 'subagent', args: { action: 'run', agent: 'mcp-reader', task: 'Read both tools', background: false } })
  const child = await app.next()
  expect(tools(child)).toEqual(expect.arrayContaining([gmailRead, ordinaryRead]))
  expect(tools(child)).not.toContain(gmailSend)
  invoke(child, ...remoteReads, { name: gmailSend })
  const childResult = await app.next()
  assertCallResults(childResult, [
    { id: 'call-' + gmailRead, text: binding.account }, { id: 'call-' + ordinaryRead, text: 'ordinary result' },
  ])
  expect(managedCalls()).toHaveLength(4)
  expect(app.ordinary.calls()).toBe(3)
  await app.request(`/api/sessions/${session}/permission`, 'PUT', { permissionMode: 'read-only' })
  invoke(childResult, ...remoteReads)
  const deniedChild = await app.next()
  expectBlocked(deniedChild)
  finish(deniedChild)
  finish(await app.next())
  await app.idle(session)
  expect(managedCalls()).toHaveLength(4)
  expect(app.ordinary.calls()).toBe(3)

  const plan = await app.newSession()
  const blockedCode = { name: 'codemode', args: {
    code: `try { await tools.${gmailRead}({}) } catch {} try { await tools.${ordinaryRead}({}) } catch {} return 'both attempted'`,
  } }
  for (const [id, prompt] of [[session, 'The session is read-only.'], [plan, '/plan 制定只读核对方案']]) {
    await app.send(id!, prompt!)
    const blocked = await app.next()
    if (id === plan) expect(tools(blocked)).toContain('tool_search')
    else expectBlocked(blocked)
    invoke(blocked, ...remoteReads, blockedCode)
    finish(await app.next(), id === plan ? 'Plan:\n1. 核对调用范围' : '权限限制已保留。')
    await app.idle(id!)
    expect(managedCalls()).toHaveLength(4)
    expect(app.ordinary.calls()).toBe(3)
  }

  const scheduled = await app.newSession()
  await app.send(scheduled, '每天 09:00 读取测试数据。')
  invoke(await app.next(), { name: 'cronjob_manage', args: { action: 'create', prompt: 'Read both test tools', schedule: { kind: 'daily', time: '09:00' } } })
  finish(await app.next())
  await app.idle(scheduled)
  const { schedules: [job] } = await app.request('/api/schedules')
  await app.runDue(job.nextRunAt)
  const scheduledRun = await app.next()
  expect(scheduledRun.body.messages.filter(message => message.role === 'user').at(-1)?.content).toBe('Read both test tools')
  invoke(scheduledRun, ...discovery)
  invoke(await app.next(), ...remoteReads)
  finish(await app.next())
  await app.idle(scheduled)
  expect(managedCalls()).toHaveLength(5)
  expect(app.ordinary.calls()).toBe(4)

  const goal = await app.newSession()
  await app.send(goal, '/goal 读取测试数据')
  finish(await app.next(), '准备读取两份数据。')
  const judge = await app.next()
  expect(judge.body.messages[0]?.content).toContain('GOAL_VERDICT')
  finish(judge, JSON.stringify({ verdict: 'continue', reason: '继续读取数据', evidence: [] }))
  const continuation = await app.next()
  expect(continuation.body.messages.filter(message => message.role === 'user').at(-1)?.content).toContain('Continue the goal')
  invoke(continuation, ...discovery)
  invoke(await app.next(), ...remoteReads)
  finish(await app.next(), '已读取两份结果。')
  finish(await app.next(), JSON.stringify({ verdict: 'done', reason: '两份结果已核对', evidence: [] }))
  await vi.waitFor(async () => expect((await app.snapshot(goal)).goal?.status).toBe('done'))
  expect(managedCalls()).toHaveLength(6)
  expect(app.ordinary.calls()).toBe(5)
}, 20000)
