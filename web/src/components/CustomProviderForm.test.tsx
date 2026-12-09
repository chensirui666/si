import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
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
  fill('API 地址', 'http://localhost:11434/v1')
  click('获取可用模型')
  await screen.findByText('Discovered A')
  fireEvent.click(screen.getByRole('checkbox', { name: /Discovered A/ }))
  click('导入选中的模型')
  expect(screen.getByLabelText('模型 ID')).toHaveValue('a')
  expect(screen.getByLabelText('上下文窗口')).toHaveValue('128000')
  expect(screen.getByLabelText('最大输出')).toHaveValue('16384')
  fill('协议', 'anthropic-messages')
  expect(screen.queryByText('Discovered B')).not.toBeInTheDocument()
  expect(screen.getByLabelText('模型 ID')).toHaveValue('a')
  expect(fetch).toHaveBeenCalledWith('/api/providers/discover-models', expect.objectContaining({ method: 'POST',
    body: JSON.stringify({ baseUrl: 'http://localhost:11434/v1', api: 'openai-completions' }) }))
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
  fill('API Key 操作', 'clear')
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

it('requires a Key for Gemini discovery and save', async () => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={view} onCancel={vi.fn()} onChange={vi.fn()} />)
  fill('提供方 ID', 'gemini-local')
  fill('API 地址', 'https://gemini.test/v1beta')
  fill('协议', 'google-generative-ai')
  click('获取可用模型')
  expect(screen.getByRole('alert')).toHaveTextContent('Gemini 需要')
  click('保存')
  expect(screen.getAllByRole('alert')).toHaveLength(2)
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
  expect(JSON.parse(String(fetch.mock.calls[0][1].body)).definition.models[0].id).toBe(id)
})

it.each(['p'.repeat(129), 'provider '])('rejects a custom provider ID outside the shared format (%s)', id => {
  const fetch = vi.fn()
  vi.stubGlobal('fetch', fetch)
  render(<CustomProviderForm discovery={view} onCancel={vi.fn()} onChange={vi.fn()} />)
  fill('提供方 ID', id)
  fill('API 地址', 'https://lab.test/v1')
  fill('模型 ID', 'model')
  click('保存')
  expect(screen.getByRole('alert')).toHaveTextContent('1–128')
  expect(fetch).not.toHaveBeenCalled()
})
