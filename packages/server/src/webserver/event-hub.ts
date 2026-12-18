import { WebSocket, WebSocketServer } from 'ws'
import { SessionReadError, type ConversationMessage, type SessionSubscriptionEvent } from '@agent-learning/coding-agent'
import type { AssistantMessage, ToolCall } from '@agent-learning/model'
import type { ModelOAuth } from './model-oauth.js'
import type { ClientFrame, ConversationMessage as BrowserMessage, ServerFrame } from './protocol.js'
import { validId, uuid } from './request-validation.js'

type EventHubDependencies = {
  acquirePublic(sessionId: string, signal: AbortSignal, restoring: () => void): Promise<{
    session: { subscribe(signal: AbortSignal): AsyncIterable<SessionSubscriptionEvent> }
    release(): void
  } | undefined>
  subscribeModelOAuth: ModelOAuth['subscribe']
}

type Upgrade = Parameters<WebSocketServer['handleUpgrade']>
export type Notification = Exclude<ServerFrame, { subscriptionId: string } | { loginId: string } | { type: 'pong' }>['type']

const maxBufferedBytes = 1024 * 1024

function visibleToolCall({ thoughtSignature: _signature, namespace: _namespace, ...call }: ToolCall): ToolCall {
  return call
}

function visibleAssistant({ providerThinkingLevel: _effort, ...message }: AssistantMessage): AssistantMessage {
  return { ...message, content: message.content.map(block => {
    if (block.type === 'toolCall') return visibleToolCall(block)
    if (block.type === 'thinking') return { type: 'thinking', thinking: block.redacted ? '' : block.thinking }
    return { type: 'text', text: block.text }
  }) }
}

function browserMessage({ message, skillInvocation, references, toolDisplay, agentSource, ...stored }: ConversationMessage): BrowserMessage {
  const source = agentSource && { kind: agentSource.kind, sessionId: agentSource.sessionId, name: agentSource.name }
  const entry = { ...stored, ...(source && { agentSource: source }),
    ...(references && { references: references.map(({ sourceSessionId, label }) => ({ sourceSessionId, label })) }) }
  if (skillInvocation) {
    const { name, source, status } = skillInvocation
    return { ...entry, message, skillInvocation: status === 'loaded'
      ? { name, source, status } : { name, source, status, reason: skillInvocation.reason } }
  }
  if (message.role === 'assistant') return { ...entry, message: visibleAssistant(message) }
  if (message.role !== 'toolResult' || toolDisplay === undefined && !message.content.some(block => block.type === 'image')) return { ...entry, message }
  const content = message.content.flatMap((block, index) => block.type === 'text'
    ? [index === 0 && toolDisplay !== undefined ? { ...block, text: toolDisplay } : block] : [])
  return { ...entry, message: { ...message, content } }
}

type BrowserEvent = Omit<Extract<ServerFrame, { type: 'snapshot' }>, 'sessionId' | 'subscriptionId'>
  | Omit<Extract<ServerFrame, { type: 'update' }>, 'sessionId' | 'subscriptionId'>

function browserEvent(event: SessionSubscriptionEvent): BrowserEvent {
  if (event.type === 'snapshot') {
    return { ...event, snapshot: { ...event.snapshot,
      messages: event.snapshot.messages.filter(entry => entry.message.role !== 'system').map(browserMessage) } }
  }
  const { change } = event.update
  if (change.type === 'accepted') {
    return { ...event, update: { ...event.update, change: { ...change, user: browserMessage(change.user), ...(change.steering && { steering: change.steering.map(browserMessage) }) } } }
  }
  if (change.type === 'task') {
    return { ...event, update: { ...event.update, change: change.message
      ? { ...change, message: browserMessage(change.message) } : change } }
  }
  if (change.type === 'goal') {
    return { ...event, update: { ...event.update, change: change.conclusion
      ? { ...change, conclusion: browserMessage(change.conclusion) } : change } }
  }
  if (change.type !== 'model') return { ...event, update: { ...event.update, change } }
  const frame = change.event
  const visible = frame.type === 'done' || frame.type === 'replace' ? { ...frame, message: visibleAssistant(frame.message) }
    : frame.type === 'error' ? { ...frame, error: visibleAssistant(frame.error) }
    : frame.type === 'toolcall_end' ? { ...frame, toolCall: visibleToolCall(frame.toolCall) } : frame
  return { ...event, update: { ...event.update, change: { ...change, event: visible } } }
}

function validFrame(value: unknown): value is ClientFrame {
  if (!value || typeof value !== 'object') return false
  const frame = value as Partial<ClientFrame>
  switch (frame.type) {
    case 'ping': return validId(frame.probeId)
    case 'subscribe': return validId(frame.subscriptionId) && validId(frame.sessionId)
    case 'unsubscribe': return validId(frame.subscriptionId)
    case 'subscribe_model_oauth':
    case 'unsubscribe_model_oauth': return typeof frame.loginId === 'string' && uuid.test(frame.loginId)
    default: return false
  }
}

export class EventHub {
  private readonly ws = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })
  private heartbeat?: ReturnType<typeof setInterval>
  private disconnected = false
  private closing?: Promise<void>
  private readonly disposers = new Map<WebSocket, () => void>()
  private readonly missedPongs = new Map<WebSocket, number>()
  private readonly sends = new Map<WebSocket, Promise<void>>()
  private readonly notifications = new Map<WebSocket, Set<Notification>>()

  constructor(private readonly dependencies: EventHubDependencies) {}

  upgrade(req: Upgrade[0], socket: Upgrade[1], head: Upgrade[2]) {
    if (this.disconnected) { socket.destroy(); return }
    this.ws.handleUpgrade(req, socket, head, client => {
      if (this.disconnected) { client.terminate(); return }
      this.connect(client)
    })
  }

  startHeartbeat() {
    if (this.disconnected || this.heartbeat) return
    this.heartbeat = setInterval(() => {
      // A peer may still be waiting for a Close reply after subscription cleanup.
      for (const client of this.ws.clients) {
        const missed = this.missedPongs.get(client) ?? 0
        if (missed >= 2 || client.bufferedAmount > maxBufferedBytes) {
          this.disposers.get(client)?.()
          client.terminate()
          continue
        }
        if (this.disposers.has(client)) this.missedPongs.set(client, missed + 1)
        client.ping(undefined, undefined, error => { if (error) { this.disposers.get(client)?.(); client.terminate() } })
      }
    }, 2000)
    this.heartbeat.unref()
  }

  private send(client: WebSocket, frame: ServerFrame, signal?: AbortSignal): Promise<void> {
    if (!this.disposers.has(client)) return Promise.resolve()
    const pending = (this.sends.get(client) ?? Promise.resolve()).then(() => new Promise<void>((done, reject) => {
      if (signal?.aborted || !this.disposers.has(client)) { done(); return }
      if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > maxBufferedBytes) { reject(new Error('Connection unavailable')); return }
      if (frame.type !== 'pong' && !('subscriptionId' in frame) && !('loginId' in frame)) {
        const notifications = this.notifications.get(client)
        notifications?.delete(frame.type)
        if (!notifications?.size) this.notifications.delete(client)
      }
      client.send(JSON.stringify(frame), error => error ? reject(error) : done())
    }))
    this.sends.set(client, pending)
    return pending
  }

  notify(type: Notification) {
    if (this.disconnected) return
    for (const client of this.disposers.keys()) {
      const pending = this.notifications.get(client) ?? new Set()
      if (pending.has(type)) continue
      pending.add(type)
      this.notifications.set(client, pending)
      // Notifications only request a refresh; coalesce each kind while a frame is pending.
      void this.send(client, { type }).catch(() => { this.disposers.get(client)?.(); client.terminate() })
    }
  }

  private connect(client: WebSocket) {
    let current: { id: string; controller: AbortController } | undefined
    const cancel = () => { current?.controller.abort(); current = undefined }
    const logins = new Map<string, { controller: AbortController; stop(): void }>()
    const cancelLogin = (id: string) => {
      const item = logins.get(id)
      item?.controller.abort()
      item?.stop()
      logins.delete(id)
    }
    const cleanup = () => {
      cancel()
      for (const id of logins.keys()) cancelLogin(id)
      this.disposers.delete(client)
      this.missedPongs.delete(client)
      this.sends.delete(client)
      this.notifications.delete(client)
    }
    this.disposers.set(client, cleanup)
    this.missedPongs.set(client, 0)
    client.on('pong', () => { if (this.disposers.has(client)) this.missedPongs.set(client, 0) })
    client.on('close', cleanup)
    client.on('error', () => { cleanup(); client.terminate() })
    client.on('message', (data, binary) => {
      if (!this.disposers.has(client) || client.readyState !== WebSocket.OPEN) return
      let frame: unknown
      try {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8')
        frame = binary ? undefined : JSON.parse(text)
      } catch { frame = undefined }
      if (!validFrame(frame)) { cleanup(); client.close(1008, 'Invalid subscription frame'); return }
      if (frame.type === 'ping') {
        void this.send(client, { type: 'pong', probeId: frame.probeId }).catch(() => { cleanup(); client.terminate() })
        return
      }
      if (frame.type === 'unsubscribe') {
        if (current?.id === frame.subscriptionId) cancel()
        return
      }
      if (frame.type === 'unsubscribe_model_oauth') {
        cancelLogin(frame.loginId)
        return
      }
      if (frame.type === 'subscribe_model_oauth') {
        const { loginId } = frame
        cancelLogin(loginId)
        const controller = new AbortController()
        try {
          const stop = this.dependencies.subscribeModelOAuth(loginId, state => {
            void this.send(client, { type: 'model_oauth_state', loginId, state }, controller.signal)
              .catch(() => { cleanup(); client.terminate() })
          })
          logins.set(loginId, { controller, stop })
        } catch {
          void this.send(client, { type: 'model_oauth_expired', loginId }).catch(() => { cleanup(); client.terminate() })
        }
        return
      }
      cancel()
      const subscription = current = { id: frame.subscriptionId, controller: new AbortController() }
      const { sessionId } = frame
      const signal = subscription.controller.signal
      const send = async (event: BrowserEvent | { type: 'subscription_error'; error: string } | { type: 'subscription_restoring' }) => {
        try { await this.send(client, { ...event, sessionId, subscriptionId: subscription.id }, signal) }
        catch { cleanup(); client.terminate() }
      }
      void (async () => {
        let releaseLease: (() => void) | undefined
        let restoring = false
        try {
          await this.sends.get(client)
          if (signal.aborted) return
          const lease = await this.dependencies.acquirePublic(sessionId, signal, () => {
            restoring = true
            void send({ type: 'subscription_restoring' })
          })
          if (!lease) { await send({ type: 'subscription_error', error: '会话已不可用' }); return }
          let released = false
          releaseLease = () => {
            if (released) return
            released = true
            lease.release()
          }
          if (signal.aborted) return
          signal.addEventListener('abort', releaseLease, { once: true })
          for await (const event of lease.session.subscribe(signal)) {
            if (signal.aborted) break
            await send(browserEvent(event))
          }
        } catch (error) {
          if (!signal.aborted && error instanceof SessionReadError) await send({ type: 'subscription_error', error: error.message })
          else if (!signal.aborted && restoring && !releaseLease) await send({ type: 'subscription_error', error: '无法恢复会话，请重试。' })
          else if (!signal.aborted) { cleanup(); client.close(1011, 'Subscription unavailable') }
        } finally {
          if (releaseLease) {
            signal.removeEventListener('abort', releaseLease)
            releaseLease()
          }
        }
      })()
    })
  }

  disconnectAll() {
    if (this.disconnected) return
    this.disconnected = true
    clearInterval(this.heartbeat)
    this.heartbeat = undefined
    for (const cleanup of this.disposers.values()) cleanup()
    for (const client of this.ws.clients) client.terminate()
    this.disposers.clear()
    this.missedPongs.clear()
    this.sends.clear()
    this.notifications.clear()
  }

  close(): Promise<void> {
    this.disconnectAll()
    return this.closing ??= new Promise<void>(done => this.ws.close(() => done()))
  }
}
