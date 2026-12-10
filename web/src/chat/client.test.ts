import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { abortMessage, deleteApiKey, getMcpServers, getModels, saveApiKey, saveModelSelection, submitMessage, subscribe } from './client'
import { i18n } from '../i18n/copy'
import type { ChatState, Subscription } from './state'

class Socket extends EventTarget {
  static instances: Socket[] = []
  readyState = 0
  sent: { type: string; subscriptionId?: string; sessionId?: string; probeId?: string }[] = []
  constructor(readonly url: string) { super(); Socket.instances.push(this) }
  send(text: string) { this.sent.push(JSON.parse(text)) }
  open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
  frame(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
  close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
  error() { this.dispatchEvent(new Event('error')) }
  get id() { return this.sent.filter(frame => frame.type === 'subscribe').at(-1)!.subscriptionId }
}

const sessionId = 'session-a'

it('localizes model selection and submission errors in English without the backend Chinese detail', async () => {
  try {
    await i18n.changeLanguage('en')
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ errorCode: 'model_selection_invalid', error: '无效模型' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ errorCode: 'model_reselection_required', error: '请重新选择' }, { status: 400 }))
      .mockResolvedValueOnce(Response.json({ errorCode: 'model_image_unsupported', error: '模型不支持图片' }, { status: 400 }))
    vi.stubGlobal('fetch', fetch)
    const selection = { provider: 'deepseek', modelId: 'deepseek-flash' }
    await expect(saveModelSelection(selection)).rejects.toMatchObject({ message: 'Choose a valid model and reasoning level.' })
    const request = { ...selection, sessionId, clientMessageId: 'client-message', text: 'Hello' }
    await expect(submitMessage(request)).rejects.toMatchObject({ message: 'The selected model or reasoning level is no longer available. Choose another model or level.' })
    await expect(submitMessage({ ...request, attachmentIds: ['fixture-image'] }))
      .rejects.toMatchObject({ message: 'The selected model does not support images. Remove the images or choose another model.' })
  } finally { await i18n.changeLanguage('zh-CN') }
})
const empty = { seq: 0, permissionMode: 'normal' as const, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] }

it.each([true, false])('abort validates the target and handled=%s with same-origin credentials', async handled => {
  const fetcher = vi.fn(async () => Response.json({ sessionId, runId: 'user-1', handled }))
  vi.stubGlobal('fetch', fetcher)
  expect(await abortMessage({ sessionId, runId: 'user-1' })).toEqual({ sessionId, runId: 'user-1', handled })
  expect(fetcher).toHaveBeenCalledWith('/api/abort', expect.objectContaining({ method: 'POST', credentials: 'same-origin', body: JSON.stringify({ sessionId, runId: 'user-1' }) }))
})

it.each([
  [200, { sessionId: 'other', runId: 'user-1', handled: true }],
  [200, { sessionId, runId: 'wrong', handled: true }], [200, { sessionId, runId: 'user-1', handled: 'true' }],
  [202, { sessionId, runId: 'user-1', handled: true }], [500, { error: '服务不可用' }], [401, null], [403, null],
] as const)('abort rejects invalid or unsuccessful receipt %s %j', async (status, body) => {
  vi.stubGlobal('fetch', async () => Response.json(body, { status }))
  await expect(abortMessage({ sessionId, runId: 'user-1' })).rejects.toThrow()
})
it('accepts the recovering MCP view with its enabled flag and retained tools', async () => {
  const server = {
    id: 'provider', name: 'Provider', url: 'https://example.test/mcp', enabled: true,
    authMode: 'token', hasCredential: true, status: 'recovering', tools: [{ name: 'mcp__provider__lookup' }],
  }
  vi.stubGlobal('fetch', async () => Response.json({ servers: [server] }))
  await expect(getMcpServers()).resolves.toEqual([server])
})

let online = true
let states: ChatState[]
let stop: Subscription | undefined
const current = () => states.at(-1)!
const socket = () => Socket.instances.at(-1)!
const snapshot = (ws = socket(), seq = 0) => ws.frame({ type: 'snapshot', sessionId, subscriptionId: ws.id, snapshot: { ...empty, seq } })

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal('WebSocket', Socket)
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  vi.spyOn(Math, 'random').mockReturnValue(0)
  online = true
  states = []
  Socket.instances = []
})
afterEach(() => { stop?.(); stop = undefined; vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllGlobals() })
function start() { stop = subscribe(state => { states.push(state) }); stop.setSession(sessionId) }

describe('browser subscription', () => {
  it('切换会话后同时校验会话和订阅编号，忽略 A 的迟到更新', () => {
    start(); socket().open(); snapshot()
    const ws = socket()
    const previous = ws.id
    stop!.setSession('session-b')
    expect(ws.id).not.toBe(previous)
    expect(current()).toMatchObject({ sessionId: 'session-b', connection: 'awaitingSnapshot', snapshot: null })
    ws.frame({ type: 'snapshot', sessionId: 'session-b', subscriptionId: ws.id, snapshot: empty })
    ws.frame({ type: 'update', sessionId, subscriptionId: previous, update: { seq: 1, change: { type: 'task', running: null } } })
    ws.frame({ type: 'update', sessionId, subscriptionId: ws.id, update: { seq: 1, change: { type: 'task', running: null } } })
    expect(current().snapshot?.seq).toBe(0)
    ws.frame({ type: 'update', sessionId: 'session-b', subscriptionId: ws.id, update: { seq: 1, change: { type: 'task', running: null } } })
    expect(current().snapshot?.seq).toBe(1)
  })

  it('会话不存在时保持原连接，继续打开其他会话', () => {
    start(); socket().open()
    const ws = socket()
    ws.frame({ type: 'subscription_error', sessionId, subscriptionId: ws.id, error: '会话不存在' })
    expect(current()).toMatchObject({ sessionId, snapshot: null, error: '会话不存在' })
    stop!.setSession('session-b')
    ws.frame({ type: 'snapshot', sessionId: 'session-b', subscriptionId: ws.id, snapshot: empty })
    expect(current()).toMatchObject({ sessionId: 'session-b', connection: 'ready', snapshot: empty, error: null })
    expect(Socket.instances).toEqual([ws])
  })

  it.each([true, false])('waits on the original subscription during session restoration (offline=%s)', offline => {
    start(); socket().open()
    const ws = socket()
    if (offline) {
      snapshot(ws)
      online = false; window.dispatchEvent(new Event('offline'))
      expect(ws.sent.at(-1)?.type).toBe('ping')
      stop!.requestSnapshot?.()
    }
    const subscriptionId = ws.id
    ws.frame({ type: 'subscription_restoring', sessionId, subscriptionId })
    vi.advanceTimersByTime(30_000)
    expect(Socket.instances).toEqual([ws])
    expect(ws.id).toBe(subscriptionId)
    expect(current()).toMatchObject({ connection: 'awaitingSnapshot', connectionNotice: 'chat.restoring', slow: false })
    snapshot()
    expect(current()).toMatchObject({ connection: 'ready', snapshot: empty, connectionNotice: undefined })
  })

  it('握手后仍等待当前编号的有效快照，旧编号和不完整快照不能使页面就绪', () => {
    start()
    expect(current().connection).toBe('connecting')
    expect(socket().url).toBe('ws://localhost:3000/api/events')
    socket().open()
    expect(current().connection).toBe('awaitingSnapshot')
    socket().frame({ type: 'snapshot', sessionId, subscriptionId: 'old', snapshot: empty })
    socket().frame({ type: 'snapshot', sessionId, subscriptionId: socket().id, snapshot: { seq: 0 } })
    expect(current().connection).toBe('awaitingSnapshot')
    snapshot()
    expect(current()).toMatchObject({ connection: 'ready', snapshot: empty, slow: false, error: null })
    vi.advanceTimersByTime(30_000)
    expect(Socket.instances).toHaveLength(1)
  })

  it('忽略重复序号，跳号后换订阅编号并隔离旧帧', () => {
    start(); socket().open(); snapshot()
    const ws = socket()
    const old = ws.id
    const accepted = { type: 'accepted', user: { id: 'user-1', message: { role: 'user', content: 'hello', timestamp: 1 } }, running: { kind: 'task' as const, runId: 'user-1', assistantMessageId: 'assistant-1', phase: 'model', activeTools: [] } }
    ws.frame({ type: 'update', sessionId, subscriptionId: old, update: { seq: 1, change: accepted } })
    ws.frame({ type: 'update', sessionId, subscriptionId: old, update: { seq: 1, change: accepted } })
    expect(current().snapshot?.messages).toHaveLength(1)
    expect(current().snapshot?.seq).toBe(1)
    ws.frame({ type: 'update', sessionId, subscriptionId: old, update: { seq: 3, change: accepted } })
    expect(ws.id).not.toBe(old)
    expect(current().connection).toBe('awaitingSnapshot')
    ws.frame({ type: 'snapshot', sessionId, subscriptionId: old, snapshot: empty })
    expect(current().connection).toBe('awaitingSnapshot')
    snapshot(ws, 3)
    expect(current().connection).toBe('ready')
    expect(current().snapshot?.seq).toBe(3)
  })

  it('3 秒提示慢连接，15 秒截止并在半基数等待后重新连接', () => {
    start()
    vi.advanceTimersByTime(2999)
    expect(current().slow).toBe(false)
    vi.advanceTimersByTime(1)
    expect(current().slow).toBe(true)
    vi.advanceTimersByTime(12_000)
    expect(current().connection).toBe('disconnected')
    expect(socket().readyState).toBe(3)
    vi.advanceTimersByTime(249)
    expect(Socket.instances).toHaveLength(1)
    vi.advanceTimersByTime(1)
    expect(Socket.instances).toHaveLength(2)
    expect(current()).toMatchObject({ connection: 'connecting', slow: false })
  })

  it('慢握手完成后继续显示慢提示，15 秒截止不从握手重新计时', () => {
    start()
    vi.advanceTimersByTime(4000)
    socket().open()
    expect(current()).toMatchObject({ connection: 'awaitingSnapshot', slow: true })
    vi.advanceTimersByTime(11_000)
    expect(current().connection).toBe('disconnected')
  })

  it('失败退避翻倍、在 10 秒封顶，并在快照就绪后重置', () => {
    vi.mocked(Math.random).mockReturnValue(1)
    start()
    for (const delay of [500, 1000, 2000, 4000, 8000, 10000, 10000]) {
      const count = Socket.instances.length
      socket().error()
      vi.advanceTimersByTime(delay - 1)
      expect(Socket.instances).toHaveLength(count)
      vi.advanceTimersByTime(1)
      expect(Socket.instances).toHaveLength(count + 1)
    }
    socket().open(); snapshot(); socket().close()
    const count = Socket.instances.length
    vi.advanceTimersByTime(500)
    expect(Socket.instances).toHaveLength(count + 1)
  })

  it('浏览器报告离线后探测原连接，收到回应和后续更新时保持原订阅', () => {
    start(); socket().open(); snapshot()
    const ws = socket()
    const id = ws.id
    online = false; window.dispatchEvent(new Event('offline'))
    const sent = ws.sent.at(-1)!
    expect(sent).toEqual({ type: 'ping', probeId: expect.any(String) })
    expect(current()).toMatchObject({ connection: 'ready', snapshot: empty })
    ws.frame({ type: 'pong', probeId: sent.probeId })
    ws.frame({ type: 'update', sessionId, subscriptionId: id, update: { seq: 1, change: { type: 'task', running: null } } })
    vi.advanceTimersByTime(60_000)
    expect(current()).toMatchObject({ connection: 'ready', snapshot: { seq: 1 } })
    online = true; window.dispatchEvent(new Event('online'))
    expect(Socket.instances).toEqual([ws])
    expect(ws.id).toBe(id)
  })

  it('离线后原连接未回应才暂停；恢复提示等当前会话的有效快照才消失', () => {
    start(); socket().open(); snapshot()
    const old = socket()
    online = false; window.dispatchEvent(new Event('offline'))
    old.frame({ type: 'pong', probeId: 'other' })
    vi.advanceTimersByTime(14_999)
    expect(current()).toMatchObject({ connection: 'ready', snapshot: empty })
    vi.advanceTimersByTime(1)
    expect(current()).toMatchObject({ connection: 'disconnected', snapshot: empty, connectionNotice: 'chat.offline' })
    expect(old.readyState).toBe(3)
    vi.advanceTimersByTime(60_000)
    expect(Socket.instances).toHaveLength(1)
    online = true; window.dispatchEvent(new Event('online'))
    expect(Socket.instances).toHaveLength(2)
    expect(current()).toMatchObject({ connection: 'connecting', connectionNotice: 'chat.disconnected' })
    const next = socket(); next.open()
    expect(current()).toMatchObject({ connection: 'awaitingSnapshot', snapshot: empty, connectionNotice: 'chat.disconnected' })
    snapshot(next, 4)
    expect(current()).toMatchObject({ connection: 'ready', snapshot: { seq: 4 } })
    expect(current().connectionNotice).toBeUndefined()
  })

  it('原连接尚未答复离线探测就恢复联网时，立即验证它是否已恢复', () => {
    start(); socket().open(); snapshot()
    const ws = socket()
    online = false; window.dispatchEvent(new Event('offline'))
    const offlineProbe = ws.sent.at(-1)!.probeId
    vi.advanceTimersByTime(5000)
    online = true; window.dispatchEvent(new Event('online'))
    const onlineProbe = ws.sent.at(-1)!.probeId
    expect(onlineProbe).not.toBe(offlineProbe)
    ws.frame({ type: 'pong', probeId: onlineProbe })
    vi.advanceTimersByTime(30_000)
    expect(Socket.instances).toEqual([ws])
    expect(current()).toMatchObject({ connection: 'ready', snapshot: empty })
  })

  it('离线中发生连接失败，暂停尝试；上线立即重连并忽略旧连接的晚到事件', () => {
    start()
    const old = socket()
    online = false; window.dispatchEvent(new Event('offline'))
    expect(current().connection).toBe('connecting')
    old.error()
    expect(current()).toMatchObject({ connection: 'disconnected', connectionNotice: 'chat.offline' })
    vi.advanceTimersByTime(60_000)
    expect(Socket.instances).toHaveLength(1)
    online = true; window.dispatchEvent(new Event('online'))
    expect(Socket.instances).toHaveLength(2)
    const next = socket()
    next.open(); snapshot(next)
    old.open(); old.error(); old.close()
    old.frame({ type: 'snapshot', sessionId, subscriptionId: next.id, snapshot: { ...empty, seq: 9 } })
    expect(current().snapshot?.seq).toBe(0)
    expect(current().connection).toBe('ready')
  })

  it('等待重连时收到离线通知，保留这次试连并读回仍可达的原会话', () => {
    start(); socket().open(); snapshot()
    socket().close()
    online = false; window.dispatchEvent(new Event('offline'))
    vi.advanceTimersByTime(249)
    expect(Socket.instances).toHaveLength(1)
    expect(current().connectionNotice).toBe('chat.disconnected')
    vi.advanceTimersByTime(1)
    expect(Socket.instances).toHaveLength(2)
    socket().open(); snapshot(socket(), 4)
    expect(current()).toMatchObject({ sessionId, connection: 'ready', snapshot: { seq: 4 } })
    expect(current().connectionNotice).toBeUndefined()
  })

  it('手动重连立即开始并取消原重试定时器，恢复后仍订阅原会话', () => {
    start(); socket().open(); snapshot()
    socket().close()
    expect(current().connection).toBe('disconnected')
    stop!.reconnect?.()
    stop!.reconnect?.()
    expect(current().connection).toBe('connecting')
    expect(Socket.instances).toHaveLength(2)
    socket().open(); snapshot(socket(), 4)
    vi.advanceTimersByTime(1000)
    expect(Socket.instances).toHaveLength(2)
    expect(current()).toMatchObject({ sessionId, connection: 'ready', snapshot: { seq: 4 } })
  })

  it.each([
    ['失败', () => socket().error()],
    ['超时', () => { socket().open(); vi.advanceTimersByTime(15_000) }],
  ] as const)('等待重连时转为离线，试连%s后才暂停', (_outcome, endAttempt) => {
    start(); socket().error()
    online = false; window.dispatchEvent(new Event('offline'))
    vi.advanceTimersByTime(250)
    expect(Socket.instances).toHaveLength(2)
    expect(current().connection).toBe('connecting')
    endAttempt()
    expect(current().connectionNotice).toBe('chat.offline')
    vi.advanceTimersByTime(60_000)
    expect(Socket.instances).toHaveLength(2)
    online = true; window.dispatchEvent(new Event('online'))
    expect(Socket.instances).toHaveLength(3)
  })

  it('取消会发送所属 unsubscribe、清理计时与监听，重复挂载各自独立', () => {
    start(); socket().open(); snapshot()
    const old = socket()
    const id = old.id
    const count = states.length
    stop!(); stop!(); stop = undefined
    expect(old.sent.at(-1)).toEqual({ type: 'unsubscribe', subscriptionId: id })
    old.error(); window.dispatchEvent(new Event('online')); vi.advanceTimersByTime(30_000)
    expect(states).toHaveLength(count)
    expect(Socket.instances).toHaveLength(1)
    start(); socket().open(); snapshot()
    expect(current().connection).toBe('ready')
    expect(socket().id).not.toBe(id)
  })

  it('不把无法区分原因的 WS 异常报告为授权 401', () => {
    start(); socket().error()
    expect(current().connectionNotice).toBe('chat.disconnected')
    expect(current().error).toBeNull()
  })

  it('初始离线也尝试连接，畸形 JSON 不中断后续有效快照', () => {
    online = false; start()
    expect(Socket.instances).toHaveLength(1)
    socket().open()
    socket().dispatchEvent(new MessageEvent('message', { data: '{' }))
    expect(current().connection).toBe('awaitingSnapshot')
    snapshot()
    expect(current().connection).toBe('ready')
  })

  it('初始离线且无打开会话时，握手后仍等服务端回应', () => {
    online = false
    stop = subscribe(state => states.push(state))
    socket().open()
    expect(current().connection).toBe('connecting')
    const sent = socket().sent.at(-1)!
    expect(sent).toEqual({ type: 'ping', probeId: expect.any(String) })
    socket().frame({ type: 'pong', probeId: sent.probeId })
    expect(current().connection).toBe('ready')
    vi.advanceTimersByTime(60_000)
    expect(Socket.instances).toHaveLength(1)
  })

  it('离线中离开尚未收到快照的会话，仍要等服务端回应', () => {
    online = false; start(); socket().open()
    stop!.setSession(null)
    expect(current()).toMatchObject({ sessionId: null, connection: 'connecting' })
    const sent = socket().sent.at(-1)!
    expect(sent).toEqual({ type: 'ping', probeId: expect.any(String) })
    socket().frame({ type: 'pong', probeId: sent.probeId })
    expect(current()).toMatchObject({ sessionId: null, connection: 'ready' })
  })

  it('初始离线试连尚未握手就恢复联网，立即发起新的连接', () => {
    online = false; start()
    const old = socket()
    online = true; window.dispatchEvent(new Event('online'))
    expect(old.readyState).toBe(3)
    expect(Socket.instances).toHaveLength(2)
    socket().open(); snapshot()
    expect(current()).toMatchObject({ sessionId, connection: 'ready' })
  })

  it('初始离线且握手后没有会话快照，超时后暂停重连', () => {
    online = false; start(); socket().open()
    vi.advanceTimersByTime(15_000)
    expect(current()).toMatchObject({ connection: 'disconnected', connectionNotice: 'chat.offline' })
    vi.advanceTimersByTime(60_000)
    expect(Socket.instances).toHaveLength(1)
  })
})


describe('model configuration client', () => {
  const missing = { configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'missing' } }] }
  it('同源查询、保存和删除，仅保存发送本次输入', async () => {
    const fetch = vi.fn().mockResolvedValue({ ok: true, json: async () => missing })
    vi.stubGlobal('fetch', fetch)
    await expect(getModels()).resolves.toEqual(missing)
    await expect(saveApiKey('deepseek', 'new-private-key')).resolves.toEqual(missing)
    await expect(deleteApiKey('deepseek')).resolves.toEqual(missing)
    expect(fetch.mock.calls).toEqual([
      ['/api/models', { credentials: 'same-origin', cache: 'no-store' }],
      ['/api/providers/deepseek', { credentials: 'same-origin', cache: 'no-store', method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ apiKey: 'new-private-key' }) }],
      ['/api/providers/deepseek', { credentials: 'same-origin', cache: 'no-store', method: 'DELETE' }],
    ])
  })
  it('请求错误不携带 Key，畸形响应不伪装为本地配置', async () => {
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('new-private-key')))
    await expect(saveApiKey('deepseek', 'new-private-key')).rejects.toThrow('网络请求失败')
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, json: async () => ({ models: [] }) }))
    await expect(getModels()).rejects.toThrow('模型配置响应无效')
  })
  it('配置通知独立于对话编号，旧连接通知不触发刷新', () => {
    const changed = vi.fn()
    const workspacesChanged = vi.fn()
    const webSettingsChanged = vi.fn()
    stop = subscribe(state => states.push(state), changed, workspacesChanged, webSettingsChanged)
    stop.setSession(sessionId)
    socket().open(); snapshot()
    const ws = socket()
    const id = ws.id
    ws.frame({ type: 'models_changed' })
    ws.frame({ type: 'workspaces_changed' })
    ws.frame({ type: 'web_settings_changed' })
    expect(changed).toHaveBeenCalledTimes(1)
    expect(workspacesChanged).toHaveBeenCalledTimes(1)
    expect(webSettingsChanged).toHaveBeenCalledTimes(1)
    expect(current().snapshot?.seq).toBe(0)
    expect(ws.id).toBe(id)
    ws.close()
    ws.frame({ type: 'models_changed' })
    expect(changed).toHaveBeenCalledTimes(1)
  })

  it('后台会话活动只刷新会话列表，无需订阅该会话', () => {
    const sessionsChanged = vi.fn()
    const activityChanged = vi.fn()
    stop = subscribe(state => states.push(state), undefined, undefined, undefined, sessionsChanged,
      undefined, undefined, undefined, activityChanged)
    socket().open()
    socket().frame({ type: 'session_activity_changed' })
    expect(activityChanged).toHaveBeenCalledTimes(1)
    expect(sessionsChanged).not.toHaveBeenCalled()
    expect(current().sessionId).toBeNull()
  })
})


it.each([
  [401, '授权已失效，请重新打开启动链接'],
  [403, '访问来源不可信，请从启动链接进入'],
])('HTTP %s 即使是纯文本也给出明确错误', async (status, message) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: false, status, json: async () => { throw new Error('not JSON') } }))
  await expect(getModels()).rejects.toThrow(message)
})

it('提交保留完整原文，只发送一次请求并校验 202 回执', async () => {
  const accepted = { sessionId, kind: 'message' as const, clientMessageId: 'local', userMessageId: 'user', acceptedSeq: 1 }
  const fetch = vi.fn().mockResolvedValue({ status: 202, ok: true, json: async () => accepted })
  vi.stubGlobal('fetch', fetch)
  const { submitMessage } = await import('./client')
  const input = { clientMessageId: 'local', modelId: 'deepseek-flash', sessionId, text: '  原文\n\n' }
  await expect(submitMessage(input)).resolves.toEqual(accepted)
  expect(fetch.mock.calls).toEqual([['/api/messages', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }]])
  fetch.mockResolvedValue({ status: 202, ok: true, json: async () => ({ ...accepted, clientMessageId: 'wrong' }) })
  await expect(submitMessage(input)).rejects.toMatchObject({ notice: { key: 'request.sendInvalid' } })
})

it('明确拒绝带状态码，网络失败保持接收状态未知且没有自动重发', async () => {
  const fetch = vi.fn().mockResolvedValue({ status: 409, ok: false, json: async () => ({ error: '正在生成' }) })
  vi.stubGlobal('fetch', fetch)
  const { submitMessage } = await import('./client')
  const input = { clientMessageId: 'local', modelId: 'deepseek-flash', sessionId, text: 'hello' }
  await expect(submitMessage(input)).rejects.toMatchObject({ status: 409, message: '正在生成' })
  fetch.mockRejectedValue(new Error('network'))
  await expect(submitMessage(input)).rejects.toMatchObject({ message: '连接中断' })
  expect(fetch).toHaveBeenCalledTimes(2)
})

it('主动重取快照保留清理函数接口，换编号并设置准备超时', () => {
  const subscription = subscribe(state => states.push(state))
  stop = subscription
  subscription.setSession(sessionId)
  socket().open(); snapshot()
  const old = socket().id
  subscription.requestSnapshot?.()
  expect(socket().id).not.toBe(old)
  expect(current().connection).toBe('awaitingSnapshot')
  vi.advanceTimersByTime(15_000)
  expect(current().connection).toBe('disconnected')
})

it.each([413, 415])('HTTP %s 是明确拒绝而非接收未知', async status => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ status, ok: false, json: async () => ({ error: status === 413 ? '消息过长' : '需要 JSON 请求' }) }))
  const { submitMessage } = await import('./client')
  await expect(submitMessage({ clientMessageId: 'local', modelId: 'deepseek-flash', sessionId, text: 'a'.repeat(70_000) })).rejects.toMatchObject({ status })
})

it('W3/W3.5 漏失结果先重订阅，重连与停止后旧连接不能改写结果', () => {
  start(); socket().open(); snapshot()
  const ws = socket(), oldId = ws.id
  ws.frame({ type: 'update', sessionId, subscriptionId: oldId, update: { seq: 2, change: { type: 'task', running: null } } })
  expect(current().connection).toBe('awaitingSnapshot')
  expect(current().snapshot?.seq).toBe(0)
  ws.close()
  vi.advanceTimersByTime(250)
  const next = socket(); next.open()
  const assistant = { id: 'a', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-1', name: 'read', arguments: { path: 'note.txt' } }] } }
  const result = { id: 'r', toolCall: { assistantMessageId: 'a', contentIndex: 0 }, message: { role: 'toolResult', toolCallId: 'read-1', toolName: 'read', timestamp: 2, isError: false, content: [{ type: 'text', text: '项目名称：青禾' }] } }
  next.frame({ type: 'snapshot', sessionId, subscriptionId: next.id, snapshot: { ...empty, seq: 3, messages: [assistant, result] } })
  expect(current().connection).toBe('ready')
  const restored = current()
  ws.frame({ type: 'update', sessionId, subscriptionId: oldId, update: { seq: 4, change: { type: 'task', running: { kind: 'task' as const, runId: 'u', assistantMessageId: 'a', phase: 'tools', activeTools: [{ assistantMessageId: 'a', contentIndex: 0 }] } } } })
  expect(current()).toBe(restored)
  const count = states.length
  stop?.()
  next.frame({ type: 'snapshot', sessionId, subscriptionId: next.id, snapshot: empty })
  vi.advanceTimersByTime(30_000)
  expect(states).toHaveLength(count)
  expect(Socket.instances).toHaveLength(2)
})

it('压缩与普通消息按各自类型校验接收回执', async () => {
  const receipt = { sessionId, kind: 'compaction', clientMessageId: 'draft', compactionId: 'c1', acceptedSeq: 2 }
  const fetch = vi.fn().mockResolvedValue({ status: 202, ok: true, json: async () => receipt })
  vi.stubGlobal('fetch', fetch)
  const { submitMessage } = await import('./client')
  const input = { clientMessageId: 'draft', modelId: 'deepseek-flash', sessionId, text: ' /compact ' }
  await expect(submitMessage(input)).resolves.toEqual(receipt)
  await expect(submitMessage({ ...input, text: '普通问题' })).rejects.toMatchObject({ notice: { key: 'request.sendInvalid' } })
  fetch.mockResolvedValue({ status: 202, ok: true, json: async () => ({ kind: 'message', clientMessageId: 'draft', userMessageId: 'u', acceptedSeq: 2 }) })
  await expect(submitMessage(input)).rejects.toMatchObject({ notice: { key: 'request.sendInvalid' } })
})

it('resubscribes to the login independently of chat and ignores old or unrelated OAuth frames', () => {
  const changed = vi.fn()
  stop = subscribe(() => {}, changed)
  stop.setSession(sessionId)
  const state = vi.fn()
  const expired = vi.fn()
  const connected = vi.fn()
  const loginId = 'login-one'
  const unsubscribe = stop.subscribeModelOAuth!(loginId, state, expired, connected)
  expect(connected).not.toHaveBeenCalled()
  socket().open()
  expect(connected).toHaveBeenCalledOnce()
  expect(socket().sent).toContainEqual({ type: 'subscribe_model_oauth', loginId })
  snapshot()
  function update(version: number, attempt = loginId) {
    socket().frame({ type: 'model_oauth_state', loginId: attempt,
      state: { loginId: attempt, providerId: 'openai-codex', version, status: 'waiting' } })
  }
  update(2)
  update(1)
  update(99, 'different-login')
  expect(state).toHaveBeenCalledTimes(1)
  socket().close()
  vi.advanceTimersByTime(300)
  socket().open()
  expect(connected).toHaveBeenCalledTimes(2)
  expect(socket().sent).toContainEqual({ type: 'subscribe_model_oauth', loginId })
  update(2)
  update(3)
  expect(state.mock.calls.map(([item]) => item.version)).toEqual([2, 3])
  socket().frame({ type: 'models_changed' })
  expect(changed).toHaveBeenCalledOnce()
  socket().frame({ type: 'model_oauth_expired', loginId })
  expect(expired).toHaveBeenCalledOnce()
  unsubscribe()
  expect(socket().sent).toContainEqual({ type: 'unsubscribe_model_oauth', loginId })
  update(4)
  expect(state).toHaveBeenCalledTimes(2)
})
