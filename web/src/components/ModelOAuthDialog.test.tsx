import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ModelLoginState } from '@agent-learning/server/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import type { SubscribeModelOAuth } from '../chat/state'
import { i18n } from '../i18n/copy'
import { ModelOAuthDialog, useModelOAuth } from './ModelOAuthDialog'

const loginId = 'fixture-login'
const key = 'model-oauth-login-id'
const state: ModelLoginState = { loginId, providerId: 'openai-codex', version: 2, status: 'waiting',
  notice: { type: 'device_code', message: 'Use the device code', url: 'https://provider.test/device', code: 'TEST-DEVICE' },
  prompt: { promptId: 'prompt-1', type: 'secret', message: 'Secret response' } }

function Harness({ subscribe, done }: { subscribe?: SubscribeModelOAuth; done?: () => void }) {
  const login = useModelOAuth(subscribe, done)
  return <>
    <button onClick={() => void login.start('openai-codex')}>Start</button>
    <ModelOAuthDialog login={login} onCloseAutoFocus={() => {}} onPickProvider={() => {}} />
  </>
}

afterEach(() => { vi.unstubAllGlobals(); sessionStorage.clear() })

it('recovers with only the login ID, submits the current prompt, and keeps the newer socket result', async () => {
  let notify!: (update: ModelLoginState) => void
  const subscribe: SubscribeModelOAuth = (id, update) => {
    expect(id).toBe(loginId)
    notify = update
    return vi.fn()
  }
  let resolveRead!: (response: Response) => void
  let resolveResponse!: (response: Response) => void
  const fetched = new Promise<Response>(resolve => { resolveRead = resolve })
  const responded = new Promise<Response>(resolve => { resolveResponse = resolve })
  const fetch = vi.fn((path: string) => path.endsWith('/respond') ? responded : fetched)
  vi.stubGlobal('fetch', fetch)
  sessionStorage.setItem(key, loginId)
  const done = vi.fn()
  render(<Harness subscribe={subscribe} done={done} />)
  await act(async () => notify(state))
  expect(screen.getByText('TEST-DEVICE')).toBeVisible()
  expect(screen.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', 'https://provider.test/device')
  await act(async () => resolveRead(Response.json({ ...state, version: 1, prompt: undefined })))
  const answer = screen.getByLabelText('Secret response')
  expect(answer).toHaveAttribute('type', 'password')
  fireEvent.change(answer, { target: { value: 'fixture-answer' } })
  fireEvent.click(screen.getByRole('button', { name: '提交答复' }))
  expect(fetch).toHaveBeenLastCalledWith('/api/oauth/fixture-login/respond', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ promptId: 'prompt-1', answer: 'fixture-answer' }),
  }))
  expect(Object.entries(sessionStorage)).toEqual([[key, loginId]])
  expect(localStorage.length).toBe(0)
  await act(async () => notify({ loginId, providerId: state.providerId, version: 4, status: 'done' }))
  await act(async () => resolveResponse(Response.json({ ...state, version: 3 })))
  expect(screen.getByRole('status')).toHaveTextContent('登录成功')
  expect(screen.queryByDisplayValue('fixture-answer')).not.toBeInTheDocument()
  expect(done).toHaveBeenCalledOnce()
  fireEvent.click(screen.getAllByRole('button', { name: '关闭' }).at(-1)!)
  await waitFor(() => expect(sessionStorage.getItem(key)).toBeNull())
})

it('cancellation displays the actual terminal state returned by the server', async () => {
  const fetch = vi.fn(async (_path: string, options: RequestInit) => Response.json(options.method === 'DELETE'
    ? { loginId, providerId: state.providerId, version: 3, status: 'done' } : state))
  vi.stubGlobal('fetch', fetch)
  sessionStorage.setItem(key, loginId)
  render(<Harness />)
  await screen.findByLabelText('Secret response')
  fireEvent.click(screen.getByRole('button', { name: '取消授权' }))
  expect(await screen.findByText('登录成功。')).toBeVisible()
  expect(fetch).toHaveBeenLastCalledWith('/api/oauth/fixture-login', expect.objectContaining({ method: 'DELETE' }))
})

it('translates the same terminal error when switching between English and Chinese', async () => {
  try {
    await act(() => i18n.changeLanguage('en'))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...state, status: 'failed', errorCode: 'port_busy', error: '授权回调端口正被占用',
    })))
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('The authorization callback port is in use')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/[\u4e00-\u9fff]/)
    await act(() => i18n.changeLanguage('zh-CN'))
    expect(screen.getByRole('alert')).toHaveTextContent('授权回调端口正被占用')
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})

it('renders a localized HTTP start failure even when the server includes legacy detail', async () => {
  try {
    await act(() => i18n.changeLanguage('en'))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      errorCode: 'provider_busy', error: '该提供方正在登录',
    }, { status: 409 })))
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: 'Start' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('A login or credential update is in progress for this provider')
    expect(screen.getByRole('dialog')).not.toHaveTextContent(/[\u4e00-\u9fff]/)
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})

it('shows the Codex callback fallback alongside the manual prompt', async () => {
  sessionStorage.setItem(key, loginId)
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({
    ...state, noticeCode: 'port_busy_manual', prompt: { ...state.prompt, type: 'manual_code' },
  })))
  render(<Harness />)
  expect(await screen.findByText(/本地回调端口已被占用/)).toBeVisible()
  expect(screen.getByLabelText('Secret response')).toBeEnabled()
})
