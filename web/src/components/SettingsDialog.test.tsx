import { useRef, useState, type ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDiscovery } from '@agent-learning/model'
import { deleteApiKey, deleteCustomProvider, openModelsConfig, saveApiKey } from '../chat/client'
import { i18n } from '../i18n/copy'
import { RequestError } from '../i18n/messages'
import { SettingsButton, SettingsDialog } from './SettingsDialog'

vi.mock('../chat/client', () => ({
  saveApiKey: vi.fn(), deleteApiKey: vi.fn(), deleteCustomProvider: vi.fn(), openModelsConfig: vi.fn(),
  getComposioSettings: async () => ({ configured: false }),
}))
const missing: ModelDiscovery = { configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'missing' } }] }
const configured: ModelDiscovery = { configVersion: 'test-version', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 65_536 }], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' } }], defaultSelection: { provider: 'deepseek', modelId: 'deepseek-flash' } }
type SettingsTarget = ComponentProps<typeof SettingsDialog>['initialTarget']

function Harness({ initial = missing, recoveryTarget, onRetryModels }: {
  initial?: ModelDiscovery; recoveryTarget?: SettingsTarget; onRetryModels?: () => Promise<ModelDiscovery>
}) {
  const [discovery, setDiscovery] = useState(initial)
  const [open, setOpen] = useState(false)
  const [initialTarget, setInitialTarget] = useState<SettingsTarget>()
  const trigger = useRef<HTMLButtonElement>(null)
  function showSettings(button: HTMLButtonElement, target?: SettingsTarget) {
    trigger.current = button
    setInitialTarget(target)
    setOpen(true)
  }
  return <>
    <SettingsButton onClick={event => showSettings(event.currentTarget)} />
    {recoveryTarget && <button onClick={event => showSettings(event.currentTarget, recoveryTarget)}>前往模型设置</button>}
    <SettingsDialog initialTarget={initialTarget} discovery={discovery} onChange={setDiscovery} onRetryModels={onRetryModels} open={open} onOpenChange={setOpen} onCloseAutoFocus={event => {
      event.preventDefault()
      trigger.current?.focus()
    }} />
  </>
}
async function openEditor(configured = false) {
  fireEvent.click(screen.getByRole('button', { name: '设置' }))
  const dialog = await screen.findByRole('dialog', { name: '设置' })
  fireEvent.click(within(dialog).getByRole('button', { name: '模型' }))
  if (configured) fireEvent.click(screen.getByRole('button', { name: '编辑' }))
  else {
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    fireEvent.keyDown(screen.getByRole('combobox', { name: '提供方' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'DeepSeek' }))
  }
  return screen.getByLabelText('API Key')
}
beforeEach(() => vi.resetAllMocks())
describe('SettingsDialog', () => {
  const unreadable: ModelDiscovery = {
    configVersion: 'test-version', models: [], providers: [{ ...missing.providers[0], status: { state: 'error', message: '凭据读取失败' } }],
  }
  it.each([{ status: '未配置', initial: missing }, { status: '读取失败', initial: unreadable }])(
    '从恢复入口预选状态为$status的提供方，聚焦密钥并在关闭后返回入口', async ({ initial }) => {
      render(<Harness initial={initial} recoveryTarget={{ section: 'models', providerId: 'deepseek' }} />)
      const recovery = screen.getByRole('button', { name: '前往模型设置' })
      fireEvent.click(recovery)
      const dialog = within(await screen.findByRole('dialog', { name: '设置' }))
      expect(dialog.getByRole('combobox', { name: '提供方' })).toHaveTextContent('DeepSeek')
      expect(dialog.getByLabelText('API Key')).toHaveFocus()
      fireEvent.click(dialog.getByRole('button', { name: '关闭设置' }))
      await waitFor(() => expect(recovery).toHaveFocus())

      fireEvent.click(screen.getByRole('button', { name: /^设置$/ }))
      expect(screen.getByRole('button', { name: '通用设置' })).toHaveAttribute('aria-current', 'true')
      expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
    },
  )
  it('从恢复入口展开已配置的目标卡片，取消编辑后聚焦模型分类', () => {
    render(<Harness initial={configured} recoveryTarget={{ section: 'models', providerId: 'deepseek' }} />)
    fireEvent.click(screen.getByRole('button', { name: '前往模型设置' }))
    const card = within(screen.getByRole('article', { name: 'DeepSeek' }))
    expect(card.getByLabelText('API Key')).toHaveFocus()
    fireEvent.click(card.getByRole('button', { name: '取消' }))
    expect(screen.getByRole('button', { name: '模型' })).toHaveFocus()
  })
  it('目标提供方不在目录中时打开模型设置并聚焦模型分类', () => {
    render(<Harness recoveryTarget={{ section: 'models', providerId: 'removed-provider' }} />)
    fireEvent.click(screen.getByRole('button', { name: '前往模型设置' }))
    expect(screen.getByRole('button', { name: '模型' })).toHaveFocus()
    expect(screen.getByRole('button', { name: '添加提供方' })).toBeEnabled()
  })
  it('在所选提供方卡片内编辑，取消后仍可查看其他提供方', async () => {
    render(<Harness initial={{ ...configured, providers: [...configured.providers, {
      id: 'moonshotai-cn', name: 'Moonshot AI CN', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' },
    }] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    const card = screen.getByRole('article', { name: 'DeepSeek' })
    const edit = within(card).getByRole('button', { name: '编辑' })
    fireEvent.click(edit)
    expect(screen.getByRole('article', { name: 'Moonshot AI CN' })).toBeVisible()
    fireEvent.change(within(card).getByLabelText('API Key'), { target: { value: 'discarded-key' } })
    fireEvent.click(within(card).getByRole('button', { name: '取消' }))
    expect(edit).toHaveFocus()
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
    fireEvent.click(edit)
    expect(within(card).getByLabelText('API Key')).toHaveValue('')
  })
  it('离开卡片后收到的保存结果仍更新列表，保留当前编辑内容', async () => {
    const discovery: ModelDiscovery = { ...configured, providers: [...configured.providers, {
      id: 'moonshotai-cn', name: 'Moonshot AI CN', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' },
    }] }
    let complete!: (value: ModelDiscovery) => void
    vi.mocked(saveApiKey).mockImplementation(() => new Promise(resolve => { complete = resolve }))
    render(<Harness initial={discovery} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    const card = (name: string) => within(screen.getByRole('article', { name }))
    fireEvent.click(card('DeepSeek').getByRole('button', { name: '编辑' }))
    fireEvent.change(card('DeepSeek').getByLabelText('API Key'), { target: { value: 'submitted-key' } })
    fireEvent.click(card('DeepSeek').getByRole('button', { name: '保存' }))
    fireEvent.click(screen.getByRole('button', { name: '配置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(card('Moonshot AI CN').getByRole('button', { name: '编辑' }))
    fireEvent.change(card('Moonshot AI CN').getByLabelText('API Key'), { target: { value: 'current-key' } })
    await act(async () => complete({ ...discovery, providers: discovery.providers.map(provider =>
      provider.id === 'deepseek' ? { ...provider, name: 'DeepSeek Updated' } : provider) }))
    expect(card('DeepSeek Updated').getByRole('button', { name: '编辑' })).toBeVisible()
    expect(card('Moonshot AI CN').getByLabelText('API Key')).toHaveValue('current-key')
    expect(screen.queryByText(/已保存在本机/)).not.toBeInTheDocument()
  })
  it('保存仅提交新 Key，清空输入并说明只保存在本机', async () => {
    vi.mocked(saveApiKey).mockResolvedValue(configured)
    render(<Harness />)
    const input = await openEditor()
    expect(input).toHaveAttribute('type', 'password')
    fireEvent.change(input, { target: { value: 'fake-private-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(saveApiKey).toHaveBeenCalledExactlyOnceWith('deepseek', 'fake-private-key', false))
    expect(await screen.findByText(/已保存在本机/)).toBeVisible()
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('fake-private-key')).not.toBeInTheDocument()
    expect(window.localStorage.length).toBe(0)
  })
  it('已配置不回填 Key，支持替换与删除', async () => {
    vi.mocked(saveApiKey).mockResolvedValue(configured)
    vi.mocked(deleteApiKey).mockRejectedValueOnce(new Error('无法删除凭据')).mockResolvedValueOnce(missing)
    render(<Harness initial={configured} />)
    const input = await openEditor(true)
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { value: 'replacement-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(screen.getByLabelText('API Key')).toHaveValue('')
    const card = within(screen.getByRole('article', { name: 'DeepSeek' }))
    expect(card.queryByText('已配置')).not.toBeInTheDocument()
    expect(card.getByRole('img', { name: '已配置' })).toBeInTheDocument()
    expect(screen.getByLabelText('API Key').closest('form')).not.toContainElement(card.getByRole('button', { name: /^删除$/ }))
    fireEvent.change(screen.getByLabelText('API Key'), { target: { value: 'unsubmitted-key' } })
    fireEvent.click(card.getByRole('button', { name: /^删除$/ }))
    const confirm = within(await screen.findByRole('dialog', { name: '删除 DeepSeek？' }))
    expect(deleteApiKey).not.toHaveBeenCalled()
    expect(confirm.getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(confirm.getByRole('button', { name: '取消' }))
    expect(deleteApiKey).not.toHaveBeenCalled()
    expect(screen.getByLabelText('API Key')).toHaveValue('unsubmitted-key')
    fireEvent.click(card.getByRole('button', { name: /^删除$/ }))
    const reopened = within(await screen.findByRole('dialog', { name: '删除 DeepSeek？' }))
    fireEvent.click(reopened.getByRole('button', { name: /^删除$/ }))
    expect(await reopened.findByRole('alert')).toHaveTextContent('无法删除凭据')
    expect(screen.queryByText('已删除本机配置')).not.toBeInTheDocument()
    fireEvent.click(reopened.getByRole('button', { name: /^删除$/ }))
    expect(await screen.findByText('已删除本机配置')).toBeVisible()
    expect(deleteApiKey).toHaveBeenNthCalledWith(1, 'deepseek')
    expect(deleteApiKey).toHaveBeenNthCalledWith(2, 'deepseek')
    expect(screen.queryByRole('article', { name: 'DeepSeek' })).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '添加提供方' })).toBeVisible()
  })
  it('失败不报保存成功，关闭清空输入并恢复入口焦点', async () => {
    vi.mocked(saveApiKey).mockRejectedValue(new Error('无法写入模型凭据文件'))
    render(<Harness />)
    const input = await openEditor()
    fireEvent.change(input, { target: { value: 'unsaved-private-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法写入模型凭据文件')
    expect(input).toHaveValue('unsaved-private-key')
    expect(screen.queryByText(/已保存在本机/)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '关闭设置' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).not.toBeInTheDocument())
    expect(screen.getByRole('button', { name: '设置' })).toHaveFocus()
    expect(await openEditor()).toHaveValue('')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })
  it('keeps a lost delete receipt unconfirmed while config is corrupt and rechecks without resending', async () => {
    const initial: ModelDiscovery = { ...configured, providers: [{
      ...configured.providers[0], id: 'gateway', name: 'Gateway', kind: 'custom',
      definition: { baseUrl: 'http://localhost/v1', api: 'openai-completions', models: [{ id: 'local' }] },
    }] }
    const retry = vi.fn().mockResolvedValueOnce({ ...missing, configError: 'Invalid JSON.' }).mockResolvedValueOnce(missing)
    vi.mocked(deleteCustomProvider).mockRejectedValueOnce(new RequestError({ key: 'request.network' }))
    try {
      render(<Harness initial={initial} onRetryModels={retry} />)
      fireEvent.click(screen.getByRole('button', { name: '设置' }))
      fireEvent.click(screen.getByRole('button', { name: '模型' }))
      fireEvent.click(within(screen.getByRole('article', { name: 'Gateway' })).getByRole('button', { name: '删除' }))
      const dialog = within(screen.getByRole('dialog', { name: '删除 Gateway？' }))
      fireEvent.click(dialog.getByRole('button', { name: '删除' }))
      await waitFor(() => expect(dialog.getByRole('status')).toHaveTextContent('models.json 存在错误，无法确认是否已删除。'))
      expect(dialog.getByRole('button', { name: '删除' })).toBeDisabled()
      expect(screen.queryByText('已删除本机配置')).not.toBeInTheDocument()
      await act(() => i18n.changeLanguage('en'))
      expect(dialog.getByRole('status')).toHaveTextContent('Could not confirm deletion because models.json has an error.')
      fireEvent.click(dialog.getByRole('button', { name: 'Check again' }))
      expect(await screen.findByText('Removed from local settings')).toBeVisible()
      expect(deleteCustomProvider).toHaveBeenCalledExactlyOnceWith('gateway', initial.configVersion)
    } finally { await act(() => i18n.changeLanguage('zh-CN')) }
  })
  it('配置错误仍可进入设置且不能宣称未配置或已验证', async () => {
    render(<Harness initial={{ configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'error', message: '模型凭据 JSON 格式错误' } }] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: '模型' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('无法读取或验证提供方凭据')
    expect(screen.getByRole('button', { name: '添加提供方' })).toBeVisible()
  })

  it('配置损坏时禁用自定义保存入口，打开失败后显示固定路径', async () => {
    vi.mocked(openModelsConfig).mockResolvedValue({ opened: false, path: '/tmp/fixed/models.json' })
    render(<Harness initial={{ ...configured, configError: 'models.json contains invalid JSON.' }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '模型' }))
    expect(dialog.getByRole('alert')).toHaveTextContent('请先修复 models.json')
    expect(dialog.getByRole('alert')).not.toHaveTextContent('contains invalid JSON')
    expect(dialog.getByRole('button', { name: '添加自定义提供方' })).toBeDisabled()
    expect(dialog.getByRole('button', { name: '添加提供方' })).toBeEnabled()
    fireEvent.click(dialog.getByRole('button', { name: '打开 models.json' }))
    expect(await dialog.findByText('/tmp/fixed/models.json')).toBeVisible()
    expect(openModelsConfig).toHaveBeenCalledExactlyOnceWith()
  })

  it('显式确认后才能用 API Key 替换本机 OAuth', async () => {
    const anthropic = { ...configured.providers[0], id: 'anthropic', name: 'Anthropic',
      authType: 'oauth' as const, authMethods: ['api_key', 'oauth'] as const }
    const initial: ModelDiscovery = { ...configured, providers: [{ ...anthropic, authMethods: [...anthropic.authMethods] }] }
    vi.mocked(saveApiKey).mockResolvedValue(initial)
    render(<Harness initial={initial} />)
    const input = await openEditor(true)
    expect(screen.getByRole('button', { name: '重新通过 OAuth 登录' })).toBeEnabled()
    expect(screen.getByRole('button', { name: '退出登录' })).toBeEnabled()
    fireEvent.change(input, { target: { value: 'replacement' } })
    const save = screen.getByRole('button', { name: '保存' })
    expect(save).toBeDisabled()
    expect(saveApiKey).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('checkbox', { name: /替换当前 OAuth/ }))
    fireEvent.click(save)
    await waitFor(() => expect(saveApiKey).toHaveBeenCalledExactlyOnceWith('anthropic', 'replacement', true))
  })

  it('refreshes a stale tab and preserves the draft until the user confirms replacing OAuth', async () => {
    vi.mocked(saveApiKey).mockRejectedValueOnce(new RequestError({ key: 'settings.error.oauth_replace_required', status: 409 }))
      .mockResolvedValueOnce(configured)
    const refresh = vi.fn(async () => configured)
    render(<Harness initial={configured} onRetryModels={refresh} />)
    const input = await openEditor(true)
    fireEvent.change(input, { target: { value: 'draft-key' } })
    const save = screen.getByRole('button', { name: '保存' })
    fireEvent.click(save)
    expect(await screen.findByRole('alert')).toHaveTextContent('已有 OAuth 登录')
    expect(input).toHaveValue('draft-key')
    expect(refresh).toHaveBeenCalledOnce()
    expect(save).toBeDisabled()
    fireEvent.click(screen.getByRole('checkbox', { name: /替换当前 OAuth/ }))
    fireEvent.click(save)
    await waitFor(() => expect(saveApiKey).toHaveBeenLastCalledWith('deepseek', 'draft-key', true))
  })

  it('translates config warnings without exposing the diagnostic in either language', async () => {
    try {
      render(<Harness initial={{ ...configured, configError: 'Raw diagnostic' }} />)
      fireEvent.click(screen.getByRole('button', { name: '设置' }))
      fireEvent.click(screen.getByRole('button', { name: '模型' }))
      expect(screen.getByRole('alert')).toHaveTextContent('请先修复 models.json')
      await act(() => i18n.changeLanguage('en'))
      expect(screen.getByRole('alert')).toHaveTextContent('Repair models.json before editing')
      expect(screen.getByRole('alert')).not.toHaveTextContent('Raw diagnostic')
    } finally { await act(() => i18n.changeLanguage('zh-CN')) }
  })

  it('按提供方 ID 搜索并分别展示 OpenAI Key 和 OpenAI Codex OAuth', async () => {
    const base = missing.providers[0]
    render(<Harness initial={{ ...missing, providers: [
      base,
      { ...base, id: 'openai', name: 'OpenAI' },
      { ...base, id: 'openai-codex', name: 'OpenAI Codex', authMethods: ['oauth'] },
    ] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    fireEvent.change(screen.getByRole('searchbox', { name: '搜索内置提供方' }), { target: { value: 'openai' } })
    const select = screen.getByRole('combobox', { name: '提供方' })
    fireEvent.keyDown(select, { key: 'Enter' })
    expect(screen.queryByRole('option', { name: 'DeepSeek' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI' }))
    expect(screen.getByLabelText('API Key')).toBeVisible()
    expect(screen.queryByRole('button', { name: '通过 OAuth 登录' })).not.toBeInTheDocument()
    fireEvent.keyDown(select, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI Codex' }))
    expect(screen.queryByLabelText('API Key')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '通过 OAuth 登录' })).toBeVisible()
  })
})

it.each([
  ['cloudflare-workers-ai', /CLOUDFLARE_ACCOUNT_ID/],
  ['cloudflare-ai-gateway', /CLOUDFLARE_GATEWAY_ID/],
  ['azure', /AZURE_OPENAI_DEPLOYMENT_NAME_MAP/],
  ['amazon-bedrock', /AWS_PROFILE.*AWS_REGION/],
  ['google-vertex', /GOOGLE_CLOUD_PROJECT.*GOOGLE_CLOUD_LOCATION/],
] as const)('explains the cloud configuration while editing the %s key', async (id, help) => {
  render(<Harness initial={{ ...configured, providers: [{ ...configured.providers[0], id, name: id }] }} />)
  expect(await openEditor(true)).toBeVisible()
  expect(screen.getByText(help)).toBeVisible()
})
