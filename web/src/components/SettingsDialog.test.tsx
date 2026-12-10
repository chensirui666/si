import { useRef, useState, type ComponentProps } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ModelDiscovery } from '@agent-learning/model'
import type { WebSettingsView } from '@agent-learning/server/protocol'
import { deleteApiKey, deleteCustomProvider, saveApiKey, saveCustomProvider, saveWebSettings } from '../chat/client'
import { i18n } from '../i18n/copy'
import { RequestError } from '../i18n/messages'
import { SettingsButton, SettingsDialog } from './SettingsDialog'
import { ToastProvider } from './ui/feedback'

vi.mock('../chat/client', () => ({
  saveApiKey: vi.fn(), deleteApiKey: vi.fn(), deleteCustomProvider: vi.fn(),
  getModels: vi.fn(), saveCustomProvider: vi.fn(), saveWebSettings: vi.fn(),
  getComposioSettings: async () => ({ configured: false }),
}))
const missing: ModelDiscovery = { configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'missing' } }] }
const configured: ModelDiscovery = { configVersion: 'test-version', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 65_536 }], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' } }], defaultSelection: { provider: 'deepseek', modelId: 'deepseek-flash' } }
type SettingsTarget = ComponentProps<typeof SettingsDialog>['initialTarget']

function Harness({ initial = missing, recoveryTarget, onRetryModels, initialWebSettings }: {
  initial?: ModelDiscovery; recoveryTarget?: SettingsTarget; onRetryModels?: () => Promise<ModelDiscovery>
  initialWebSettings?: WebSettingsView
}) {
  const [discovery, setDiscovery] = useState(initial)
  const [webSettings, setWebSettings] = useState(initialWebSettings)
  const [open, setOpen] = useState(false)
  const [initialTarget, setInitialTarget] = useState<SettingsTarget>()
  const trigger = useRef<HTMLButtonElement>(null)
  function showSettings(button: HTMLButtonElement, target?: SettingsTarget) {
    trigger.current = button
    setInitialTarget(target)
    setOpen(true)
  }
  return <ToastProvider>
    <SettingsButton onClick={event => showSettings(event.currentTarget)} />
    {recoveryTarget && <button onClick={event => showSettings(event.currentTarget, recoveryTarget)}>前往模型设置</button>}
    <SettingsDialog initialTarget={initialTarget} discovery={discovery} onChange={setDiscovery} onRetryModels={onRetryModels}
      webSettings={webSettings} onWebSettingsChange={setWebSettings} open={open} onOpenChange={setOpen} onCloseAutoFocus={event => {
      event.preventDefault()
      trigger.current?.focus()
    }} />
  </ToastProvider>
}
async function expectSuccessToast(message: string | RegExp) {
  const text = await screen.findByText(message)
  expect(text.closest('.feedback-toast')).toHaveAttribute('role', 'status')
  expect(text.closest('[data-tone]')).toHaveAttribute('data-tone', 'success')
  expect(screen.getByRole('dialog')).not.toContainElement(text)
  expect(document.querySelector('.configuration-success')).toBeNull()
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
  return screen.getByLabelText('API 密钥')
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
      if (initial === missing) expect(dialog.getByRole('combobox', { name: '提供方' })).toHaveTextContent('DeepSeek')
      else expect(dialog.getByRole('article', { name: 'DeepSeek' }).querySelector('form')).toBeInTheDocument()
      expect(dialog.getByLabelText('API 密钥')).toHaveFocus()
      fireEvent.click(dialog.getByRole('button', { name: '关闭设置' }))
      await waitFor(() => expect(recovery).toHaveFocus())

      fireEvent.click(screen.getByRole('button', { name: /^设置$/ }))
      expect(screen.getByRole('button', { name: '通用设置' })).toHaveAttribute('aria-current', 'true')
      expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    },
  )
  it('从恢复入口展开已配置的目标卡片，取消编辑后聚焦模型分类', () => {
    render(<Harness initial={configured} recoveryTarget={{ section: 'models', providerId: 'deepseek' }} />)
    fireEvent.click(screen.getByRole('button', { name: '前往模型设置' }))
    const card = within(screen.getByRole('article', { name: 'DeepSeek' }))
    expect(card.getByLabelText('API 密钥')).toHaveFocus()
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
    fireEvent.change(within(card).getByLabelText('API 密钥'), { target: { value: 'discarded-key' } })
    fireEvent.click(within(card).getByRole('button', { name: '取消' }))
    expect(edit).toHaveFocus()
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    fireEvent.click(edit)
    expect(within(card).getByLabelText('API 密钥')).toHaveValue('')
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
    fireEvent.change(card('DeepSeek').getByLabelText('API 密钥'), { target: { value: 'submitted-key' } })
    fireEvent.click(card('DeepSeek').getByRole('button', { name: '保存' }))
    fireEvent.click(screen.getByRole('button', { name: '配置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(card('Moonshot AI CN').getByRole('button', { name: '编辑' }))
    fireEvent.change(card('Moonshot AI CN').getByLabelText('API 密钥'), { target: { value: 'current-key' } })
    await act(async () => complete({ ...discovery, providers: discovery.providers.map(provider =>
      provider.id === 'deepseek' ? { ...provider, name: 'DeepSeek Updated' } : provider) }))
    expect(card('DeepSeek Updated').getByRole('button', { name: '编辑' })).toBeVisible()
    expect(card('Moonshot AI CN').getByLabelText('API 密钥')).toHaveValue('current-key')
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
    await expectSuccessToast(/已保存在本机/)
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    expect(screen.queryByDisplayValue('fake-private-key')).not.toBeInTheDocument()
    expect(window.localStorage.length).toBe(0)
  })
  it('替换已配置的 Key 后可重新编辑，表单不回填 Key', async () => {
    vi.mocked(saveApiKey).mockResolvedValue(configured)
    render(<Harness initial={configured} />)
    const input = await openEditor(true)
    expect(input).toHaveValue('')
    fireEvent.change(input, { target: { value: 'replacement-key' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await waitFor(() => expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(screen.getByLabelText('API 密钥')).toHaveValue('')
  })
  it('仅在确认删除成功后显示提醒，取消删除时保留 Key 草稿', async () => {
    vi.mocked(deleteApiKey).mockRejectedValueOnce(new Error('无法删除凭据')).mockResolvedValueOnce(missing)
    render(<Harness initial={configured} />)
    await openEditor(true)
    const card = within(screen.getByRole('article', { name: 'DeepSeek' }))
    expect(card.queryByText('已配置')).not.toBeInTheDocument()
    expect(card.getByRole('img', { name: '已配置' })).toBeInTheDocument()
    expect(screen.getByLabelText('API 密钥').closest('form')).not.toContainElement(card.getByRole('button', { name: /^删除$/ }))
    fireEvent.change(screen.getByLabelText('API 密钥'), { target: { value: 'unsubmitted-key' } })
    fireEvent.click(card.getByRole('button', { name: /^删除$/ }))
    const confirm = within(await screen.findByRole('dialog', { name: '删除 DeepSeek？' }))
    expect(deleteApiKey).not.toHaveBeenCalled()
    expect(confirm.getByRole('button', { name: '取消' })).toHaveFocus()
    fireEvent.click(confirm.getByRole('button', { name: '取消' }))
    expect(deleteApiKey).not.toHaveBeenCalled()
    expect(screen.getByLabelText('API 密钥')).toHaveValue('unsubmitted-key')
    fireEvent.click(card.getByRole('button', { name: /^删除$/ }))
    const reopened = within(await screen.findByRole('dialog', { name: '删除 DeepSeek？' }))
    fireEvent.click(reopened.getByRole('button', { name: /^删除$/ }))
    expect(await reopened.findByRole('alert')).toHaveTextContent('无法删除凭据')
    expect(screen.queryByText('已删除本机配置')).not.toBeInTheDocument()
    fireEvent.click(reopened.getByRole('button', { name: /^删除$/ }))
    await expectSuccessToast('已删除本机配置')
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
      await expectSuccessToast('Removed from local settings')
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

  it('配置损坏时禁用自定义保存入口，保留内置认证入口', () => {
    render(<Harness initial={{ ...missing, configError: 'models.json contains invalid JSON.' }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    const dialog = within(screen.getByRole('dialog'))
    fireEvent.click(dialog.getByRole('button', { name: '模型' }))
    expect(dialog.getByRole('alert')).toHaveTextContent('请先修复 models.json')
    expect(dialog.getByRole('alert')).not.toHaveTextContent('contains invalid JSON')
    expect(dialog.getByRole('button', { name: '添加自定义提供方' })).toBeDisabled()
    expect(dialog.getByRole('button', { name: '添加提供方' })).toBeEnabled()
  })

  it('显式确认后才能用 API Key 替换本机 OAuth', async () => {
    const anthropic = { ...configured.providers[0], id: 'anthropic', name: 'Anthropic',
      authType: 'oauth' as const, authMethods: ['api_key', 'oauth'] as const }
    const initial: ModelDiscovery = { ...configured, providers: [{ ...anthropic, authMethods: [...anthropic.authMethods] }] }
    vi.mocked(saveApiKey).mockResolvedValue(initial)
    render(<Harness initial={initial} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '编辑' }))
    expect(screen.getByRole('button', { name: '重新登录' })).toBeEnabled()
    expect(screen.getByText('重新授权以刷新此账号的连接。')).toBeVisible()
    expect(screen.getByRole('button', { name: '退出登录' })).toBeEnabled()
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: '改用 API 密钥' }))
    expect(screen.queryByRole('button', { name: '重新登录' })).not.toBeInTheDocument()
    const input = screen.getByLabelText('API 密钥')
    fireEvent.change(input, { target: { value: 'replacement' } })
    const save = screen.getByRole('button', { name: '保存' })
    expect(save).toBeDisabled()
    expect(saveApiKey).not.toHaveBeenCalled()
    const replacement = screen.getByRole('checkbox', { name: /替换当前 OAuth/ })
    expect(replacement).toHaveAttribute('data-slot', 'checkbox')
    fireEvent.click(replacement.closest('label')!)
    expect(replacement).toBeChecked()
    fireEvent.click(save)
    await waitFor(() => expect(saveApiKey).toHaveBeenCalledExactlyOnceWith('anthropic', 'replacement', true))
  })

  it('通过统一提醒确认自定义提供方保存', async () => {
    vi.mocked(saveCustomProvider).mockResolvedValue(configured)
    render(<Harness />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加自定义提供方' }))
    fireEvent.change(screen.getByLabelText('提供方 ID'), { target: { value: 'fixture' } })
    fireEvent.change(screen.getByLabelText('API 地址'), { target: { value: 'http://localhost/v1' } })
    fireEvent.click(screen.getByRole('button', { name: '添加模型' }))
    fireEvent.change(screen.getByLabelText('模型 ID'), { target: { value: 'fixture/chat' } })
    fireEvent.click(screen.getByRole('button', { name: '保存' }))
    await expectSuccessToast('自定义提供方已保存。')
    expect(saveCustomProvider).toHaveBeenCalledOnce()
  })

  it('在提供方行内编辑自定义模型，外部删除后仍保留草稿', () => {
    const provider = { ...configured.providers[0], id: 'gateway', name: 'Gateway', kind: 'custom' as const,
      definition: { baseUrl: 'http://localhost/v1', api: 'openai-completions' as const, models: [{ id: 'local' }] } }
    const props = {
      initialTarget: { section: 'models' as const, providerId: provider.id },
      open: true, onOpenChange: vi.fn(), onCloseAutoFocus: vi.fn(), onChange: vi.fn(),
    }
    const page = (discovery: ModelDiscovery) => <ToastProvider><SettingsDialog {...props} discovery={discovery} /></ToastProvider>
    const { rerender } = render(page({ ...configured, providers: [provider] }))
    const card = screen.getByRole('article', { name: 'Gateway' })
    const form = within(card).getByRole('form', { name: '编辑自定义提供方' })
    expect(card).toHaveClass('model-editor')
    expect(form).not.toHaveClass('model-editor')
    fireEvent.change(within(form).getByLabelText('模型 ID'), { target: { value: 'edited/local' } })
    rerender(page(missing))
    expect(screen.getByLabelText('模型 ID')).toHaveValue('edited/local')
    expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  })

  it('通过统一提醒确认退出本机 OAuth', async () => {
    const signedIn: ModelDiscovery = { ...configured, providers: [{
      ...configured.providers[0], id: 'anthropic', name: 'Anthropic', authType: 'oauth', authMethods: ['oauth', 'api_key'],
    }] }
    vi.mocked(deleteApiKey).mockResolvedValue(missing)
    render(<Harness initial={signedIn} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }))
    const confirm = within(screen.getByRole('dialog', { name: '退出 Anthropic 登录？' }))
    fireEvent.click(confirm.getByRole('button', { name: '退出登录' }))
    await expectSuccessToast('已删除本机配置')
    expect(deleteApiKey).toHaveBeenCalledExactlyOnceWith('anthropic')
  })

  it('通过统一提醒确认网页工具服务商保存', async () => {
    const initialWebSettings: WebSettingsView = { searchProvider: 'first', fetchProvider: 'first', providers: [
      { id: 'first', name: 'First', capabilities: ['search', 'fetch'], status: { state: 'missing' } },
      { id: 'second', name: 'Second', capabilities: ['search'], status: { state: 'missing' } },
    ] }
    const saved = { ...initialWebSettings, searchProvider: 'second' }
    vi.mocked(saveWebSettings).mockResolvedValue(saved)
    render(<Harness initialWebSettings={initialWebSettings} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '配置' }))
    fireEvent.keyDown(screen.getByRole('combobox', { name: '网页搜索' }), { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'Second' }))
    await expectSuccessToast('网页服务商选择已保存在本机')
    expect(saveWebSettings).toHaveBeenCalledExactlyOnceWith({ searchProvider: 'second', fetchProvider: 'first' })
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

  it('只列尚未配置的内置提供方，每次展示一种认证方式', async () => {
    const base = missing.providers[0]
    render(<Harness initial={{ ...missing, providers: [
      configured.providers[0],
      { ...base, id: 'openai', name: 'OpenAI' },
      { ...base, id: 'openai-codex', name: 'OpenAI Codex', authMethods: ['oauth'] },
      { ...base, id: 'github-copilot', name: 'GitHub Copilot', authMethods: ['api_key', 'oauth'] },
      { ...base, id: 'anthropic', name: 'Anthropic', authMethods: ['api_key', 'oauth'] },
    ] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    expect(screen.queryByRole('searchbox')).not.toBeInTheDocument()
    const select = screen.getByRole('combobox', { name: '提供方' })
    expect(select).toHaveTextContent('OpenAI')
    fireEvent.keyDown(select, { key: 'Enter' })
    expect(screen.queryByRole('option', { name: 'DeepSeek' })).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI' }))
    expect(screen.getByLabelText('API 密钥')).toBeVisible()
    expect(screen.queryByRole('button', { name: '使用浏览器登录' })).not.toBeInTheDocument()
    fireEvent.keyDown(select, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'OpenAI Codex' }))
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: '使用浏览器登录' })).toBeVisible()
    fireEvent.keyDown(select, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'GitHub Copilot' }))
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '使用账号登录' })).toBeVisible()
    expect(screen.queryByRole('button', { name: '改用 API 密钥' })).not.toBeInTheDocument()
    fireEvent.keyDown(select, { key: 'Enter' })
    fireEvent.click(screen.getByRole('option', { name: 'Anthropic' }))
    expect(screen.getByLabelText('API 密钥')).toBeVisible()
    expect(screen.queryByRole('button', { name: '使用浏览器登录' })).not.toBeInTheDocument()
    const switchMode = screen.getByRole('button', { name: '改用账号登录' })
    expect(switchMode.parentElement).toContainElement(screen.getByText('API 密钥'))
    fireEvent.click(switchMode)
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: '使用浏览器登录' })).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '改用 API 密钥' }))
    expect(screen.getByLabelText('API 密钥')).toBeVisible()
  })

  it.each([
    ['openai-codex', '使用浏览器登录', '官方授权页面'],
    ['github-copilot', '使用账号登录', '设备验证码'],
  ])('%s 的账号连接提示与实际登录方式一致', (id, action, help) => {
    render(<Harness initial={{ ...missing, providers: [{
      ...missing.providers[0], id, authMethods: ['oauth'],
    }] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    expect(screen.getByText('账号连接')).toBeVisible()
    expect(screen.getByText(new RegExp(help))).toBeVisible()
    expect(screen.getByRole('button', { name: action })).toHaveAttribute('data-variant', 'default')
  })

  it.each([
    ['openrouter', '使用浏览器登录'], ['radius', '使用浏览器登录'], ['kimi-coding', '使用账号登录'],
    ['xai', '使用账号登录'], ['meta', '使用账号登录'],
  ])('%s 的双模入口默认展示 API 密钥，切换后展示对应的账号按钮', (id, action) => {
    render(<Harness initial={{ ...missing, providers: [{
      ...missing.providers[0], id, authMethods: ['api_key', 'oauth'],
    }] }} />)
    fireEvent.click(screen.getByRole('button', { name: '设置' }))
    fireEvent.click(screen.getByRole('button', { name: '模型' }))
    fireEvent.click(screen.getByRole('button', { name: '添加提供方' }))
    expect(screen.getByLabelText('API 密钥')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: '改用账号登录' }))
    expect(screen.queryByLabelText('API 密钥')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: action })).toBeVisible()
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
