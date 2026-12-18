import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { IncomingMessage, Server as HttpServer } from 'node:http'
import type { Socket } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { duplexPair } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { SessionReadError, type ConversationSnapshot, type SessionSubscriptionEvent } from '@agent-learning/coding-agent'
import type { AssistantMessage, ToolCall } from '@agent-learning/model'
import { ScheduleRunner } from '@agent-learning/scheduler'
import type { ModelLoginState } from '../src/webserver/protocol.js'
import { EventHub } from '../src/webserver/event-hub.js'
import { WebServer } from '../src/webserver/index.js'
import { HubSocket } from './event-hub-socket.js'

type Dependencies = ConstructorParameters<typeof EventHub>[0]
const cleanups: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.useRealTimers()
  vi.restoreAllMocks()
})

function fixture(overrides: Partial<Dependencies> = {}) {
  const hub = new EventHub({
    acquirePublic: async () => undefined,
    subscribeModelOAuth: () => { throw new Error('Expired') },
    ...overrides,
  })
  cleanups.push(() => hub.close())
  return { hub, client: new HubSocket().upgrade(hub) }
}

it('coalesces queued refreshes per client and kind, allowing a new refresh as soon as send starts', async () => {
  const { hub, client } = fixture()
  const other = new HubSocket().upgrade(hub)
  const blocked = Promise.withResolvers<void>()
  vi.spyOn(client, 'send').mockImplementationOnce((message, done) => {
    client.sent.push(JSON.parse(message))
    hub.notify('models_changed')
    hub.notify('models_changed')
    void blocked.promise.then(() => done())
  })
  hub.notify('models_changed')
  hub.notify('models_changed')
  hub.notify('sessions_changed')
  await setImmediate()
  expect(client.sent).toEqual([{ type: 'models_changed' }])
  expect(other.sent).toEqual([{ type: 'models_changed' }, { type: 'sessions_changed' }])
  blocked.resolve()
  await setImmediate()
  expect(client.sent).toEqual([...other.sent, { type: 'models_changed' }])
})

it('resets missed pongs and disconnects after two unanswered probes without reviving a cleaned client', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const stop = vi.fn()
  const { hub, client } = fixture({ subscribeModelOAuth: () => stop })
  client.frame({ type: 'subscribe_model_oauth', loginId: randomUUID() })
  hub.startHeartbeat()
  hub.startHeartbeat()
  vi.advanceTimersByTime(3999)
  expect(client.ping).toHaveBeenCalledOnce()
  client.emit('pong')
  vi.advanceTimersByTime(4000)
  expect(client.ping).toHaveBeenCalledTimes(3)
  expect(client.readyState).toBe(WebSocket.OPEN)
  vi.advanceTimersByTime(1)
  expect(client.readyState).toBe(WebSocket.CLOSED)
  expect(stop).toHaveBeenCalledOnce()
  client.emit('pong')
  vi.advanceTimersByTime(2000)
  expect(client.ping).toHaveBeenCalledTimes(3)
  hub.disconnectAll()
  client.emit('pong')
  expect(hub['missedPongs'].size).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

it('terminates a real ws waiting for a close reply on the next heartbeat', async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const hub = new EventHub({ acquirePublic: async () => undefined, subscribeModelOAuth: () => () => {} })
  cleanups.push(() => hub.close())
  const [socket, peer] = duplexPair()
  const req = new IncomingMessage(socket as Socket)
  req.method = 'GET'
  req.url = '/api/events'
  req.headers = { upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': Buffer.alloc(16).toString('base64') }
  hub.upgrade(req, socket, Buffer.alloc(0))
  expect(peer.read().toString()).toMatch(/^HTTP\/1.1 101 /)
  const [client] = hub['ws'].clients
  hub.startHeartbeat()
  // Masked text frame containing invalid JSON ("{"). Leave the peer open without replying to Close.
  peer.write(Buffer.from([0x81, 0x81, 0, 0, 0, 0, 0x7b]))
  await setImmediate()
  expect(peer.read().readUInt16BE(2)).toBe(1008)
  expect(client.readyState).toBe(WebSocket.CLOSING)
  expect(hub['missedPongs'].size).toBe(0)
  vi.advanceTimersByTime(2000)
  expect(hub['missedPongs'].size).toBe(0)
  await setImmediate()
  expect(client.readyState).toBe(WebSocket.CLOSED)
  expect(socket.destroyed).toBe(true)
  expect(hub['ws'].clients.size).toBe(0)
  expect(hub['missedPongs'].size).toBe(0)
})

it('releases listeners on a failed heartbeat without affecting a healthy peer', () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const stop = vi.fn()
  const { hub, client } = fixture({ subscribeModelOAuth: () => stop })
  const other = new HubSocket().upgrade(hub)
  client.frame({ type: 'subscribe_model_oauth', loginId: randomUUID() })
  client.ping.mockImplementationOnce((_, __, done) => done(new Error('closed')))
  hub.startHeartbeat()
  vi.advanceTimersByTime(2000)
  expect(stop).toHaveBeenCalledOnce()
  expect(client.readyState).toBe(WebSocket.CLOSED)
  expect(other.ping).toHaveBeenCalledOnce()
})

it.each(['heartbeat', 'send'])('allows exactly 1 MiB buffered and disconnects above it on %s', async path => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] })
  const { hub, client } = fixture()
  const tick = async () => {
    if (path === 'heartbeat') vi.advanceTimersByTime(2000)
    else client.frame({ type: 'ping', probeId: 'test' })
    await setImmediate()
  }
  hub.startHeartbeat()
  client.bufferedAmount = 1024 * 1024
  await tick()
  expect(client.readyState).toBe(WebSocket.OPEN)
  if (path === 'send') expect(client.sent).toEqual([{ type: 'pong', probeId: 'test' }])
  else expect(client.ping).toHaveBeenCalledOnce()
  client.bufferedAmount++
  await tick()
  expect(client.readyState).toBe(WebSocket.CLOSED)
})

it('terminates a late upgrade and ignores queued messages and notifications after disconnect', async () => {
  const { hub, client } = fixture()
  let finish!: () => void
  const late = new HubSocket().upgrade(hub, callback => { finish = callback })
  hub.notify('models_changed')
  hub.disconnectAll()
  finish()
  expect(late.readyState).toBe(WebSocket.CLOSED)
  expect(late.listenerCount('message')).toBe(0)
  hub.notify('sessions_changed')
  const closing = hub.close()
  expect(hub.close()).toBe(closing)
  await closing
  expect(client.sent).toEqual([])
  expect(client.readyState).toBe(WebSocket.CLOSED)
})

const target = { sessionId: 'session', subscriptionId: 'sub' }
const subscribe = { type: 'subscribe', ...target } as const
const empty: ConversationSnapshot = {
  seq: 0, permissionMode: 'normal', messages: [], running: null, activeContent: [], compactions: [], contextUsage: null,
}

function lease(...events: SessionSubscriptionEvent[]) {
  return { session: { subscribe: vi.fn(async function* () { yield* events }) }, release: vi.fn() }
}

it('projects snapshots and updates without system content, provider metadata, reference bodies or tool images', async () => {
  const call: ToolCall = { type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'note' },
    namespace: 'private-namespace', thoughtSignature: 'private-signature' }
  const assistant: AssistantMessage = {
    role: 'assistant', provider: 'provider', model: 'model', api: 'api', timestamp: 2, stopReason: 'toolUse',
    providerThinkingLevel: 'private-level', content: [
      { type: 'thinking', redacted: true, thinking: 'private-thought', thinkingSignature: 'private-thinking-signature' },
      { type: 'text', text: 'visible', textSignature: 'private-text-signature' }, call,
    ],
  }
  const snapshot: ConversationSnapshot = { ...empty, messages: [
    { id: 'system', message: { role: 'system', content: 'private-system', timestamp: 0 } },
    { id: 'user', message: { role: 'user', content: 'request', timestamp: 1 },
      references: [{ label: 'source', sourceSessionId: 'src', capturedThroughSeq: 1, excerpt: [],
        snapshot: { status: 'saved', path: 'private-path' } }],
      agentSource: { kind: 'report', sessionId: 'child', name: 'child', modelText: 'private-report' } },
    { id: 'assistant', message: assistant },
    { id: 'result', toolDisplay: 'preview', message: { role: 'toolResult', toolName: 'read', toolCallId: call.id,
      isError: false, timestamp: 3, content: [{ type: 'text', text: 'private-result' },
        { type: 'image', mimeType: 'image/png', data: 'private-image' }] } },
  ] }
  const source = lease({ type: 'snapshot', snapshot },
    { type: 'update', update: { seq: 1, change: { type: 'model', messageId: 'assistant',
      event: { type: 'toolcall_end', contentIndex: 2, toolCall: call } } } },
    { type: 'update', update: { seq: 2, change: { type: 'model', messageId: 'assistant',
      event: { type: 'done', reason: 'toolUse', message: assistant } } } })
  const { client } = fixture({ acquirePublic: async () => source })
  client.frame(subscribe)
  await setImmediate()
  const visibleCall = { type: 'toolCall', id: call.id, name: 'read', arguments: call.arguments }
  const content = [{ type: 'thinking', thinking: '' }, { type: 'text', text: 'visible' }, visibleCall]
  expect(client.sent).toMatchObject([
    { type: 'snapshot', ...target, snapshot: { messages: [
      { id: 'user', references: [{ label: 'source', sourceSessionId: 'src' }], agentSource: { name: 'child' } },
      { id: 'assistant', message: { content } },
      { id: 'result', message: { toolCallId: call.id, content: [{ type: 'text', text: 'preview' }] } },
    ] } },
    { type: 'update', ...target, update: { seq: 1, change: { event: { toolCall: visibleCall } } } },
    { type: 'update', ...target, update: { seq: 2, change: { event: { message: { content } } } } },
  ])
  expect(JSON.stringify(client.sent)).not.toContain('private-')
  expect(call.thoughtSignature).toBe('private-signature')
  expect(source.release).toHaveBeenCalledOnce()
})

it.each(['replace', 'unsubscribe', 'disconnect'])('releases a late lease without subscribing after %s', async action => {
  const pending = Promise.withResolvers<ReturnType<typeof lease>>()
  const old = lease({ type: 'snapshot', snapshot: empty })
  const next = lease({ type: 'snapshot', snapshot: empty })
  const acquirePublic = vi.fn<Dependencies['acquirePublic']>().mockReturnValueOnce(pending.promise).mockResolvedValue(next)
  const { client, hub } = fixture({ acquirePublic })
  client.frame(subscribe)
  await setImmediate()
  const signal = acquirePublic.mock.calls[0][1]
  expect(signal.aborted).toBe(false)
  if (action === 'replace') client.frame({ ...subscribe, sessionId: 'next', subscriptionId: 'new' })
  else if (action === 'unsubscribe') client.frame({ type: 'unsubscribe', subscriptionId: target.subscriptionId })
  else hub.disconnectAll()
  expect(signal.aborted).toBe(true)
  pending.resolve(old)
  await setImmediate()
  expect(old.release).toHaveBeenCalledOnce()
  expect(old.session.subscribe).not.toHaveBeenCalled()
  expect(client.sent).toEqual(action === 'replace'
    ? [{ type: 'snapshot', sessionId: 'next', subscriptionId: 'new', snapshot: empty }] : [])
})

it('waits for pending sends before acquiring only the latest subscription', async () => {
  const acquirePublic = vi.fn<Dependencies['acquirePublic']>().mockResolvedValue(undefined)
  const { client } = fixture({ acquirePublic })
  let resume!: () => void
  vi.spyOn(client, 'send').mockImplementationOnce((_, done) => { resume = done })
  client.frame({ type: 'ping', probeId: 'busy' })
  client.frame(subscribe)
  client.frame({ ...subscribe, sessionId: 'next', subscriptionId: 'new' })
  await setImmediate()
  expect(acquirePublic).not.toHaveBeenCalled()
  resume()
  await setImmediate()
  expect(acquirePublic).toHaveBeenCalledOnce()
  expect(acquirePublic.mock.calls[0][0]).toBe('next')
  expect(client.sent).toEqual([{ type: 'subscription_error', subscriptionId: 'new', sessionId: 'next', error: '会话已不可用' }])
})

it.each(['failure', 'read error', 'cancel'])('reports restoration progress and handles %s', async action => {
  const pending = Promise.withResolvers<undefined>()
  const { client } = fixture({ acquirePublic: async (_, __, restoring) => {
    restoring()
    return pending.promise
  } })
  client.frame(subscribe)
  await setImmediate()
  const progress = { type: 'subscription_restoring', ...target }
  expect(client.sent).toEqual([progress])
  if (action === 'cancel') client.frame({ type: 'unsubscribe', subscriptionId: target.subscriptionId })
  pending.reject(action === 'read error' ? new SessionReadError('read failed') : new Error('private'))
  await setImmediate()
  expect(client.sent).toEqual(action === 'cancel' ? [progress] : [progress, {
    type: 'subscription_error', ...target, error: action === 'read error' ? 'read failed' : '无法恢复会话，请重试。',
  }])
  expect(client.readyState).toBe(WebSocket.OPEN)
})

it('keeps independent OAuth listeners alongside a session, suppressing stale updates on unsubscribe', async () => {
  const first = randomUUID(), second = randomUUID(), expired = randomUUID()
  const listeners = new Map<string, (state: ModelLoginState) => void>()
  const stopped: string[] = []
  const release = vi.fn()
  const { hub, client } = fixture({
    acquirePublic: async () => ({ release, session: { async *subscribe(signal) {
      yield { type: 'snapshot', snapshot: empty }
      await new Promise<void>(done => signal.addEventListener('abort', () => done(), { once: true }))
    } } }),
    subscribeModelOAuth(id, listener) {
      if (id === expired) throw new Error('expired')
      listeners.set(id, listener)
      return () => { stopped.push(id); listeners.delete(id) }
    },
  })
  client.frame(subscribe)
  await setImmediate()
  for (const loginId of [first, second, expired]) client.frame({ type: 'subscribe_model_oauth', loginId })
  const state = (loginId: string): ModelLoginState => ({ loginId, providerId: 'test', status: 'waiting', version: 1 })
  listeners.get(first)!(state(first))
  client.frame({ type: 'unsubscribe_model_oauth', loginId: first })
  listeners.get(second)!(state(second))
  await setImmediate()
  expect(stopped).toEqual([first])
  expect(release).not.toHaveBeenCalled()
  expect(client.sent).toEqual([
    { type: 'snapshot', ...target, snapshot: empty },
    { type: 'model_oauth_expired', loginId: expired },
    { type: 'model_oauth_state', loginId: second, state: state(second) },
  ])
  hub.disconnectAll()
  await setImmediate()
  expect(stopped).toEqual([first, second])
  expect(release).toHaveBeenCalledOnce()
})

it.each([
  ['bad JSON', '{', false],
  ['binary', JSON.stringify(subscribe), true],
  ['invalid login', JSON.stringify({ type: 'subscribe_model_oauth', loginId: 'bad' }), false],
  ['blank id', JSON.stringify({ ...subscribe, sessionId: ' ' }), false],
  ['oversized id', JSON.stringify({ ...subscribe, subscriptionId: 'x'.repeat(129) }), false],
] as const)('rejects %s with 1008', (_, data, binary) => {
  const { client } = fixture()
  client.emit('message', Buffer.from(data), binary)
  expect(client.close).toHaveBeenCalledWith(1008, 'Invalid subscription frame')
})

it('closes with 1011 and releases the lease on an unexpected subscription failure', async () => {
  const release = vi.fn()
  const { client } = fixture({ acquirePublic: async () => ({
    release, session: { subscribe() { throw new Error('private failure') } },
  }) })
  client.frame(subscribe)
  await setImmediate()
  expect(client.close).toHaveBeenCalledWith(1011, 'Subscription unavailable')
  expect(client.sent).toEqual([])
  expect(release).toHaveBeenCalledOnce()
})

async function serverFixture(withStore = false) {
  const dir = await mkdtemp(join(tmpdir(), 'si-event-hub-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }))
  vi.spyOn(HttpServer.prototype, 'listen').mockImplementation(function (this: HttpServer) {
    queueMicrotask(() => this.emit('listening'))
    return this
  })
  vi.spyOn(HttpServer.prototype, 'address').mockReturnValue({ address: '127.0.0.1', family: 'IPv4', port: 37111 })
  const web = new WebServer({
    modelAuthPath: join(dir, 'auth.json'), modelsConfigPath: join(dir, 'models.json'),
    browserSecretPath: join(dir, 'secret.json'), globalContextDirectory: dir, skillHome: dir,
    plugins: { refreshOnStart: false }, createSession: () => lease().session,
    ...(withStore && { sessionPath: join(dir, 'sessions.sqlite') }),
  })
  cleanups.push(() => web.close())
  return web
}

it('applies shutdown, trust, authentication and path checks before a real ws upgrade', async () => {
  const web = await serverFixture()
  const { url } = await web.start()
  const server = web['server']!
  const host = new URL(url).host
  const cookie = web['auth']!.issue(host).split(';')[0]
  const handshake = (path: string, headers: Record<string, string>) => {
    const [socket, peer] = duplexPair()
    const req = { method: 'GET', url: path, headers: {
      host, upgrade: 'websocket', 'sec-websocket-version': '13',
      'sec-websocket-key': Buffer.alloc(16).toString('base64'), ...headers,
    } }
    server.emit('upgrade', req, socket, Buffer.alloc(0))
    return peer.read().toString()
  }
  expect(handshake('/wrong', { origin: 'http://untrusted' })).toMatch(/^HTTP\/1.1 403 /)
  expect(handshake('/wrong', {})).toMatch(/^HTTP\/1.1 401 /)
  expect(handshake('/wrong', { cookie })).toMatch(/^HTTP\/1.1 404 /)
  expect(handshake('/api/events', { cookie })).toMatch(/^HTTP\/1.1 101 /)
  const closing = web.close()
  expect(handshake('/wrong', {})).toMatch(/^HTTP\/1.1 503 /)
  await closing
})

it('isolates connections, notifications and heartbeat across start, repeated close and restart', async () => {
  const web = await serverFixture()
  await web.start()
  const first = web['eventHub']!
  const old = new HubSocket().upgrade(first)
  const timer = first['heartbeat']!
  expect(timer.hasRef()).toBe(false)
  const closing = web.close()
  expect(web.close()).toBe(closing)
  await closing
  expect(old.readyState).toBe(WebSocket.CLOSED)
  expect(first['heartbeat']).toBeUndefined()
  await web.start()
  const second = web['eventHub']!
  expect(second).not.toBe(first)
  expect(second['heartbeat']).toBeDefined()
  const current = new HubSocket().upgrade(second)
  first.notify('models_changed')
  web['notify']('sessions_changed')
  current.frame({ type: 'ping', probeId: 'restarted' })
  await setImmediate()
  expect(current.sent).toEqual([{ type: 'sessions_changed' }, { type: 'pong', probeId: 'restarted' }])
  expect(old.sent).toEqual([])
})

it('cancels startup before the browser secret is ready', async () => {
  const web = await serverFixture()
  const attempt = web.start()
  const closing = web.close()
  await expect(attempt).rejects.toThrow('服务启动已取消')
  await closing
  expect(HttpServer.prototype.listen).not.toHaveBeenCalled()
  expect(web['eventHub']).toBeUndefined()
})

it('cancels model initialization before listening, releases the store and allows a restart', async () => {
  const web = await serverFixture(true)
  const started = Promise.withResolvers<void>()
  const initialized = Promise.withResolvers<void>()
  vi.spyOn(web['modelSettings'], 'initialize').mockImplementationOnce(() => {
    started.resolve()
    return initialized.promise
  })
  const attempt = web.start()
  await started.promise
  const closeStore = vi.spyOn(web['store']!, 'close')
  await web.close()
  initialized.resolve()
  await expect(attempt).rejects.toThrow('服务启动已取消')
  expect(HttpServer.prototype.listen).not.toHaveBeenCalled()
  expect(web['eventHub']).toBeUndefined()
  expect(web['server']).toBeUndefined()
  expect(web['schedules']).toBeUndefined()
  expect(web['store']).toBeUndefined()
  expect(closeStore).toHaveBeenCalledOnce()
  await expect(web.start()).resolves.toMatchObject({ url: 'http://127.0.0.1:37111' })
  expect(HttpServer.prototype.listen).toHaveBeenCalledOnce()
})

it('closes a listener that becomes ready after shutdown detached the server', async () => {
  const web = await serverFixture()
  const listening = Promise.withResolvers<HttpServer>()
  vi.mocked(HttpServer.prototype.listen).mockImplementationOnce(function (this: HttpServer) {
    listening.resolve(this)
    return this
  })
  const attempt = web.start()
  const server = await listening.promise
  await web.close()
  Object.defineProperty(server, 'listening', { value: true })
  const close = vi.spyOn(server, 'close').mockImplementation(done => { done?.(); return server })
  server.emit('listening')
  await expect(attempt).rejects.toThrow('服务启动已取消')
  expect(close).toHaveBeenCalledOnce()
})

it('cancels startup while close is still waiting for the scheduler to stop', async () => {
  const web = await serverFixture(true)
  const started = Promise.withResolvers<void>()
  const watcher = Promise.withResolvers<() => void>()
  const stopWatching = vi.fn()
  vi.spyOn(web['modelSettings'], 'start').mockImplementationOnce(() => {
    started.resolve()
    return watcher.promise
  })
  const heartbeat = vi.spyOn(EventHub.prototype, 'startHeartbeat')
  const schedule = vi.spyOn(ScheduleRunner.prototype, 'start').mockResolvedValue(undefined)
  const attempt = web.start()
  await started.promise
  const recover = vi.spyOn(web['sessions'], 'recoverGoals')
  const stopping = Promise.withResolvers<void>()
  web['scheduleRunner'] = { stop: () => stopping.promise } as ScheduleRunner
  const closing = web.close()
  watcher.resolve(stopWatching)
  await Promise.resolve()
  stopping.resolve()
  await expect(attempt).rejects.toThrow('服务启动已取消')
  await expect(closing).resolves.toBeUndefined()
  expect(stopWatching).toHaveBeenCalledOnce()
  expect(heartbeat).not.toHaveBeenCalled()
  expect(recover).not.toHaveBeenCalled()
  expect(schedule).not.toHaveBeenCalled()
  expect(web['eventHub']).toBeUndefined()
})

it('stops a late settings watcher without starting a heartbeat or closing the restarted server', async () => {
  const web = await serverFixture()
  const started = Promise.withResolvers<void>()
  const watcher = Promise.withResolvers<() => void>()
  const stopWatching = vi.fn()
  vi.spyOn(web['modelSettings'], 'start').mockImplementationOnce(() => {
    started.resolve()
    return watcher.promise
  })
  const heartbeat = vi.spyOn(EventHub.prototype, 'startHeartbeat')
  const attempt = web.start()
  await started.promise
  await web.close()
  await web.start()
  const current = web['eventHub']
  watcher.resolve(stopWatching)
  await expect(attempt).rejects.toThrow('服务启动已取消')
  expect(stopWatching).toHaveBeenCalledOnce()
  expect(heartbeat).toHaveBeenCalledOnce()
  expect(web['eventHub']).toBe(current)
  expect(current).toBeDefined()
  await web.close()
  expect(stopWatching).toHaveBeenCalledOnce()
})
