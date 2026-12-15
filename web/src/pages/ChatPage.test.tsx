import { StrictMode, type ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { InteractionState, SubmitMessageResult } from '@agent-learning/server/protocol'
import type { ChatState, Subscribe } from '../chat/state'
import { ChatPage as Page } from './ChatPage'
import { draftKey, recentSessionKey } from '../chat/drafts'
import { i18n } from '../i18n/copy'
import { RequestError } from '../i18n/messages'
import * as client from '../chat/client'

const sessionId = 'session-a'
const sessionA = { id: sessionId, workspaceId: 'workspace-1', name: '会话 1', createdAt: '2026-11-09T08:00:00Z' }
const sessionB = { ...sessionA, id: 'session-b', name: '会话 2' }
const getSessions = async () => [sessionA]
const getEmptyWorkspaces = async () => ({ workspaces: [] })
const getConfiguredWorkspaces = async () => ({ workspaces: [{ id: 'workspace-1', path: '/tmp/workspace', name: 'workspace', available: true }] })
const ChatPage = (props: ComponentProps<typeof Page>) => <Page getSessions={getSessions} {...props} />
type TestState = Omit<ChatState, 'sessionId'>

beforeEach(() => localStorage.setItem(recentSessionKey, sessionId))
afterEach(() => {
  localStorage.clear()
  sessionStorage.clear()
})
const empty = { seq: 0, permissionMode: 'normal' as const, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] }

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function controlled() {
  let listener: (state: ChatState) => void = () => {}
  let target: string | null = null
  let latest: TestState | undefined
  const cleanup = Object.assign(vi.fn(), { setSession: (id: string | null) => {
    target = id
    if (id && latest) listener({ ...latest, sessionId: id })
  } })
  const subscribe: Subscribe = next => { listener = next; return cleanup }
  return { subscribe, cleanup, emit: (state: TestState) => act(() => {
    latest = state
    listener({ ...state, sessionId: target })
  }) }
}

describe('ChatPage', () => {
  it('StrictMode 清理订阅，快照仅展示已有用户文字，所有连接状态均不能提交', async () => {
    const source = controlled()
    const view = render(<StrictMode><ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} /></StrictMode>)
    expect(source.cleanup).toHaveBeenCalledTimes(1)
    await act(async () => { source.emit({ connection: 'ready', slow: false, error: null, snapshot: {
      ...empty,
      messages: [
        { id: 'one', message: { role: 'user', content: '  你好\n世界  ', timestamp: 1 } },
        { id: 'system', message: { role: 'system', content: '内部指令', timestamp: 1 } },
        { id: 'two', message: { role: 'user', content: [{ type: 'text', text: '第二条' }, { type: 'text', text: '原文' }], timestamp: 2 } },
      ],
    } }) })
    expect(screen.getAllByRole('listitem').map(item => item.textContent)).toEqual(['  你好\n世界  ', '第二条原文'])
    expect(screen.getByRole('status')).toBeEmptyDOMElement()
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
    view.unmount()
    expect(source.cleanup).toHaveBeenCalledTimes(2)
  })

  it('连接切换、慢提示与异常保留草稿和焦点；空快照没有演示消息', async () => {
    const source = controlled()
    await act(async () => { render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} />) })
    const textbox = screen.getByRole('textbox', { name: '消息' })
    await act(async () => {
      textbox.focus()
      fireEvent.paste(textbox, { clipboardData: { getData: () => '  未发送草稿  ', types: ['text/plain'], items: [], files: [] } })
    })
    for (const connection of ['connecting', 'awaitingSnapshot', 'disconnected', 'ready'] as const) {
      source.emit({ connection, snapshot: connection === 'ready' ? empty : null, slow: connection === 'awaitingSnapshot', error: connection === 'disconnected' ? '连接异常，请重新打开启动链接后重试' : null })
      expect(textbox).toHaveFocus()
      expect(textbox.textContent).toBe('  未发送草稿  ')
      expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
      fireEvent.keyDown(textbox, { key: 'Enter' })
      expect(textbox.textContent).toBe('  未发送草稿  ')
    }
    expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  })
})

it('recovers an OAuth login before the chat socket opens and reconciles it after reconnect', async () => {
  const loginId = 'saved-oauth-login'
  sessionStorage.setItem('model-oauth-login-id', loginId)
  const sockets: FixtureSocket[] = []
  class FixtureSocket extends EventTarget {
    readyState = 0
    sent: unknown[] = []
    constructor() { super(); sockets.push(this) }
    send(payload: string) { this.sent.push(JSON.parse(payload)) }
    open() { this.readyState = 1; this.dispatchEvent(new Event('open')) }
    close() { this.readyState = 3; this.dispatchEvent(new Event('close')) }
    frame(value: unknown) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })) }
  }
  const state = { loginId, providerId: 'openai-codex', version: 1, status: 'waiting' }
  const fetch = vi.fn(async (url: string) => url === `/api/oauth/${loginId}` ? Response.json(state) : Response.json({}, { status: 404 }))
  vi.stubGlobal('WebSocket', FixtureSocket)
  vi.stubGlobal('fetch', fetch)
  const reads = () => fetch.mock.calls.filter(([url]) => url === `/api/oauth/${loginId}`).length
  const frame = { type: 'subscribe_model_oauth', loginId }
  const view = render(<ChatPage getWorkspaces={getEmptyWorkspaces} getModels={async () => missing} />)
  try {
    await screen.findByText('正在等待授权')
    expect(sockets[0].sent).toEqual([])
    expect(reads()).toBe(1)
    await act(async () => sockets[0].open())
    expect(sockets[0].sent).toContainEqual(frame)
    expect(reads()).toBe(2)
    await act(async () => {
      sockets[0].close()
      window.dispatchEvent(new Event('online'))
      sockets[1].open()
    })
    expect(sockets[1].sent).toContainEqual(frame)
    expect(reads()).toBe(3)
    await act(async () => sockets[1].frame({ type: 'model_oauth_state', loginId, state: { ...state, version: 2, status: 'done' } }))
    expect(await within(screen.getByRole('dialog')).findByText('登录成功。')).toBeVisible()
  } finally {
    view.unmount()
    vi.unstubAllGlobals()
  }
})

const missing = { configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'missing' as const } }] }
const configured = { configVersion: 'test-version', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 65_536 }], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' as const } }], defaultSelection: { provider: 'deepseek', modelId: 'deepseek-flash' } }

const runningState = (id = 'user-1'): TestState => ({ connection: 'ready', slow: false, error: null, snapshot: {
  ...empty, seq: 1, running: { kind: 'task' as const, runId: id, assistantMessageId: 'answer', phase: 'model', activeTools: [] },
} })

it('空草稿也能中止，重复点击只交付一次，回执先到仍等待后台空闲', async () => {
  const source = controlled()
  const receipt = deferred<{ sessionId: string; runId: string; handled: boolean }>()
  const abortMessage = vi.fn(() => receipt.promise)
  const submitMessage = vi.fn()
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} abortMessage={abortMessage} />)
  await act(async () => { source.emit(runningState()) })
  const editor = screen.getByRole('textbox', { name: '消息' })
  const stop = screen.getByRole('button', { name: '中止' })
  expect(stop).toBeEnabled()
  act(() => { fireEvent.click(stop); fireEvent.click(stop) })
  expect(abortMessage).toHaveBeenCalledExactlyOnceWith({ sessionId, runId: 'user-1' })
  expect(screen.getByRole('button', { name: '正在中止' })).toBeDisabled()
  await pasteDraft('中止期间的新草稿')
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(submitMessage).not.toHaveBeenCalled()
  await act(async () => { receipt.resolve({ sessionId, runId: 'user-1', handled: true }) })
  expect(screen.getByRole('button', { name: '正在中止' })).toBeDisabled()
  source.emit({ ...runningState(), snapshot: { ...empty, seq: 3 } })
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  expect(editor.textContent).toBe('中止期间的新草稿')
})

it.each([true, false])('旧中止%s回执不能改变新运行、按钮与草稿', async success => {
  const source = controlled()
  const receipt = deferred<{ sessionId: string; runId: string; handled: boolean }>()
  const abortMessage = vi.fn(() => receipt.promise)
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} abortMessage={abortMessage} />)
  await act(async () => { source.emit(runningState()) })
  fireEvent.click(screen.getByRole('button', { name: '中止' }))
  source.emit({ ...runningState(), snapshot: { ...empty, seq: 3 } })
  source.emit(runningState('new-user'))
  const editor = await pasteDraft('下一轮草稿')
  await act(async () => { if (success) receipt.resolve({ sessionId, runId: 'user-1', handled: false }); else receipt.reject(new Error('旧错误')) })
  expect(screen.getByRole('button', { name: /^发送$/ })).toBeEnabled()
  expect(screen.queryByText(/旧错误/)).not.toBeInTheDocument()
  expect(editor.textContent).toBe('下一轮草稿')
})

it('中止失败显示未确认并重取快照，仍运行时可手工重试，不自动重发', async () => {
  const source = controlled()
  const requestSnapshot = vi.fn(() => source.emit({ ...runningState(), connection: 'awaitingSnapshot' }))
  Object.assign(source.cleanup, { requestSnapshot })
  const abortMessage = vi.fn().mockRejectedValueOnce(new Error('网络失败')).mockResolvedValue({ sessionId, runId: 'user-1', handled: false })
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} abortMessage={abortMessage} />)
  await act(async () => { source.emit(runningState()) })
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '中止' })) })
  expect(screen.getByRole('alert')).toHaveTextContent('中止未确认 · 网络失败 · 正在核对会话')
  expect(requestSnapshot).toHaveBeenCalledTimes(1)
  expect(screen.getByRole('button', { name: '中止' })).toBeDisabled()
  await act(async () => { source.emit(runningState()) })
  expect(screen.getByRole('alert')).toHaveTextContent('中止未确认 · 网络失败')
  expect(screen.getByRole('alert')).not.toHaveTextContent('正在核对会话')
  expect(screen.getByRole('button', { name: '中止' })).toBeEnabled()
  expect(abortMessage).toHaveBeenCalledTimes(1)
  fireEvent.click(screen.getByRole('button', { name: '中止' }))
  expect(abortMessage).toHaveBeenCalledTimes(2)
})

it('模型、目录失效或订阅断线仍可中止已知运行，刷新按快照恢复入口', async () => {
  const source = controlled()
  const abortMessage = vi.fn(() => new Promise<never>(() => {}))
  render(<ChatPage getWorkspaces={async () => ({ ...await getConfiguredWorkspaces(), workspaces: [] })} subscribe={source.subscribe} getModels={async () => missing} abortMessage={abortMessage} />)
  await act(async () => { source.emit({ ...runningState(), connection: 'disconnected' }) })
  expect(screen.getByRole('button', { name: '中止' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: '中止' }))
  expect(abortMessage).toHaveBeenCalledExactlyOnceWith({ sessionId, runId: 'user-1' })
})

it('查询模型并响应配置通知与重连，旧查询不能覆盖新配置，发送仍禁用', async () => {
  let listener: (state: ChatState) => void = () => {}
  let target: string | null = null
  let changed = () => {}
  const subscribe: Subscribe = (onState, onModelsChanged) => { listener = onState; changed = onModelsChanged!; return Object.assign(() => {}, { setSession: (id: string | null) => { target = id } }) }
  let resolveOld: (value: typeof configured) => void = () => {}
  const getModels = vi.fn().mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve }))
    .mockResolvedValueOnce(missing).mockResolvedValue(configured)
  render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={subscribe} getModels={getModels} />)
  await act(async () => { changed() })
  expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('无可用模型')
  await act(async () => { resolveOld(configured) })
  expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('无可用模型')
  await act(async () => { listener({ sessionId: target, connection: 'disconnected', snapshot: empty, slow: false, error: null }) })
  await act(async () => { listener({ sessionId: target, connection: 'ready', snapshot: empty, slow: false, error: null }) })
  expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('DeepSeek Flash')
  expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
})

it('区分查询网络失败和本地配置错误，错误时仍可打开设置', async () => {
  const getModels = vi.fn().mockRejectedValueOnce(new Error('网络请求失败，请检查连接后重试'))
    .mockResolvedValue({ configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'error', message: '模型文件格式错误' } }] })
  const source = controlled()
  render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} getModels={getModels} />)
  expect(await screen.findByText('网络请求失败，请检查连接后重试')).toBeVisible()
  source.emit({ connection: 'disconnected', snapshot: empty, slow: false, error: null })
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  expect(await screen.findByText('无法读取或验证模型提供方的凭据，请检查模型设置。')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  expect(await screen.findByRole('dialog', { name: '设置' })).toBeVisible()
})

it.each([
  ['zh-CN', 'Unable to read or check provider credentials.', '无法读取或验证模型提供方的凭据，请检查模型设置。'],
  ['en', '目录凭据检查失败', 'Could not read or verify the model provider’s credentials. Check model settings.'],
])('localizes the provider status on the chat page in %s', async (lang, detail, message) => {
  try {
    await act(() => i18n.changeLanguage(lang))
    const source = controlled()
    const getModels = async () => ({ ...missing, providers: [{ ...missing.providers[0],
      status: { state: 'error' as const, message: detail } }] })
    render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} getModels={getModels} />)
    source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null })
    await waitFor(() => expect(screen.getByText(message)).toBeVisible())
    expect(screen.queryByText(detail)).not.toBeInTheDocument()
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})

it('晚到的配置保存结果后重新查询当前文件，避免恢复旧模型状态', async () => {
  let resolveSave: (value: typeof configured) => void = () => {}
  const save = vi.spyOn(client, 'saveApiKey').mockImplementation(() => new Promise(resolve => { resolveSave = resolve }))
  const getModels = vi.fn().mockResolvedValue(missing)
  const source = controlled()
  try {
    render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} getModels={getModels} />)
    await screen.findByText('无可用模型')
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    fireEvent.keyDown(screen.getByRole('combobox', { name: '提供方' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'DeepSeek' }))
    fireEvent.change(screen.getByLabelText('API 密钥'), { target: { value: 'delayed-save-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await act(async () => { resolveSave(configured) })
    expect(getModels).toHaveBeenCalledTimes(2)
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('无可用模型')
  } finally { save.mockRestore() }
})

it('初始模型查询尚未完成时等待提供方目录，读取完成后可继续设置', async () => {
  let resolveInitial: (value: typeof configured) => void = () => {}
  const getModels = vi.fn().mockImplementation(() => new Promise(resolve => { resolveInitial = resolve }))
  const source = controlled()
  render(<ChatPage getWorkspaces={getEmptyWorkspaces} subscribe={source.subscribe} getModels={getModels} />)
  expect(await screen.findByRole('combobox', { name: '模型' })).toHaveTextContent('正在查询模型…')
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '模型' }))
  expect(screen.getByRole('button', { name: '添加提供方' })).toBeDisabled()
  await act(async () => { resolveInitial(configured) })
  expect(screen.getByRole('button', { name: '编辑' })).toBeEnabled()
  fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
  expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('DeepSeek Flash')
  expect(getModels).toHaveBeenCalledOnce()
})

async function pasteDraft(text: string) {
  const editor = screen.getByRole('textbox', { name: '消息' })
  await act(async () => { editor.focus(); fireEvent.paste(editor, { clipboardData: { getData: () => text, types: ['text/plain'], items: [], files: [] } }) })
  return editor
}

it('有效发送立即清空，HTTP 回执等待 WS；渲染前双手势只提交一次，生成中保留新草稿', async () => {
  const source = controlled()
  let resolve: (value: {sessionId: string; kind: 'message'; clientMessageId: string; userMessageId: string; acceptedSeq: number}) => void = () => {}
  const submitMessage = vi.fn().mockImplementation(() => new Promise(next => { resolve = next }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('  原文\n')
  act(() => { fireEvent.keyDown(editor, { key: 'Enter' }); fireEvent.click(screen.getByRole('button', { name: '发送' })) })
  expect(submitMessage).toHaveBeenCalledTimes(1)
  const input = submitMessage.mock.calls[0][0]
  expect(input.text).toBe('  原文\n')
  expect(editor.textContent).toBe('')
  expect(editor).toHaveFocus()
  await pasteDraft('新草稿')
  await act(async () => { resolve({ sessionId, kind: 'message' as const, clientMessageId: input.clientMessageId, userMessageId: 'user', acceptedSeq: 1 }) })
  expect(screen.getByRole('button', { name: '中止' })).toBeDisabled()
  source.emit({ connection: 'ready', snapshot: { ...empty, seq: 1, messages: [{ id: 'user', clientMessageId: input.clientMessageId, message: { role: 'user', content: input.text, timestamp: 1 } }], running: { kind: 'task' as const, runId: 'user', assistantMessageId: 'answer', phase: 'model', activeTools: [] } }, slow: false, error: null })
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.getByRole('button', { name: /^发送$/ })).toBeEnabled()
  expect(editor.textContent).toBe('新草稿')
  source.emit({ connection: 'ready', snapshot: { ...empty, seq: 2, messages: [{ id: 'user', clientMessageId: input.clientMessageId, message: { role: 'user', content: input.text, timestamp: 1 } }] }, slow: false, error: null })
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
})

it('WS 先确认后迟到 HTTP 错误不降级，也不覆盖新草稿', async () => {
  const source = controlled()
  let reject: (error: Error) => void = () => {}
  const submitMessage = vi.fn().mockImplementation(() => new Promise((_, next) => { reject = next }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('已发送')
  fireEvent.keyDown(editor, { key: 'Enter' })
  const input = submitMessage.mock.calls[0][0]
  await pasteDraft('不能覆盖')
  source.emit({ connection: 'ready', snapshot: { ...empty, seq: 1, messages: [{ id: 'user', clientMessageId: input.clientMessageId, message: { role: 'user', content: input.text, timestamp: 1 } }] }, slow: false, error: null })
  await act(async () => { reject(Object.assign(new Error('正在生成'), { status: 409 })) })
  expect(screen.queryByText('发送失败')).not.toBeInTheDocument()
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(editor.textContent).toBe('不能覆盖')
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
})

it('十秒无接收证据显示未确认并重取快照，空快照不会开放重复提交', async () => {
  vi.useFakeTimers()
  const source = controlled()
  const requestSnapshot = vi.fn()
  Object.assign(source.cleanup, { requestSnapshot })
  const submitMessage = vi.fn(() => new Promise<never>(() => {}))
  try {
    render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
    await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
    const editor = await pasteDraft('未知接收状态')
    fireEvent.keyDown(editor, { key: 'Enter' })
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(screen.getByText('未确认接收')).toBeVisible()
    expect(requestSnapshot).toHaveBeenCalledTimes(1)
    source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null })
    await pasteDraft('下一条')
    expect(screen.getByRole('button', { name: '中止' })).toBeDisabled()
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submitMessage).toHaveBeenCalledTimes(1)
  } finally { vi.useRealTimers() }
})

it('明确拒绝可编辑下一条，同步抛错保留当前草稿', async () => {
  const source = controlled()
  const submitMessage = vi.fn().mockRejectedValueOnce(Object.assign(new Error('正在生成'), { status: 409 })).mockImplementationOnce(() => { throw new Error('同步拒绝') })
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('被拒绝')
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  expect(screen.getByText('发送失败')).toBeVisible()
  expect(editor.textContent).toBe('被拒绝')
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(editor.textContent).toBe('被拒绝')
})

it('有模型时仍逐项检查连接、快照、模型门禁，切换后保留原草稿', async () => {
  const source = controlled()
  const submitMessage = vi.fn(() => new Promise<never>(() => {}))
  let changed = () => {}
  const subscribe: Subscribe = (next, onModelsChanged) => { changed = onModelsChanged!; return source.subscribe(next) }
  const getModels = vi.fn().mockResolvedValue(configured)
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={subscribe} getModels={getModels} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('全部门禁')
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  for (const connection of ['connecting', 'awaitingSnapshot', 'disconnected'] as const) {
    source.emit({ connection, snapshot: empty, slow: false, error: null })
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submitMessage).not.toHaveBeenCalled()
    expect(editor.textContent).toBe('全部门禁')
    expect(screen.getByRole('button', { name: '发送' })).toBeDisabled()
  }
  source.emit({ connection: 'ready', snapshot: null, slow: false, error: null })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(submitMessage).not.toHaveBeenCalled()
  getModels.mockResolvedValue(missing)
  await act(async () => { changed() })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(submitMessage).not.toHaveBeenCalled()
  expect(editor.textContent).toBe('全部门禁')
  getModels.mockRejectedValueOnce(new Error('查询失败'))
  await act(async () => { changed() })
  fireEvent.keyDown(editor, { key: 'Enter' })
  expect(submitMessage).not.toHaveBeenCalled()
  expect(editor).toHaveFocus()
})

it('网络失败立即标记未确认并重取快照，后续 WS 正式 user 仍可合并', async () => {
  const source = controlled()
  const requestSnapshot = vi.fn()
  Object.assign(source.cleanup, { requestSnapshot })
  const submitMessage = vi.fn().mockRejectedValue(new Error('网络请求失败，未确认接收'))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('未知提交')
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  expect(screen.getByText('未确认接收', { exact: true })).toBeVisible()
  expect(requestSnapshot).toHaveBeenCalledTimes(1)
  expect(editor.textContent).toBe('')
  const input = submitMessage.mock.calls[0][0]
  source.emit({ connection: 'ready', slow: false, error: null, snapshot: { ...empty, seq: 1, messages: [{ id: 'user', clientMessageId: input.clientMessageId, message: { role: 'user', content: input.text, timestamp: 1 } }] } })
  expect(screen.getAllByRole('listitem')).toHaveLength(1)
  expect(screen.queryByText('未确认接收', { exact: true })).not.toBeInTheDocument()
})

it.each([413, 415])('HTTP %s 明确拒绝后恢复原稿并允许编辑发送', async status => {
  const source = controlled()
  const submitMessage = vi.fn().mockRejectedValue(Object.assign(new Error('提交被拒绝'), { status }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('消息原文')
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  expect(screen.getByText('发送失败', { exact: true })).toBeVisible()
  expect(screen.queryByText('未确认接收', { exact: true })).not.toBeInTheDocument()
  expect(editor.textContent).toBe('消息原文')
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
})

it.each([false, true])('失败 A 后成功 B 保持创建顺序，已有正式历史：%s', async withHistory => {
  const source = controlled()
  let reject: (error: Error) => void = () => {}
  const submitMessage = vi.fn().mockImplementationOnce(() => new Promise((_, fail) => { reject = fail })).mockImplementationOnce(() => new Promise<never>(() => {}))
  const history = withHistory ? [{ id: 'history', message: { role: 'user' as const, content: '历史 F', timestamp: 1 } }] : []
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: { ...empty, messages: history }, slow: false, error: null }) })
  const editor = await pasteDraft('失败 A')
  fireEvent.keyDown(editor, { key: 'Enter' })
  await pasteDraft('成功 B')
  await act(async () => { reject(Object.assign(new Error('输入无效'), { status: 400 })) })
  expect(screen.getByText('发送失败', { exact: true })).toBeVisible()
  fireEvent.keyDown(editor, { key: 'Enter' })
  const second = submitMessage.mock.calls[1][0]
  source.emit({ connection: 'ready', slow: false, error: null, snapshot: { ...empty, seq: 3, messages: [...history,
    { id: 'user-b', clientMessageId: second.clientMessageId, message: { role: 'user', content: second.text, timestamp: 2 } },
    { id: 'answer-b', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 3, content: [{ type: 'text', text: '回答 B' }], stopReason: 'stop' } },
  ] } })
  expect(screen.getAllByRole('listitem').map(item => item.querySelector('.message-text,.markdown-text')?.textContent)).toEqual([...(withHistory ? ['历史 F'] : []), '失败 A', '成功 B', '回答 B'])
})

it('压缩正式记录先到只展示一次操作，迟到回执保留新草稿且中止使用独立 runId', async () => {
  const source = controlled()
  const receipt = deferred<{ sessionId: string; kind: 'compaction'; clientMessageId: string; compactionId: string; acceptedSeq: number }>()
  const submitMessage = vi.fn((_input: { clientMessageId: string }) => receipt.promise)
  const abortMessage = vi.fn(async (input: { sessionId: string; runId: string }) => ({ ...input, handled: true }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} abortMessage={abortMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('/compact')
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '发送' })) })
  const input = submitMessage.mock.calls[0][0] as { clientMessageId: string }
  await pasteDraft('下一条问题')
  const compaction = { id: 'c1', trigger: 'manual' as const, status: 'running' as const, startedAt: 1, clientMessageId: input.clientMessageId }
  source.emit({ connection: 'ready', snapshot: { ...empty, seq: 1, compactions: [compaction], running: { kind: 'compaction', runId: 'c1', phase: 'compaction' } }, slow: false, error: null })
  await act(async () => { receipt.resolve({ sessionId, kind: 'compaction', compactionId: 'c1', clientMessageId: input.clientMessageId, acceptedSeq: 1 }) })
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  expect(screen.getByRole('region', { name: '压缩记录' }).querySelectorAll('[data-compaction-id]')).toHaveLength(1)
  expect(editor.textContent).toBe('下一条问题')
  expect(screen.getByRole('status')).toHaveTextContent('正在压缩对话')
  await act(async () => {
    fireEvent.keyDown(editor, { key: 'Escape' })
    fireEvent.keyDown(editor, { key: 'Escape' })
  })
  expect(abortMessage).toHaveBeenCalledExactlyOnceWith({ sessionId, runId: 'c1' })
  source.emit({ connection: 'ready', snapshot: { ...empty, seq: 2, compactions: [{ ...compaction, status: 'aborted', finishedAt: 2, reason: '已停止压缩' }] }, slow: false, error: null })
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  expect(editor.textContent).toBe('下一条问题')
})

it('压缩被拒绝时显示操作失败并保护后来填写的新草稿', async () => {
  const source = controlled()
  const receipt = deferred<never>()
  const submitMessage = vi.fn((_input: { clientMessageId: string }) => receipt.promise)
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
  const editor = await pasteDraft('/compact')
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  await pasteDraft('下一条问题')
  await act(async () => { receipt.reject(Object.assign(new Error('后台忙碌'), { status: 409 })) })
  expect(screen.getByRole('region', { name: '压缩记录' })).toHaveTextContent('手动压缩 · 发送失败')
  expect(screen.getByText('后台忙碌')).toBeVisible()
  expect(editor.textContent).toBe('下一条问题')
  expect(screen.queryAllByRole('listitem')).toHaveLength(0)
  expect(submitMessage).toHaveBeenCalledTimes(1)
})

it('压缩回执超时保持未确认并请求快照，不自动重发', async () => {
  vi.useFakeTimers()
  const source = controlled()
  const requestSnapshot = vi.fn()
  Object.assign(source.cleanup, { requestSnapshot })
  const submitMessage = vi.fn(() => new Promise<never>(() => {}))
  try {
    render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
    await act(async () => { source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null }) })
    const editor = await pasteDraft('/compact')
    fireEvent.click(screen.getByRole('button', { name: '发送' }))
    await act(async () => { vi.advanceTimersByTime(10_000) })
    expect(screen.getByRole('region', { name: '压缩记录' })).toHaveTextContent('未确认接收')
    expect(requestSnapshot).toHaveBeenCalledTimes(1)
    source.emit({ connection: 'ready', snapshot: empty, slow: false, error: null })
    await pasteDraft('下一条问题')
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submitMessage).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: '中止' })).toBeDisabled()
  } finally { vi.useRealTimers() }
})

const idle: TestState = { connection: 'ready', snapshot: empty, slow: false, error: null }
const getTwoSessions = async () => [sessionA, sessionB]
const sessionButton = (name: string) => screen.getByRole('button', { name })

it('目录登记迟到只更新列表，保留用户较新的选择', async () => {
  const source = controlled()
  const registered = await getConfiguredWorkspaces()
  const added = { id: 'workspace-2', path: '/tmp/白榆', name: '白榆', available: true }
  const pick = deferred<{ cancelled: false; workspaceId: string; created: boolean; view: typeof registered }>()
  let workspaces = registered
  render(<ChatPage subscribe={source.subscribe} getModels={async () => configured} getWorkspaces={async () => workspaces}
    getSessions={getTwoSessions} pickWorkspace={() => pick.promise} />)
  await act(async () => { source.emit(idle) })
  fireEvent.click(sessionButton('添加工作区'))
  fireEvent.click(sessionButton('会话 2'))
  workspaces = { workspaces: [...registered.workspaces, added] }
  await act(async () => { pick.resolve({ cancelled: false, workspaceId: added.id, created: true, view: workspaces }) })
  expect(screen.getByRole('group', { name: '白榆' })).toBeVisible()
  expect(sessionButton('会话 2')).toHaveAttribute('aria-current', 'page')
  expect(screen.queryByRole('button', { name: '未发送的新会话' })).not.toBeInTheDocument()
})

it('历史会话的工作区失效后恢复原稿并禁用发送', async () => {
  const source = controlled()
  const registered = await getConfiguredWorkspaces()
  let workspaces = registered
  const submitMessage = vi.fn(async () => {
    workspaces = { workspaces: [{ ...registered.workspaces[0], available: false }] }
    throw Object.assign(new Error('工作区目录已失效'), { status: 409 })
  })
  render(<ChatPage subscribe={source.subscribe} getModels={async () => configured}
    getWorkspaces={async () => workspaces} submitMessage={submitMessage} />)
  await act(async () => { source.emit(idle) })
  const editor = await pasteDraft('  保留原文\n第二行  ')
  const send = sessionButton('发送')
  expect(send).toBeEnabled()
  await act(async () => { fireEvent.click(send) })
  expect(submitMessage).toHaveBeenCalledExactlyOnceWith({
    sessionId, clientMessageId: expect.any(String), provider: 'deepseek', modelId: 'deepseek-flash', text: '  保留原文\n第二行  ',
  })
  expect(screen.getByRole('alert')).toHaveTextContent('工作区目录不可用')
  expect(editor).toHaveTextContent(/保留原文.*第二行/)
  expect(send).toBeDisabled()
})

it.each([false, true])('A 的迟到拒绝不影响 B 的编辑，只在 A 没有较新保存时恢复，较新草稿：%s', async newer => {
  const source = controlled()
  const receipt = deferred<never>()
  const submitMessage = vi.fn(() => receipt.promise)
  render(<ChatPage subscribe={source.subscribe} getModels={async () => configured} getWorkspaces={getConfiguredWorkspaces}
    getSessions={getTwoSessions} submitMessage={submitMessage} />)
  await act(async () => { source.emit(idle) })
  const a = await pasteDraft('  A 原文\n第二行  ')
  fireEvent.keyDown(a, { key: 'Enter' })
  expect(localStorage.getItem(draftKey(sessionA.id))).toBeNull()
  fireEvent.click(sessionButton('会话 2'))
  const b = await pasteDraft('B 正在编辑')
  if (newer) localStorage.setItem(draftKey(sessionA.id), '另一标签页保存的新草稿')
  await act(async () => { receipt.reject(Object.assign(new Error('A 被拒绝'), { status: 409 })) })
  expect(b).toHaveTextContent('B 正在编辑')
  expect(screen.queryByText('A 被拒绝')).not.toBeInTheDocument()
  expect(localStorage.getItem(draftKey(sessionA.id))).toBe(newer ? '另一标签页保存的新草稿' : '  A 原文\n第二行  ')
  fireEvent.click(sessionButton('会话 1'))
  expect(screen.getByRole('textbox', { name: '消息' })).toHaveTextContent(newer ? '另一标签页保存的新草稿' : /A 原文.*第二行/)
  expect(screen.getByText('A 被拒绝')).toBeVisible()
})

it('A 提交未确认时 B 可以发送，切回 A 仍保留 A 的等待状态', async () => {
  const source = controlled()
  const submitMessage = vi.fn().mockRejectedValueOnce(new Error('A 的网络故障')).mockImplementationOnce(() => new Promise<never>(() => {}))
  render(<ChatPage subscribe={source.subscribe} getModels={async () => configured} getWorkspaces={getConfiguredWorkspaces}
    getSessions={getTwoSessions} submitMessage={submitMessage} />)
  await act(async () => { source.emit(idle) })
  const a = await pasteDraft('A 未确认')
  await act(async () => { fireEvent.keyDown(a, { key: 'Enter' }) })
  expect(screen.getByText('未确认接收', { exact: true })).toBeVisible()
  fireEvent.click(sessionButton('会话 2'))
  const b = await pasteDraft('B 可以发送')
  expect(sessionButton('发送')).toBeEnabled()
  fireEvent.keyDown(b, { key: 'Enter' })
  expect(submitMessage).toHaveBeenCalledTimes(2)
  expect(submitMessage.mock.calls[1][0]).toMatchObject({ sessionId: sessionB.id, text: 'B 可以发送' })
  fireEvent.click(sessionButton('会话 1'))
  expect(screen.getByText('未确认接收', { exact: true })).toBeVisible()
  expect(sessionButton('中止')).toBeDisabled()
  expect(screen.queryByText('B 可以发送')).not.toBeInTheDocument()
})

it('共享的最近会话不改变本标签页的选择，重新加载也恢复本页会话', async () => {
  const source = controlled()
  const app = <ChatPage subscribe={source.subscribe} getModels={async () => configured}
    getWorkspaces={getConfiguredWorkspaces} getSessions={getTwoSessions} />
  const first = render(app)
  await act(async () => { source.emit(idle) })
  localStorage.setItem(recentSessionKey, sessionB.id)
  fireEvent(window, new StorageEvent('storage', { key: recentSessionKey, newValue: sessionB.id }))
  expect(sessionButton('会话 1')).toHaveAttribute('aria-current', 'page')
  first.unmount()
  await act(async () => { render(app) })
  expect(sessionButton('会话 1')).toHaveAttribute('aria-current', 'page')
})

it('存储只读时发送被拒仍可恢复本页原稿，旧保存不会被误认为新草稿', async () => {
  localStorage.setItem(draftKey(sessionA.id), '旧保存')
  const source = controlled()
  const submitMessage = vi.fn().mockRejectedValue(Object.assign(new Error('明确拒绝'), { status: 409 }))
  const deny = () => { throw new DOMException('只读', 'SecurityError') }
  const set = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(deny)
  const remove = vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(deny)
  try {
    render(<ChatPage subscribe={source.subscribe} getModels={async () => configured}
      getWorkspaces={getConfiguredWorkspaces} submitMessage={submitMessage} />)
    await act(async () => { source.emit(idle) })
    const editor = screen.getByRole('textbox', { name: '消息' })
    await act(async () => { editor.focus(); fireEvent.keyDown(editor, { key: 'a', ctrlKey: true }) })
    await pasteDraft('准备发送的新原稿')
    const submitted = editor.textContent
    expect(submitted).toContain('准备发送的新原稿')
    await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
    expect(editor.textContent).toBe(submitted)
    expect(localStorage.getItem(draftKey(sessionA.id))).toBe('旧保存')
  } finally { set.mockRestore(); remove.mockRestore() }
})

it('运行中普通发送等待排队确认，快捷键插话只出现一次', async () => {
  const source = controlled()
  const receipt = deferred<SubmitMessageResult>()
  const steerReceipt = deferred<SubmitMessageResult>()
  const submitMessage = vi.fn().mockReturnValueOnce(receipt.promise).mockReturnValueOnce(steerReceipt.promise)
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  const running = runningState().snapshot!
  const interaction: InteractionState = { queue: { items: [{ clientMessageId: 'original', text: '已排队的说明' }], paused: null }, steering: [], questions: [] }
  await act(async () => { source.emit({ ...runningState(), snapshot: { ...running, interaction } }) })
  const queue = screen.getByRole('region', { name: '待发送消息' })
  expect(within(queue).getByText('已排队的说明')).toBeVisible()
  expect(screen.queryByRole('button', { name: '插话' })).not.toBeInTheDocument()
  await pasteDraft('下一轮说明')
  fireEvent.click(screen.getByRole('button', { name: '发送' }))
  const queued = submitMessage.mock.calls[0]![0]
  expect(queued).toMatchObject({ text: '下一轮说明' })
  expect(queued.mode).toBeUndefined()
  expect(within(queue).queryByText(queued.text)).toBeNull()
  await act(async () => { receipt.resolve({ sessionId, kind: 'queued', clientMessageId: queued.clientMessageId, acceptedSeq: 2 }) })
  const editor = await pasteDraft('保留旧接口')
  fireEvent.keyDown(editor, { key: 'Enter', metaKey: true })
  const steer = submitMessage.mock.calls[1]![0]
  expect(steer).toMatchObject({ text: '保留旧接口', mode: 'steer' })
  expect(screen.getByText('保留旧接口', { exact: true }).closest('li')).toHaveTextContent('正在提交')
  source.emit({ ...runningState(), snapshot: { ...running, seq: 3, interaction: { ...interaction, steering: [steer] } } })
  await act(async () => { steerReceipt.resolve({ sessionId, kind: 'steering', clientMessageId: steer.clientMessageId, acceptedSeq: 3 }) })
  expect(screen.getAllByText('保留旧接口', { exact: true })).toHaveLength(1)
  expect(screen.getByText('保留旧接口', { exact: true }).closest('li')).toHaveTextContent('等待交给模型')
})

it('整组提问逐题保存选择与跳过，提交后恢复原聊天草稿', async () => {
  const source = controlled()
  const reply = vi.spyOn(client, 'replyToQuestions').mockImplementation(async (_session, _batch, replyId) => ({ kind: 'answered', replyId }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} />)
  const running = runningState().snapshot!
  await act(async () => { source.emit(runningState()) })
  const editor = await pasteDraft('仍未发送的内容')
  const interaction: InteractionState = { queue: { items: [], paused: null }, steering: [], questions: [{
    id: 'batch', runId: 'user-1', assistantMessageId: 'answer', toolCallId: 'ask-1', status: 'waiting',
    questions: [{ id: 'pick', question: '请选择', options: [{ label: '选项 A' }, { label: '选项 B' }] },
      { id: 'constructor', question: '还有补充吗？' }],
  }] }
  const messages = [{ id: 'answer', runId: 'user-1', message: {
    role: 'assistant' as const, api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1,
    stopReason: 'toolUse' as const, content: [{ type: 'toolCall' as const, id: 'ask-1', name: 'ask_user_question', arguments: {} }],
  } }]
  source.emit({ ...runningState(), snapshot: { ...running, messages, interaction } })
  const panel = screen.getByRole('region', { name: '回答问题' })
  const record = screen.getByRole('button', { name: /2 Questions.*等待回答/ })
  expect(record).toHaveTextContent(/^2 Questions$/)
  expect(editor).not.toBeVisible()
  fireEvent.click(within(panel).getByRole('button', { name: '收起' }))
  expect(editor).toBeVisible()
  fireEvent.click(record)
  expect(screen.getByRole('region', { name: '回答问题' })).toBeVisible()
  expect(editor).not.toBeVisible()
  const reopenedPanel = screen.getByRole('region', { name: '回答问题' })
  expect(within(reopenedPanel).getByRole('button', { name: '下一题' })).toBeDisabled()
  fireEvent.click(within(reopenedPanel).getByRole('radio', { name: '选项 B' }), { detail: 1 })
  expect(within(reopenedPanel).getByText('2/2', { exact: true })).toBeVisible()
  expect(within(reopenedPanel).getByRole('button', { name: '提交' })).toBeDisabled()
  fireEvent.click(within(reopenedPanel).getByRole('button', { name: '跳过本题' }))
  expect(reply).not.toHaveBeenCalled()
  fireEvent.click(within(reopenedPanel).getByRole('button', { name: '上一题' }))
  expect(within(reopenedPanel).getByRole('radio', { name: '选项 B' })).toBeChecked()
  fireEvent.click(within(reopenedPanel).getByRole('button', { name: '向后翻题' }))
  await act(async () => { fireEvent.click(within(reopenedPanel).getByRole('button', { name: '提交' })) })
  expect(reply).toHaveBeenCalledExactlyOnceWith(sessionId, 'batch', expect.any(String), [
    { id: 'pick', selected: ['选项 B'] }, { id: 'constructor', selected: [] },
  ])
  source.emit({ ...runningState(), snapshot: { ...running, seq: 2, messages,
    interaction: { ...interaction, questions: [{ ...interaction.questions[0]!, status: 'answered',
      answers: [{ id: 'pick', selected: ['选项 B'] }, { id: 'constructor', selected: [] }] }] } } })
  expect(editor).toBeVisible()
  expect(editor).toHaveTextContent('仍未发送的内容')
  fireEvent.click(record)
  const review = within(screen.getByRole('region', { name: '查看问题' }))
  expect(review.getByRole('radio', { name: '选项 B' })).toBeChecked()
  expect(review.getByRole('radio', { name: '选项 B' })).toBeDisabled()
  expect(review.queryByRole('button', { name: '提交' })).not.toBeInTheDocument()
  fireEvent.click(review.getByRole('button', { name: '向后翻题' }))
  expect(review.getByText('已跳过')).toBeVisible()
  fireEvent.click(review.getByRole('button', { name: '收起' }))
  expect(editor).toBeVisible()
  reply.mockRestore()
})

function submissionRow(text: string) {
  const messages = within(screen.getByRole('region', { name: '消息列表' }))
  return within(messages.getByText(text, { exact: true }).closest('li')!)
}

it('已有消息回执丢失后遇到服务端忙碌，原编号仍可用于核对', async () => {
  const source = controlled()
  const submitMessage = vi.fn<typeof client.submitMessage>()
    .mockRejectedValueOnce(new Error('网络请求失败'))
    .mockRejectedValueOnce(Object.assign(new RequestError({ key: 'request.busy', status: 409 }), { status: 409 }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit(idle) })
  const text = '等待确认的消息'
  const editor = await pasteDraft(text)
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  const retry = submissionRow(text).getByRole('button', { name: '重试发送' })
  await act(async () => { fireEvent.click(retry) })
  expect(submissionRow(text).getByText('未确认接收', { exact: true })).toBeVisible()
  expect(submissionRow(text).getByRole('button', { name: '重试发送' })).toBeEnabled()
  expect(submitMessage.mock.calls[1]).toEqual(submitMessage.mock.calls[0])
})

it.each([false, true])('刷新并重试后明确拒绝，草稿保留原文或较新输入，新草稿：%s', async newer => {
  const source = controlled()
  const reply = deferred<never>()
  const submitMessage = vi.fn().mockRejectedValueOnce(new Error('网络请求失败')).mockImplementationOnce(() => reply.promise)
  const app = <ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />
  const original = render(app)
  await act(async () => { source.emit(idle) })
  const text = '待核对的原稿'
  const editor = await pasteDraft(text)
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  expect(submissionRow(text).getByRole('button', { name: '重试发送' })).toBeEnabled()
  expect(editor.textContent).toBe('')
  original.unmount()

  const recovered = render(app)
  await act(async () => { source.emit(idle) })
  const retry = submissionRow(text).getByRole('button', { name: '重试发送' })
  await act(async () => { fireEvent.click(retry) })
  expect(submitMessage).toHaveBeenCalledTimes(2)
  expect(submitMessage.mock.calls[1]).toEqual(submitMessage.mock.calls[0])
  const nextDraft = '核对期间填写的新草稿'
  if (newer) await pasteDraft(nextDraft)
  await act(async () => { reply.reject(Object.assign(new Error('磁盘空间不足'), { status: 507, code: 'save_rejected' })) })
  const expected = newer ? nextDraft : text
  expect(screen.getByRole('alert')).toHaveTextContent('磁盘空间不足')
  expect(screen.getByRole('textbox', { name: '消息' })).toHaveTextContent(expected)
  expect(localStorage.getItem(draftKey(sessionId))).toBe(expected)
  expect(screen.getByRole('button', { name: '发送' })).toBeEnabled()
  expect(screen.queryByRole('button', { name: '重试发送' })).not.toBeInTheDocument()
  recovered.unmount()
  render(app)
  await act(async () => { source.emit(idle) })
  expect(screen.getByRole('textbox', { name: '消息' })).toHaveTextContent(expected)
  if (newer) expect(submissionRow(text).getByText('发送失败', { exact: true })).toHaveTextContent('发送失败')
})

it.each([
  ['回执超时后重试被拒绝', '原引用'],
  ['回执超时后重试被拒绝', '较新的引用'],
  ['暂存失败后收到成功回执', '原引用'],
  ['暂存失败后收到成功回执', '较新的引用'],
] as const)('带引用的发送%s，正确处理%s', async (outcome, currentQuote) => {
  const source = controlled()
  const receipt = deferred<Awaited<ReturnType<typeof client.submitMessage>>>()
  const submitMessage = vi.fn<typeof client.submitMessage>().mockImplementationOnce(() => receipt.promise)
    .mockRejectedValueOnce(Object.assign(new Error('磁盘空间不足'), { status: 507, code: 'save_rejected' }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />)
  await act(async () => { source.emit({ ...idle, snapshot: { ...empty, messages: [{ id: 'answer', message: {
    role: 'assistant', provider: 'deepseek', api: 'openai-completions', model: 'deepseek-flash', timestamp: 1,
    content: [{ type: 'text', text: '原引用\n\n较新的引用' }], stopReason: 'stop',
  } }] } }) })
  const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(85, 40, 90, 16)] as unknown as DOMRectList)
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return this.classList.contains('composer-stack') ? new DOMRect(5, 450, 800, 110) : new DOMRect(0, 0, 810, 620)
  })
  const quota = outcome === '暂存失败后收到成功回执'
  const store = Storage.prototype.setItem
  const write = quota ? vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (this === sessionStorage) throw new DOMException('No quota', 'QuotaExceededError')
    store.call(this, key, value)
  }) : undefined
  function selectQuote(text: string) {
    const range = document.createRange()
    range.selectNodeContents(screen.getByText(text, { exact: true }))
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent(document, new Event('selectionchange'))
    fireEvent.click(screen.getByRole('button', { name: '引用追问' }))
  }
  try {
    selectQuote('原引用')
    const editor = await pasteDraft('追问正文')
    vi.useFakeTimers()
    fireEvent.keyDown(editor, { key: 'Enter' })
    expect(submitMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '> 原引用\n\n追问正文' }))
    const quoteBox = () => screen.queryByRole('group', { name: '引用内容' })
    if (quota) expect(quoteBox()).toHaveTextContent('原引用')
    if (currentQuote !== '原引用') selectQuote(currentQuote)
    if (quota) {
      const { clientMessageId } = submitMessage.mock.calls[0]![0]
      await act(async () => { receipt.resolve({ kind: 'message', sessionId, clientMessageId, userMessageId: 'saved', acceptedSeq: 1 }) })
      expect(editor.textContent).toBe('')
      if (currentQuote === '原引用') expect(quoteBox()).not.toBeInTheDocument()
      else expect(quoteBox()).toHaveTextContent(currentQuote)
    } else {
      await act(async () => { vi.advanceTimersByTime(10_000) })
      await act(async () => { fireEvent.click(screen.getByRole('button', { name: '重试发送' })) })
      expect(submitMessage.mock.calls[1]).toEqual(submitMessage.mock.calls[0])
      expect(editor).toHaveTextContent('追问正文')
      expect(quoteBox()).toHaveTextContent(currentQuote)
    }
  } finally {
    vi.useRealTimers()
    rects.mockRestore()
    bounds.mockRestore()
    write?.mockRestore()
  }
})

it.each(['刷新', '成功确认', '填写新稿后确认'] as const)('待确认请求无法写入浏览器存储时保护草稿，后续操作：%s', async scenario => {
  const source = controlled()
  const store = Storage.prototype.setItem
  const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (this: Storage, key: string, value: string) {
    if (this === sessionStorage) throw new DOMException('No quota', 'QuotaExceededError')
    store.call(this, key, value)
  })
  const receipt = deferred<Awaited<ReturnType<typeof client.submitMessage>>>()
  const submitMessage = vi.fn((_input: Parameters<typeof client.submitMessage>[0]) => receipt.promise)
  const app = <ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured} submitMessage={submitMessage} />
  const text = '浏览器空间不足时仍可编辑的原稿'
  try {
    const original = render(app)
    await act(async () => { source.emit(idle) })
    const editor = await pasteDraft(text)
    await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
    expect(submitMessage).toHaveBeenCalledTimes(1)
    expect(editor).toHaveTextContent(text)
    expect(localStorage.getItem(draftKey(sessionId))).toBe(text)
    expect(screen.getByRole('alert')).toHaveTextContent(/存储不可用|无法保存.*记录/)
    if (scenario === '刷新') {
      await act(async () => { receipt.reject(new Error('网络请求失败')) })
      original.unmount()
      render(app)
      await act(async () => { source.emit(idle) })
      expect(screen.getByRole('textbox', { name: '消息' })).toHaveTextContent(text)
    } else {
      let expected = ''
      if (scenario === '填写新稿后确认') {
        await pasteDraft('后来输入的内容')
        expect(editor).toHaveTextContent('后来输入的内容')
        expected = editor.textContent ?? ''
      }
      const input = submitMessage.mock.calls[0]![0]
      await act(async () => {
        receipt.resolve({ kind: 'message', sessionId, clientMessageId: input.clientMessageId, userMessageId: 'saved', acceptedSeq: 1 })
      })
      expect(editor.textContent).toBe(expected)
      expect(localStorage.getItem(draftKey(sessionId))).toBe(expected || null)
    }
    expect(submitMessage).toHaveBeenCalledTimes(1)
  } finally { write.mockRestore() }
})

it('刷新与扩展回执后保留保存失败，收到保存回执才清除并保持已清除', async () => {
  const source = controlled()
  const submitMessage = vi.fn<typeof client.submitMessage>()
    .mockRejectedValueOnce(Object.assign(new Error('磁盘空间不足'), { status: 507, code: 'save_rejected' }))
    .mockImplementationOnce(async input => ({ kind: 'handled', sessionId, clientMessageId: input.clientMessageId, notices: [] }))
    .mockImplementationOnce(async input => ({ kind: 'message', sessionId, clientMessageId: input.clientMessageId, userMessageId: 'saved', acceptedSeq: 1 }))
  const getModels = async () => configured
  const app = <ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={getModels} submitMessage={submitMessage} />
  const original = render(app)
  await act(async () => { source.emit(idle) })
  const editor = await pasteDraft('未能保存的原稿')
  await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
  expect(screen.getByRole('alert')).toHaveTextContent('磁盘空间不足')
  original.unmount()

  const recovered = render(app)
  await act(async () => { source.emit(idle) })
  expect(screen.getByRole('textbox', { name: '消息' })).toHaveTextContent('未能保存的原稿')
  expect(screen.getByRole('alert')).toHaveTextContent('磁盘空间不足')
  const send = async (text: string) => {
    const draft = await pasteDraft(text)
    await act(async () => { fireEvent.keyDown(draft, { key: 'Enter' }) })
  }
  await send('/extension')
  expect(screen.getByRole('alert')).toHaveTextContent('磁盘空间不足')
  await send('后来已保存')
  expect(screen.queryByText('磁盘空间不足', { exact: true })).not.toBeInTheDocument()

  recovered.unmount()
  render(app)
  await act(async () => { source.emit(idle) })
  expect(screen.queryByText('磁盘空间不足', { exact: true })).not.toBeInTheDocument()
})

it.each([
  ['deleted custom model', { provider: 'removed', modelId: 'old' }, '当前模型不可用，请重新选择。'],
  ['legacy zai mapping', { provider: 'zai', modelId: 'same-name' }, '此会话使用旧的提供方映射，请重新选择模型后继续。'],
  ['removed reasoning effort', { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'max' as const }, '当前模型不可用，请重新选择。'],
] as const)('keeps history and blocks the composer until reselection for %s', async (_case, modelSelection, message) => {
  const source = controlled()
  const getModels = async () => ({ ...configured,
    models: [...configured.models, { ...configured.models[0], provider: 'zai', id: 'same-name', name: 'Native zai' }] })
  const submitMessage = vi.fn<NonNullable<ComponentProps<typeof Page>['submitMessage']>>().mockImplementation(async request => ({
    kind: 'message', sessionId, clientMessageId: request.clientMessageId, userMessageId: 'saved', acceptedSeq: 3,
  }))
  render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={getModels} submitMessage={submitMessage} />)
  const history = [{ id: 'old', message: { role: 'user' as const, content: '已有历史', timestamp: 1 } }]
  await act(async () => source.emit({ connection: 'ready', slow: false, error: null,
    snapshot: { ...empty, seq: 1, modelSelection, messages: history } }))
  expect(await screen.findByText(message)).toBeVisible()
  expect(screen.getByText('已有历史')).toBeVisible()
  const input = screen.getByRole('textbox', { name: '消息' })
  await act(async () => {
    input.focus()
    fireEvent.paste(input, { clipboardData: { getData: () => '续聊草稿', types: ['text/plain'], items: [], files: [] } })
  })
  const send = screen.getByRole('button', { name: '发送' })
  expect(send).toBeDisabled()
  fireEvent.keyDown(input, { key: 'Enter' })
  expect(submitMessage).not.toHaveBeenCalled()
  await act(async () => source.emit({ connection: 'ready', slow: false, error: null,
    snapshot: { ...empty, seq: 2, modelSelection: { ...configured.defaultSelection, directoryVersion: 1 }, messages: history } }))
  expect(send).toBeEnabled()
  expect(input).toHaveTextContent('续聊草稿')
  expect(screen.getByText('已有历史')).toBeVisible()
  await act(async () => fireEvent.click(send))
  expect(submitMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    sessionId, ...configured.defaultSelection, directoryVersion: 1, text: '续聊草稿',
  }))
})

it('新会话跨高亮片段引用后按原草稿清空，并在正式会话重新加载项目文件', async () => {
  localStorage.removeItem(recentSessionKey)
  localStorage.setItem('agent-learning:recent-workspace', 'workspace-1')
  const source = controlled()
  const sessions: typeof sessionA[] = []
  const startSession = vi.fn<typeof client.startSession>(async input => {
    const session = { ...sessionA, id: input.clientMessageId }
    sessions.push(session)
    return { session, accepted: { kind: 'message', sessionId: session.id, clientMessageId: session.id, userMessageId: 'first', acceptedSeq: 1 } }
  })
  const files = vi.spyOn(client, 'getDirectoryListing').mockResolvedValue({
    path: '/tmp/workspace', entries: [{ name: 'answer.ts', kind: 'file' }], truncated: false,
  })
  const metadata = vi.spyOn(client, 'getSessionFileMetadata').mockResolvedValue({
    name: 'answer.ts', path: '/tmp/workspace/answer.ts', kind: 'text', version: '1', size: 17, canOpen: false, desktopAvailable: true,
  })
  const content = vi.spyOn(client, 'getSessionFileContent').mockResolvedValue('const answer = 42')
  const rects = vi.spyOn(Range.prototype, 'getClientRects').mockReturnValue([new DOMRect(85, 40, 90, 16)] as unknown as DOMRectList)
  const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 810, 620))
  try {
    render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe} getModels={async () => configured}
      getDefaultPermission={async () => 'normal'} getSessions={async () => [...sessions]} startSession={startSession} />)
    await act(async () => { source.emit({ ...idle, snapshot: null }) })
    fireEvent.click(await screen.findByRole('button', { name: '右侧栏' }))
    expect(files).not.toHaveBeenCalled()
    expect(screen.queryByRole('button', { name: '导出对话' })).toBeNull()
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(await screen.findByRole('button', { name: 'answer.ts' }))
    await waitFor(() => expect(document.querySelectorAll('.file-preview-code span').length).toBeGreaterThan(1))
    const tokens = document.querySelectorAll('.file-preview-code span')
    const range = document.createRange()
    range.setStart(tokens[0].firstChild!, 0)
    range.setEndAfter(tokens[tokens.length - 1])
    const selection = window.getSelection()!
    selection.removeAllRanges()
    selection.addRange(range)
    fireEvent(document, new Event('selectionchange'))
    fireEvent.click(screen.getByRole('button', { name: '引用追问' }))
    expect(screen.getByRole('group', { name: '引用内容' })).toHaveTextContent('const answer = 42')
    const editor = await pasteDraft('解释代码')
    await act(async () => { fireEvent.keyDown(editor, { key: 'Enter' }) })
    expect(startSession).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ text: '> const answer = 42\n\n解释代码' }))
    expect(localStorage.getItem(draftKey('new-session'))).toBeNull()
    expect(screen.queryByRole('group', { name: '引用内容' })).toBeNull()
    expect(content.mock.calls.map(call => call[0])).toEqual(['workspace:workspace-1', 'session:' + sessions[0].id])
    expect(document.querySelector('.file-preview-code')).toHaveTextContent('const answer = 42')
    expect(files.mock.calls.map(call => call[0])).toEqual(['workspace:workspace-1'])
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: '展开文件树' })) })
    expect(files.mock.calls.map(call => call[0])).toEqual(['workspace:workspace-1', 'session:' + sessions[0].id])
  } finally {
    for (const mock of [files, metadata, content, rects, bounds]) mock.mockRestore()
  }
})

it('聊天与文件面板各有顶栏，收起或关闭末页后开关回到聊天区', async () => {
  const source = controlled()
  const { container } = render(<ChatPage getWorkspaces={getConfiguredWorkspaces} subscribe={source.subscribe}
    getModels={async () => configured} getDefaultPermission={async () => 'normal'} />)
  await act(async () => { source.emit({ ...idle, snapshot: empty }) })
  const toggle = () => screen.getByRole('button', { name: '右侧栏' })
  const header = container.querySelector<HTMLElement>('.chat-view > .chat-main-frame > .chat-header')!
  expect(header).toContainElement(await screen.findByRole('button', { name: '右侧栏' }))
  fireEvent.click(toggle())
  const bar = container.querySelector('.chat-view > .file-preview-panel > .file-panel-controls')
  expect(bar).toContainElement(toggle())
  expect(header).not.toContainElement(toggle())
  for (const name of ['导出对话', '任务']) expect(within(header).getByRole('button', { name })).toHaveTextContent('')
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }))
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  const jobs = vi.spyOn(client, 'getBashJobs').mockResolvedValue([])
  try {
    const tasks = within(header).getByRole('button', { name: '任务' })
    await act(async () => { fireEvent.click(tasks) })
    const tab = screen.getByRole('tab', { selected: true })
    tab.focus()
    fireEvent.keyDown(tab, { key: 'Escape' })
    expect(tasks).toHaveAttribute('aria-expanded', 'false')
    expect(tasks).toHaveFocus()
    expect(tab).toBeInTheDocument()
  } finally { jobs.mockRestore() }
  fireEvent.keyDown(toggle(), { key: 'Escape' })
  await waitFor(() => expect(toggle()).toHaveFocus())
  expect(header).toContainElement(toggle())
  fireEvent.click(toggle())
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  fireEvent.click(screen.getAllByRole('button', { name: '关闭标签页 新标签页' })[1])
  fireEvent.click(screen.getByRole('button', { name: '关闭标签页 新标签页' }))
  expect(header).toContainElement(toggle())
  fireEvent.click(toggle())
  expect(screen.getAllByRole('tab')).toHaveLength(1)
})
