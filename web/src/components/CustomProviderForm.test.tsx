import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ModelDiscovery, ModelProviderInfo } from '@agent-learning/model'
import { afterEach, expect, it, vi } from 'vitest'
import { CustomProviderForm } from './CustomProviderForm'
import { i18n } from '../i18n/copy'

const provider: ModelProviderInfo = { id: 'lab', name: 'Lab', kind: 'custom', authMethods: ['api_key'],
  status: { state: 'configured' }, authSource: 'file', authType: 'api_key',
  definition: { baseUrl: 'https://lab.test/v1', api: 'openai-completions', models: [{ id: 'model' }] } }
const view: ModelDiscovery = { configVersion: 'latest', providers: [provider], models: [] }
const fill = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name, { exact: true }), { target: { value } })
const click = (name: string) => fireEvent.click(screen.getByRole('button', { name }))
function choose(name: string, option: string) {
  const trigger = screen.getByRole('combobox', { name })
  expect(trigger).toHaveAttribute('data-slot', 'select-trigger')
  fireEvent.keyDown(trigger, { key: 'Enter' })
  fireEvent.click(screen.getByRole('option', { name: option }))
}

afterEach(() => vi.unstubAllGlobals())

it.each([
  ['discovery_timeout', '等待端点返回模型列表超时', 'took too long'],
  ['discovery_too_large', '超过 4 MiB', 'more than 4 MiB'],
  ['discovery_redirect', '重定向了请求', 'redirected the request'],
  ['discovery_http_error', '端点返回 HTTP 403', 'returned HTTP 403'],
  ['discovery_network_error', '无法连接端点', 'Could not reach the endpoint'],
  ['discovery_invalid_response', '未返回有效的模型列表', 'did not return a valid model list'],
  ['discovery_invalid_url', '有效的 HTTP 或 HTTPS 地址', 'valid HTTP or HTTPS endpoint'],
  ['discovery_key_required', '需要填写 API Key', 'Enter an API Key'],
] as const)('renders the specific %s probe failure in both languages and retains the draft', async (errorCode, chinese, english) => {
  try {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      errorCode, error: 'Raw detail', ...(errorCode === 'discovery_http_error' && { upstreamStatus: 403 }),
    }, { status: 422 })))
    render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={vi.fn()} />)
    fill('模型 ID', 'draft/chat')
    click('获取可用模型')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(chinese)
    expect(screen.getByLabelText('模型 ID')).toHaveValue('draft/chat')
    await act(() => i18n.changeLanguage('en'))
    expect(alert).toHaveTextContent(english)
    expect(alert).not.toHaveTextContent('Raw detail')
    expect(screen.getByLabelText('Model ID')).toHaveValue('draft/chat')
    expect(screen.getByRole('button', { name: 'Remove model 1' })).toHaveAttribute('data-variant', 'destructive')
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})

it.each([
  ['zh-CN', 'CFG invalid request', '请检查提供方设置后重试'],
  ['en', '服务端校验失败', 'Check the provider settings and try again'],
] as const)('localizes a structured custom settings failure in %s', async (lang, detail, message) => {
  try {
    await act(() => i18n.changeLanguage(lang))
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ errorCode: 'invalid_settings', error: detail }, { status: 400 })))
    render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={vi.fn()} />)
    click(lang === 'en' ? 'Save' : '保存')
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent(message)
    expect(alert).not.toHaveTextContent(detail)
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})

it('imports selected models with reference defaults and drops previous discovery results after an endpoint change', async () => {
  const fetch = vi.fn(async () => Response.json({ models: [{ id: 'a', name: 'Discovered A' }, { id: 'b', name: 'Discovered B' }] }))
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={view} onCancel={vi.fn()} onChange={vi.fn()} />)
  const form = screen.getByRole('form', { name: '添加自定义提供方' })
  expect(form).toHaveClass('model-editor')
  expect(form).not.toHaveClass('provider-form')
  expect(within(form).getByLabelText('API 密钥')).toHaveAttribute('type', 'password')
  expect(screen.queryByLabelText('模型 ID')).not.toBeInTheDocument()
  fill('提供方 ID', 'new-lab')
  fill('API 地址', 'http://localhost:11434/v1')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('请至少添加一个模型')
  click('获取可用模型')
  await screen.findByText('Discovered A')
  expect(screen.getByRole('dialog', { name: '选择模型' })).toBeVisible()
  const candidate = screen.getByRole('checkbox', { name: /Discovered A/ })
  expect(candidate).toHaveAttribute('data-slot', 'checkbox')
  fireEvent.click(candidate.closest('label')!)
  expect(candidate).toBeChecked()
  click('加入所选 (1)')
  expect(screen.getByLabelText('模型 ID')).toHaveValue('a')
  expect(screen.getByLabelText('上下文窗口')).toHaveValue('128000')
  expect(screen.getByLabelText('最大输出')).toHaveValue('16384')
  click('删除模型 1')
  expect(screen.queryByLabelText('模型 ID')).not.toBeInTheDocument()
  expect(screen.getByText(/尚未添加模型/)).toBeVisible()
  click('添加模型')
  fill('模型 ID', 'manual/chat')
  choose('协议', 'anthropic-messages')
  expect(screen.queryByText('Discovered B')).not.toBeInTheDocument()
  expect(screen.getByLabelText('模型 ID')).toHaveValue('manual/chat')
  expect(fetch).toHaveBeenCalledWith('/api/providers/discover-models', expect.objectContaining({ method: 'POST',
    body: JSON.stringify({ baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' }) }))
})

it('filters and toggles only visible candidates, preserving existing capacity and rows outside discovery', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ models: [
    { id: 'model', name: 'Edited model' }, { id: 'drop', name: 'Remove this' },
    { id: 'new/a', name: 'First result' }, { id: 'new/b', name: 'Second result' },
  ] })))
  const definition = { ...provider.definition!, models: [
    { id: 'model', contextWindow: 32000, maxTokens: 2000 }, { id: 'drop' }, { id: 'unlisted' },
  ] }
  render(<CustomProviderForm discovery={view} provider={{ ...provider, definition }} editingId={provider.id} onCancel={vi.fn()} onChange={vi.fn()} />)
  click('获取可用模型')
  const dialog = within(await screen.findByRole('dialog', { name: '选择模型' }))
  expect(dialog.getByRole('checkbox', { name: /Edited model/ })).toBeChecked()
  fireEvent.click(dialog.getByRole('checkbox', { name: /Remove this/ }))
  fireEvent.change(dialog.getByRole('searchbox'), { target: { value: 'new/' } })
  fireEvent.click(dialog.getByRole('button', { name: '全选可见模型' }))
  expect(dialog.getByRole('button', { name: '加入所选 (3)' })).toBeEnabled()
  fireEvent.change(dialog.getByRole('searchbox'), { target: { value: 'Second result' } })
  fireEvent.click(dialog.getByRole('button', { name: '取消全选可见模型' }))
  fireEvent.click(dialog.getByRole('button', { name: '加入所选 (2)' }))
  expect(screen.queryByRole('dialog')).not.toBeInTheDocument()
  expect(screen.getAllByLabelText('模型 ID').map(input => (input as HTMLInputElement).value)).toEqual(['model', 'unlisted', 'new/a'])
  const first = within(screen.getByRole('group', { name: '模型 1' }))
  expect(first.getByLabelText('上下文窗口')).toHaveValue('32000')
  expect(first.getByLabelText('最大输出')).toHaveValue('2000')
})

it('requires reconfirmation after changing address and never probes with the old bound key', async () => {
  const fetch = vi.fn(async (url: string) => Response.json(url.endsWith('discover-models') ? { models: [] } : view))
  vi.stubGlobal('fetch', fetch)
  const onChange = vi.fn()
  render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={onChange} />)
  fill('API 地址', 'https://new.test/v1')
  click('保存')
  expect(await screen.findByRole('alert')).toHaveTextContent('请为当前地址和协议重新确认 Key')
  expect(fetch).not.toHaveBeenCalled()
  click('获取可用模型')
  await screen.findByText(/端点未返回可用模型/)
  expect(fetch).toHaveBeenCalledWith('/api/providers/discover-models', expect.objectContaining({
    body: JSON.stringify({ baseUrl: 'https://new.test/v1', api: 'openai-completions' }),
  }))
  fireEvent.click(within(screen.getByRole('dialog', { name: '选择模型' })).getByRole('button', { name: '取消' }))
  choose('API Key 操作', '清除 Key')
  fill('上下文窗口', '16383')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('最大输出不能超过上下文窗口')
  fill('最大输出', '8192')
  click('保存')
  await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(view))
  expect(fetch).toHaveBeenLastCalledWith('/api/custom-providers/lab', expect.objectContaining({
    method: 'PUT', body: JSON.stringify({ mode: 'edit', configVersion: 'latest',
      definition: { baseUrl: 'https://new.test/v1', api: 'openai-completions', models: [{ id: 'model', contextWindow: 16383, maxTokens: 8192 }] },
      key: { action: 'clear' } }),
  }))
})

it('aborts pending discovery when saving so a late result cannot open the picker', async () => {
  let resolveProbe!: (value: Response) => void
  let resolveSave!: (value: Response) => void
  const probe = new Promise<Response>(resolve => { resolveProbe = resolve })
  const saving = new Promise<Response>(resolve => { resolveSave = resolve })
  const fetch = vi.fn((url: string, _options: RequestInit) => url.endsWith('discover-models') ? probe : saving)
  vi.stubGlobal('fetch', fetch)
  const onChange = vi.fn()
  render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={onChange} />)
  click('获取可用模型')
  const signal = fetch.mock.calls[0][1].signal
  click('保存')
  expect(signal?.aborted).toBe(true)
  await act(async () => resolveProbe(Response.json({ models: [{ id: 'late', name: 'Late model' }] })))
  expect(screen.queryByRole('dialog', { name: '选择模型' })).not.toBeInTheDocument()
  await act(async () => resolveSave(Response.json(view)))
  expect(onChange).toHaveBeenCalledExactlyOnceWith(view)
})

it('requires a Key for Gemini discovery and save', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={view} onCancel={vi.fn()} onChange={vi.fn()} />)
  fill('提供方 ID', 'gemini-local')
  fill('API 地址', 'https://gemini.test/v1beta')
  choose('协议', 'google-generative-ai')
  click('添加模型')
  fill('模型 ID', 'gemini-test')
  click('获取可用模型')
  expect(screen.getByRole('alert')).toHaveTextContent('Gemini 需要')
  click('保存')
  expect(screen.getAllByRole('alert')).toHaveLength(2)
  expect(screen.getAllByRole('alert').every(alert => alert.textContent?.includes('Gemini 需要'))).toBe(true)
  expect(fetch).not.toHaveBeenCalled()
})

it('preserves a model draft after 409 and retries with the explicitly refreshed version', async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json({ error: 'External edit' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json(view))
  vi.stubGlobal('fetch', fetch)
  const onChange = vi.fn()
  const refresh = vi.fn(async () => ({ ...view, configVersion: 'external' }))
  render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={onChange} onRefresh={refresh} />)
  fill('模型 ID', 'draft-id')
  click('保存')
  expect(await screen.findByText(/当前草稿会保留/)).toBeVisible()
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  expect(refresh).not.toHaveBeenCalled()
  click('读取最新配置版本')
  await waitFor(() => expect(screen.getByRole('button', { name: '保存' })).toBeEnabled())
  expect(screen.getByLabelText('模型 ID')).toHaveValue('draft-id')
  click('保存')
  await waitFor(() => expect(onChange).toHaveBeenCalledExactlyOnceWith(view))
  const [initial, latest] = fetch.mock.calls.map(([, request]) => JSON.parse(request.body))
  expect(initial).toMatchObject({ configVersion: 'latest', definition: { models: [{ id: 'draft-id' }] } })
  expect(latest).toEqual({ ...initial, configVersion: 'external' })
})

it('explains server-reserved provider IDs before saving custom credentials', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={{ ...view, reservedProviderIds: ['tavily'] }} onCancel={vi.fn()} onChange={vi.fn()} />)
  fill('提供方 ID', 'tavily')
  fill('API 地址', 'https://example.test/v1')
  click('添加模型')
  fill('模型 ID', 'model')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('保留给网页工具或应用凭据')
  expect(fetch).not.toHaveBeenCalled()
})

it('keeps the original long model ID in the save request and rejects IDs over the shared limit', async () => {
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json(view))
  vi.stubGlobal('fetch', fetch)
  const onChange = vi.fn()
  render(<CustomProviderForm discovery={view} provider={provider} editingId={provider.id} onCancel={vi.fn()} onChange={onChange} />)
  const id = 'vendor/' + 'x'.repeat(502) + ':v2'
  fill('模型 ID', id + 'x')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('512')
  expect(fetch).not.toHaveBeenCalled()
  fill('模型 ID', id)
  click('保存')
  await waitFor(() => expect(onChange).toHaveBeenCalledOnce())
  const requestBody = fetch.mock.calls[0][1].body
  expect(typeof requestBody).toBe('string')
  expect(JSON.parse(requestBody as string).definition.models[0].id).toBe(id)
})

it.each(['p'.repeat(129), 'provider '])('rejects a custom provider ID outside the shared format (%s)', id => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={view} onCancel={vi.fn()} onChange={vi.fn()} />)
  fill('提供方 ID', id)
  fill('API 地址', 'https://lab.test/v1')
  click('添加模型')
  fill('模型 ID', 'model')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('1–128')
  expect(fetch).not.toHaveBeenCalled()
})
