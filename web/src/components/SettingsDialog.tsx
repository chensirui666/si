import { useEffect, useRef, useState, type ComponentProps, type FormEvent, type ReactNode } from 'react'
import { GlobeIcon, LayersIcon, PlusIcon, SettingsIcon, SlidersHorizontalIcon, UserRoundIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ModelDiscovery } from '@agent-learning/model'
import type { PermissionMode, WebSettingsView } from '@agent-learning/server/protocol'
import { deleteApiKey, saveApiKey, deleteCustomProvider, deleteWebApiKey, saveWebApiKey, saveWebSettings, getQuestionWait, saveQuestionWait } from '../chat/client'
import type { SubscribeModelOAuth } from '../chat/state'
import { loadLanguage, selectLanguage, useLanguage } from '../i18n'
import type { CopyKey } from '../i18n/en'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { InlineFeedback, RegionFeedback, useToast } from './ui/feedback'
import { ComposioSettings } from './ComposioSettings'
import { CustomProviderForm } from './CustomProviderForm'
import { ModelOAuthDialog, useModelOAuth } from './ModelOAuthDialog'
import { MemorySettings, useMemoryEdits } from './MemorySettings'
import { PermissionPicker } from './PermissionPicker'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

type ProviderFormState = {
  apiKey: string
  status: 'idle' | 'saving'
  errorMessage?: Notice
  errorTarget?: 'key' | 'searchProvider' | 'fetchProvider'
  check?: () => Promise<void>
}

type Props = {
  open: boolean
  onOpenChange: (open: boolean) => void
  openComposio?: boolean
  onCloseAutoFocus: (event: Event) => void
  initialTarget?: { section: 'models'; providerId?: string }
  discovery: ModelDiscovery | null
  modelReadError?: Notice | null
  onRetryModels?: () => Promise<ModelDiscovery | undefined>
  onChange: (discovery: ModelDiscovery) => void
  subscribeModelOAuth?: SubscribeModelOAuth
  showQuestionWait?: boolean
  permissionSettings?: {
    mode: PermissionMode | null
    busy: boolean
    readError: Notice | null
    saveError?: Notice
    onSelect(mode: PermissionMode): void
    onRetry(): void
  }
  webSettings?: WebSettingsView | null
  webSettingsError?: Notice | null
  onRetryWebSettings?: () => Promise<WebSettingsView | undefined>
  onWebSettingsChange?: (settings: WebSettingsView) => void
}

const sections = [
  { id: 'general', Icon: SlidersHorizontalIcon },
  { id: 'personalization', Icon: UserRoundIcon },
  { id: 'models', Icon: LayersIcon },
  { id: 'web', Icon: GlobeIcon },
] as const
type Section = typeof sections[number]['id']
type Editor = { kind: 'add'; providerId?: string } | { kind: 'edit'; providerId: string } | { kind: 'custom'; providerId?: never }
type Provider = ModelDiscovery['providers'][number]
const cloudAuthHelp: Partial<Record<string, CopyKey>> = {
  'cloudflare-workers-ai': 'settings.cloudflareWorkersAuth',
  'cloudflare-ai-gateway': 'settings.cloudflareGatewayAuth',
  azure: 'settings.azureAuth',
  'amazon-bedrock': 'settings.bedrockAuth',
  'google-vertex': 'settings.vertexAuth',
}
const browserAuthProviders = new Set(['openai-codex', 'anthropic', 'openrouter', 'radius'])
type WebProvider = WebSettingsView['providers'][number]
type DeleteTarget = {
  provider: Provider | WebProvider
  trigger: HTMLButtonElement
  fallback: HTMLButtonElement | null
  configVersion?: string
  oauth?: boolean
}

export function SettingsButton(props: ComponentProps<typeof Button>) {
  const { t } = useTranslation()
  return <Button className="settings-trigger" type="button" variant="ghost" aria-haspopup="dialog" {...props}>
    <SettingsIcon aria-hidden="true" /><span>{t('settings.title')}</span>
  </Button>
}

export function SettingsDialog({ open, onOpenChange, openComposio = false, onCloseAutoFocus, initialTarget, discovery, modelReadError, onRetryModels,
  onChange, subscribeModelOAuth, permissionSettings, showQuestionWait, webSettings, webSettingsError, onRetryWebSettings, onWebSettingsChange }: Props) {
  const { t, i18n } = useTranslation()
  const { language, status: languageStatus, detail: languageDetail } = useLanguage()
  const showToast = useToast()
  const memoryEdits = useMemoryEdits()
  const languageBusy = languageStatus === 'loading' || languageStatus === 'saving'
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false)
  const [previousOpen, setPreviousOpen] = useState(false)
  const [selectedSection, setSection] = useState<Section>()
  const section = selectedSection ?? (openComposio ? 'web' : 'general')
  const composioKeyInput = useRef<HTMLInputElement>(null)
  const [editor, setEditor] = useState<Editor | null>(null)
  const [form, setForm] = useState<ProviderFormState>({ apiKey: '', status: 'idle' })
  const [deleteTarget, setDeleteTarget] = useState<DeleteTarget | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [deleteError, setDeleteError] = useState<Notice>()
  const [checkDelete, setCheckDelete] = useState<() => void>()
  const [authMode, setAuthMode] = useState<'api_key' | 'oauth'>()
  const [confirmKey, setConfirmKey] = useState(false)
  const [requiresOAuthReplace, setRequiresOAuthReplace] = useState(false)
  const oauth = useModelOAuth(subscribeModelOAuth, () => { void onRetryModels?.() })
  const generation = useRef(0)
  const editorGeneration = generation.current
  const pending = useRef(false)
  const editorButton = useRef<HTMLButtonElement>(null)
  const oauthButton = useRef<HTMLButtonElement>(null)
  const modelTab = useRef<HTMLButtonElement>(null)
  const webTab = useRef<HTMLButtonElement>(null)
  const formRef = useRef<HTMLFormElement>(null)
  const configured = discovery?.providers.filter(provider => provider.kind === 'custom' || provider.status.state !== 'missing') ?? []
  const addable = discovery?.providers.filter(provider => provider.kind === 'builtin' && provider.status.state === 'missing') ?? []
  const modelProvider = discovery?.providers.find(provider => provider.id === editor?.providerId)
  const addingBuiltin = editor?.kind === 'add' && (!modelProvider || modelProvider.status.state === 'missing')
  const webProvider = webSettings?.providers.find(provider => provider.id === editor?.providerId)
  const busy = form.status !== 'idle'
  const checkingWrite = !!form.check || !!(deleteTarget && checkDelete)
  const permissionUnconfirmed = permissionSettings?.saveError?.key === 'settings.writeUnconfirmed'

  if (open !== previousOpen) {
    setPreviousOpen(open)
    if (open && initialTarget) {
      const provider = discovery?.providers.find(item => item.id === initialTarget.providerId)
      setSection(initialTarget.section)
      setEditor(provider ? { kind: provider.kind === 'builtin' && provider.status.state === 'missing' ? 'add' : 'edit', providerId: provider.id } : null)
      setAuthMode(undefined)
    }
  }

  function changeEditor(next: Editor | null) {
    generation.current++
    pending.current = false
    setEditor(next)
    setForm({ apiKey: '', status: 'idle' })
    setConfirmKey(false)
    setRequiresOAuthReplace(false)
    setAuthMode(undefined)
  }

  function navigate(next?: Section) {
    setSection(next)
    setLanguageMenuOpen(false)
    changeEditor(null)
  }

  function changeOpen(next: boolean) {
    if (!next && deleteTarget) return
    onOpenChange(next)
    navigate()
    editorButton.current = null
  }

  async function runUpdate(update: () => Promise<void>, message: CopyKey, target: ProviderFormState['errorTarget'],
    verify: () => Promise<boolean | undefined>, done?: () => void) {
    if (pending.current) return
    pending.current = true
    const current = generation.current
    setForm(previous => ({ ...previous, status: 'saving', errorMessage: undefined, errorTarget: target, check: undefined }))
    function finish() {
      setForm(previous => ({ ...previous, status: 'idle', errorMessage: undefined, check: undefined }))
      done?.()
      showToast(i18n.t(message), { tone: 'success' })
    }
    try {
      await update()
      if (current !== generation.current) return
      finish()
    } catch (error) {
      if (current !== generation.current) return
      const errorMessage = errorNotice('settings.updateFailed', error)
      if (errorMessage.key === 'settings.error.oauth_replace_required') {
        setRequiresOAuthReplace(true)
        setConfirmKey(false)
        void onRetryModels?.().catch(() => undefined)
      }
      if (!writeOutcomeUncertain(errorMessage)) {
        setForm(previous => ({ ...previous, status: 'idle', errorMessage }))
        return
      }
      async function check() {
        pending.current = true
        setForm(previous => ({ ...previous, status: 'saving', errorMessage, check }))
        try {
          const saved = await verify()
          if (current !== generation.current) return
          if (saved) finish()
          else setForm(previous => ({ ...previous, status: 'idle', errorMessage, check: saved === undefined ? check : undefined }))
        } finally {
          if (current === generation.current) pending.current = false
        }
      }
      await check()
    } finally {
      if (current === generation.current) pending.current = false
    }
  }

  function updateKey() {
    void runUpdate(async () => {
      if (section === 'web' && webProvider) {
        const settings = await saveWebApiKey(webProvider.id, form.apiKey)
        onWebSettingsChange?.(settings)
      } else if (section === 'models' && modelProvider) {
        onChange(await saveApiKey(modelProvider.id, form.apiKey, confirmKey))
      }
    }, 'settings.saved', 'key', async () => {
      const provider = section === 'web' ? webProvider : modelProvider
      const updated = section === 'web' ? await onRetryWebSettings?.() : await onRetryModels?.()
      const status = updated?.providers.find(item => item.id === provider?.id)?.status.state
      if (!status || status === 'error' || provider?.status.state === 'configured' && status === 'configured') return undefined
      return status === 'configured'
    }, () => {
      setForm({ apiKey: '', status: 'idle' })
      if (section === 'web') return
      if (document.activeElement === document.body || formRef.current?.contains(document.activeElement)) {
        const trigger = editorButton.current
        const target = trigger?.isConnected && (editor?.kind !== 'add' || addable.length > 1) ? trigger : modelTab.current
        target?.focus()
      }
      setEditor(null)
    })
  }

  async function confirmDelete(previous?: Notice) {
    if (!deleteTarget || deleting) return
    const { id } = deleteTarget.provider
    setDeleting(true)
    setDeleteError(undefined)
    setCheckDelete(undefined)
    try {
      let uncertain = previous
      if (!uncertain) {
        try {
          if (section === 'web') onWebSettingsChange?.(await deleteWebApiKey(id))
          else if (deleteTarget.configVersion !== undefined) onChange(await deleteCustomProvider(id, deleteTarget.configVersion))
          else onChange(await deleteApiKey(id))
        } catch (error) {
          const notice = errorNotice('settings.updateFailed', error)
          if (!writeOutcomeUncertain(notice)) throw error
          uncertain = notice
        }
      }
      if (uncertain) {
        setCheckDelete(() => () => { void confirmDelete(uncertain) })
        const result = section === 'web' ? await onRetryWebSettings?.() : await onRetryModels?.()
        if (deleteTarget.configVersion !== undefined && result && 'configError' in result && result.configError) {
          setDeleteError({ key: 'settings.deleteConfigUnconfirmed' })
          return
        }
        const status = result?.providers.find(provider => provider.id === id)?.status.state
        if (deleteTarget.configVersion !== undefined ? !result || status !== undefined : status !== 'missing') {
          setDeleteError(uncertain)
          if (status === 'configured') setCheckDelete(undefined)
          return
        }
        setCheckDelete(undefined)
      }
      if (editor?.providerId === id) changeEditor(null)
      setDeleteTarget(null)
      showToast(i18n.t('settings.deleted'), { tone: 'success' })
    } catch (error) {
      setDeleteError(errorNotice('settings.updateFailed', error))
    } finally {
      setDeleting(false)
    }
  }

  async function refreshDelete() {
    if (!deleteTarget || deleting) return
    setDeleting(true)
    try {
      const result = await onRetryModels?.()
      if (!result) return
      if (result.configError) setDeleteError({ key: 'settings.configRepair' })
      else if (!result.providers.some(provider => provider.id === deleteTarget.provider.id)) setDeleteTarget(null)
      else {
        setDeleteTarget({ ...deleteTarget, configVersion: result.configVersion })
        setDeleteError(undefined)
      }
    } finally { setDeleting(false) }
  }

  function updateSelection(field: 'searchProvider' | 'fetchProvider', value: string) {
    if (!webSettings) return
    const { searchProvider, fetchProvider } = webSettings
    void runUpdate(async () => {
      const settings = await saveWebSettings({ searchProvider, fetchProvider, [field]: value })
      onWebSettingsChange?.(settings)
    }, 'settings.savedWeb', field, async () => {
      const latest = await onRetryWebSettings?.()
      return latest && latest[field] === value
    })
  }

  function formFeedback(target: ProviderFormState['errorTarget']) {
    if (form.errorTarget !== target || !form.errorMessage) return
    return form.check ? <div className="feedback-with-action">
      <InlineFeedback tone="warning" role="status">{t('settings.writeUnconfirmed')}</InlineFeedback>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { void form.check?.() }}>{t('schedule.checkAgain')}</Button>
    </div> : <InlineFeedback role="alert"><NoticeText notice={form.errorMessage} /></InlineFeedback>
  }

  function save(event: FormEvent) {
    event.preventDefault()
    if (section === 'models' && (requiresOAuthReplace || modelProvider?.authType === 'oauth') && !confirmKey) return
    if (form.apiKey.trim()) updateKey()
  }

  function closeProviderEditor() {
    const trigger = editorButton.current?.isConnected ? editorButton.current : modelTab.current
    trigger?.focus()
    changeEditor(null)
  }

  function keyForm(hasKey: boolean, modeSwitch?: ReactNode, setup?: CopyKey) {
    const model = section === 'models'
    const replacingOAuth = model && (requiresOAuthReplace || modelProvider?.authType === 'oauth')
    const label = <label htmlFor="provider-key">{model ? t('settings.modelKeyLabel') : 'API Key'}</label>
    const input = <div className="provider-key-field"><Input id="provider-key" type="password" value={form.apiKey} autoComplete="off" spellCheck={false}
      disabled={busy} placeholder={t(hasKey ? 'settings.replaceKey' : 'settings.enterKey')} onChange={event => {
        if (model) setAuthMode('api_key')
        setForm(previous => ({ ...previous, apiKey: event.target.value, errorMessage: undefined, check: undefined }))
      }} /></div>
    const help = <p className="settings-help">{t('settings.keyHelp')}</p>
    return <form className={model ? 'model-connection' : 'provider-form'} ref={formRef} onSubmit={save}>
      {model ? <div className="model-field">
        <div className="model-connection-heading">{label}{modeSwitch}</div>
        {input}
        {help}
        {setup && <p className="settings-help">{t(setup)}</p>}
      </div> : <>{label}{input}{help}</>}
      {replacingOAuth && <label className="provider-confirm-key"><Checkbox checked={confirmKey}
        disabled={busy} onChange={event => setConfirmKey(event.target.checked)} />{t('settings.replaceOAuth')}</label>}
      {formFeedback('key')}
      <div className="provider-actions">
        <Button type="button" variant="secondary" disabled={busy} onClick={closeProviderEditor}>{t('common.cancel')}</Button>
        <Button type="submit" disabled={busy || !!form.check || !form.apiKey.trim() || replacingOAuth && !confirmKey}>{t(form.status === 'saving' ? 'common.saving' : 'common.save')}</Button>
      </div>
    </form>
  }

  function builtinForm(provider: Provider) {
    const supportsOAuth = provider.authMethods.includes('oauth')
    const supportsKey = provider.authMethods.includes('api_key') && provider.id !== 'openai-codex' && provider.id !== 'github-copilot'
    const signedIn = provider.authType === 'oauth'
    const defaultMode = signedIn && !requiresOAuthReplace ? 'oauth' : 'api_key'
    const showOAuth = supportsOAuth && (!supportsKey || (authMode ?? defaultMode) === 'oauth')
    const setup = cloudAuthHelp[provider.id] ?? (!provider.authMethods.length ? 'settings.cloudEnvironment' : undefined)
    const modeSwitch = supportsOAuth && supportsKey && <Button className="provider-auth-switch" type="button" size="sm" variant="ghost"
      disabled={busy || oauth.open} onClick={() => { setAuthMode(showOAuth ? 'api_key' : 'oauth'); setConfirmKey(false) }}>
      {t(showOAuth ? 'settings.useApiKey' : 'settings.useAccountSignIn')}
    </Button>
    if (!showOAuth && supportsKey) return keyForm(provider.authSource === 'file' && provider.authType === 'api_key', modeSwitch, setup)
    if (showOAuth) {
      const browser = browserAuthProviders.has(provider.id)
      return <div className="model-connection">
        <div className="model-field">
          <div className="model-connection-heading">
            <span className="model-field-label">{t('modelOAuth.accountConnection')}</span>
            {modeSwitch}
          </div>
          <p className="settings-help">{t(signedIn ? 'modelOAuth.signInAgainHelp' : browser ? 'modelOAuth.browserHelp' : 'modelOAuth.deviceHelp')}</p>
        </div>
        <div className="provider-actions">
          <Button type="button" variant="secondary" onClick={closeProviderEditor}>{t('common.cancel')}</Button>
          <Button type="button" disabled={busy || oauth.open} onClick={event => {
            oauthButton.current = event.currentTarget
            void oauth.start(provider.id)
          }}>
            {t(signedIn ? 'modelOAuth.signInAgain' : browser ? 'modelOAuth.signInBrowser' : 'modelOAuth.signIn')}
          </Button>
        </div>
      </div>
    }
    return <>
      {setup && <p className="settings-help">{t(setup)}</p>}
      <div className="provider-actions">
        <Button type="button" variant="secondary" onClick={closeProviderEditor}>{t('common.cancel')}</Button>
      </div>
    </>
  }

  function customForm(embedded = false) {
    if (!discovery) return null
    return <CustomProviderForm key={editor?.providerId ?? 'create'} embedded={embedded}
      provider={modelProvider} editingId={editor?.providerId} discovery={discovery} onRefresh={onRetryModels}
      onCancel={closeProviderEditor} onChange={result => {
        onChange(result)
        if (editorGeneration !== generation.current) return
        closeProviderEditor()
        showToast(i18n.t('settings.customSaved'), { tone: 'success' })
      }} />
  }

  function providerCard(provider: Provider | WebProvider) {
    const web = section === 'web'
    const model = 'kind' in provider ? provider : undefined
    const custom = model?.kind === 'custom'
    const blocked = custom && !!discovery?.configError
    const localOAuth = model?.authSource === 'file' && model.authType === 'oauth'
    const deletable = web ? provider.status.state === 'configured'
      : custom || model?.authSource === 'file' || provider.status.state === 'error'
    const expanded = !addingBuiltin && editor?.providerId === provider.id
    const status = t(`settings.${provider.status.state}`)
    const cardStyle = web ? '' : expanded ? ' model-editor' : ' model-provider-row'
    return <article className={`provider-row${cardStyle}`} key={provider.id} aria-label={provider.name}>
      <div className="provider-row-heading">
        <span>{provider.name} <span className="provider-status" data-status={provider.status.state} role="img" aria-label={status} title={status} />
          {model?.authSource && <small className="provider-auth-source">{t(model.authSource === 'file'
            ? localOAuth ? 'settings.authOAuth' : 'settings.authKey' : model.authSource === 'environment' ? 'settings.authEnvironment' : 'settings.authLocal')}</small>}</span>
        <div className="provider-row-actions">
          <Button variant="secondary" size="sm" disabled={busy || blocked} aria-expanded={expanded}
            aria-label={web ? t('settings.editProvider', { name: provider.name }) : undefined} onClick={event => {
              editorButton.current = event.currentTarget
              changeEditor(expanded ? null : { kind: 'edit', providerId: provider.id })
            }}>{t('common.edit')}</Button>
          {deletable && <Button variant="destructive" size="sm" disabled={busy || blocked} onClick={event => {
            if (pending.current) return
            setDeleteError(undefined)
            setCheckDelete(undefined)
            setDeleteTarget({
              provider, trigger: event.currentTarget,
              ...(custom && { configVersion: discovery?.configVersion }),
              oauth: localOAuth,
              fallback: web ? event.currentTarget.parentElement?.querySelector('button[aria-expanded]') ?? webTab.current : modelTab.current,
            })
          }}>{t(localOAuth ? 'modelOAuth.signOut' : 'common.delete')}</Button>}
        </div>
      </div>
      {provider.status.state === 'error' && <InlineFeedback role="alert">{web ? provider.status.message : t('settings.error.credentials')}</InlineFeedback>}
      {provider.status.state === 'needs-confirmation' && <InlineFeedback tone="warning" role="status">
        {t(provider.id === 'zai' ? 'settings.zaiReconfigure' : 'settings.confirmEndpointKey')}
      </InlineFeedback>}
      {model?.authSource === 'environment' && !model.authMethods.length && <p className="settings-help">{t('settings.cloudEnvironment')}</p>}
      {expanded && (web ? keyForm(provider.status.state === 'configured') : custom ? customForm(true) : model && builtinForm(model))}
    </article>
  }

  function modelProviderCards() {
    const cards = configured.map(providerCard)
    if (editor?.kind === 'edit' && !modelProvider) {
      cards.push(<article key={editor.providerId} className="provider-row model-editor" aria-label={editor.providerId}>{customForm(true)}</article>)
    }
    return cards
  }

  return <><Dialog open={open} onOpenChange={changeOpen}>
    <DialogContent className="settings-dialog" onCloseAutoFocus={onCloseAutoFocus} onOpenAutoFocus={event => {
      const target = initialTarget ? formRef.current?.querySelector('input') ?? modelTab.current
        : openComposio ? composioKeyInput.current : null
      if (!target) return
      event.preventDefault()
      target.focus()
    }} onEscapeKeyDown={event => {
      if (!deleteTarget || oauth.open) return
      event.preventDefault()
      if (!deleting) setDeleteTarget(null)
    }}>
      <DialogTitle className="settings-title">{t('settings.title')}</DialogTitle>
      <DialogDescription className="sr-only">{t('settings.description')}</DialogDescription>
      <h3 className="settings-section-title">{t(`settings.${section}`)}</h3>
      <nav className="settings-nav" aria-label={t('settings.sections')}>
        {sections.map(({ id, Icon }) => <Button key={id} ref={id === 'models' ? modelTab : id === 'web' ? webTab : undefined} variant="ghost"
          aria-current={section === id ? 'true' : undefined} onClick={() => { if (section !== id) navigate(id) }}>
          <Icon aria-hidden="true" />{t(`settings.${id}`)}
        </Button>)}
      </nav>
      <section key={section} className="settings-content" aria-label={t(`settings.${section}`)}>
        {section === 'general' ? <>
          <div className="settings-option-row">
            <label htmlFor="settings-language">{t('settings.language')}</label>
            <Select value={language} open={languageMenuOpen && !languageBusy} onOpenChange={next => {
              if (!next || !languageBusy) setLanguageMenuOpen(next)
            }} onValueChange={value => {
              if (!languageBusy && (value === 'en' || value === 'zh-CN')) void selectLanguage(value)
            }}>
              <SelectTrigger id="settings-language" aria-disabled={languageBusy || undefined}><SelectValue /></SelectTrigger>
              <SelectContent align="end">
                <SelectItem value="en" lang="en">English</SelectItem>
                <SelectItem value="zh-CN" lang="zh-CN">简体中文</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {languageStatus === 'saving' && <p className="settings-help" role="status">{t('settings.language.saving')}</p>}
          {languageStatus === 'readFailed' && <RegionFeedback notice={{ key: 'settings.language.readFailed', detail: languageDetail }}
            populated onRetry={() => { void loadLanguage() }} />}
          {(languageStatus === 'saveFailed' || languageStatus === 'unconfirmed') && <InlineFeedback
            tone={languageStatus === 'unconfirmed' ? 'warning' : 'error'} role="alert">
            <NoticeText notice={{ key: `settings.language.${languageStatus}`, detail: languageDetail }} />
          </InlineFeedback>}
          {showQuestionWait && <QuestionWaitSetting />}
          {permissionSettings && <>
            <div className="settings-option-row">
              <div>
                <label htmlFor="settings-permission">{t('permission.label')}</label>
                <p className="settings-help">{t('permission.defaultHelp')}</p>
              </div>
              <PermissionPicker id="settings-permission" mode={permissionSettings.mode}
                disabled={permissionSettings.busy || permissionUnconfirmed || !!permissionSettings.readError} onSelect={permissionSettings.onSelect} />
            </div>
            {permissionSettings.busy && <p className="settings-help" role="status">{t('permission.saving')}</p>}
            {permissionSettings.saveError ? <div className="feedback-with-action">
              <InlineFeedback role={permissionUnconfirmed ? 'status' : 'alert'} tone={permissionUnconfirmed ? 'warning' : 'error'}>
                <NoticeText notice={permissionSettings.saveError} />
              </InlineFeedback>
              {(permissionUnconfirmed || permissionSettings.readError) && <Button variant="outline" size="sm" disabled={permissionSettings.busy}
                onClick={permissionSettings.onRetry}>{t('schedule.checkAgain')}</Button>}
            </div> : permissionSettings.readError && <RegionFeedback notice={permissionSettings.readError}
              populated={permissionSettings.mode !== null} onRetry={permissionSettings.onRetry} />}
          </>}
        </> : section === 'personalization' ? <MemorySettings edits={memoryEdits} /> : section === 'web' ? <>
          {webSettingsError && !checkingWrite && <RegionFeedback notice={webSettingsError} populated={!!webSettings} onRetry={() => { void onRetryWebSettings?.() }} />}
          {!webSettings && !webSettingsError && <p className="settings-help">{t('settings.webLoading')}</p>}
          {webSettings && <>
            <section className="web-settings-group" aria-labelledby="web-tools-heading">
              <h4 id="web-tools-heading">{t('settings.webTools')}</h4>
              <div className="web-provider-selections">
                {([
                  { field: 'searchProvider', capability: 'search', label: 'settings.search' },
                  { field: 'fetchProvider', capability: 'fetch', label: 'settings.fetch' },
                ] as const).map(({ field, capability, label }) => <div key={field}>
                  <div className="settings-option-row">
                    <label htmlFor={field}>{t(label)}</label>
                    <Select value={webSettings[field]} disabled={busy || !!form.check} onValueChange={value => updateSelection(field, value)}>
                      <SelectTrigger id={field}><SelectValue /></SelectTrigger>
                      <SelectContent>
                        {webSettings.providers.filter(provider => provider.capabilities.includes(capability)).map(provider => <SelectItem key={provider.id} value={provider.id}>{provider.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                  {formFeedback(field)}
                </div>)}
              </div>
            </section>
            <section className="web-settings-group" aria-labelledby="web-providers-heading">
              <h4 id="web-providers-heading">{t('settings.webProviders')}</h4>
              <p className="settings-help">{t('settings.webProviderHelp')}</p>
              <div className="provider-list">{webSettings.providers.map(providerCard)}</div>
            </section>
          </>}
          <ComposioSettings initiallyExpanded={openComposio && !selectedSection} inputRef={composioKeyInput} />
        </> : <>
          <p className="settings-help">{t('settings.modelHelp')}</p>
          {discovery?.configError && <InlineFeedback role="alert" tone="warning">
            {t('settings.configRepair')}
          </InlineFeedback>}
          {discovery?.credentialFileError && <InlineFeedback role="alert">{t('settings.credentialFileUnreadable')}</InlineFeedback>}
          {modelReadError && !checkingWrite && <RegionFeedback notice={modelReadError} populated={!!discovery?.providers.length} onRetry={() => { void onRetryModels?.() }} />}
          <div className="provider-list">{modelProviderCards()}</div>
          <div className="provider-add-actions">
            <Button className="provider-add" variant="outline" aria-expanded={addingBuiltin} disabled={busy || (!addable.length && !addingBuiltin)} onClick={event => {
              editorButton.current = event.currentTarget
              changeEditor(addingBuiltin ? null : { kind: 'add', providerId: addable[0]?.id })
            }}><PlusIcon aria-hidden="true" />{t('settings.addProvider')}</Button>
            <Button className="provider-add" variant="outline" aria-expanded={editor?.kind === 'custom'}
              disabled={busy || !discovery || !!discovery.configError} onClick={event => {
                editorButton.current = event.currentTarget
                changeEditor(editor?.kind === 'custom' ? null : { kind: 'custom' })
              }}><PlusIcon aria-hidden="true" />{t('settings.addCustomProvider')}</Button>
          </div>
          {addingBuiltin && <div className="model-editor">
            <div className="model-field model-provider-choice">
              <label htmlFor="model-provider">{t('settings.provider')}</label>
              <Select value={modelProvider?.id ?? ''} disabled={busy || !addable.length} onValueChange={providerId => changeEditor({ kind: 'add', providerId })}>
                <SelectTrigger id="model-provider"><SelectValue placeholder={t('settings.chooseProvider')} /></SelectTrigger>
                <SelectContent>
                  {addable.map(provider => <SelectItem key={provider.id} value={provider.id}>{provider.name}</SelectItem>)}
                </SelectContent>
              </Select>
            </div>
            {!addable.length && <p className="settings-help">{t('settings.noProviders')}</p>}
            {modelProvider && builtinForm(modelProvider)}
          </div>}
          {editor?.kind === 'custom' && customForm()}
        </>}
      </section>
      {deleteTarget && <Dialog open onOpenChange={next => {
        if (!next && !deleting) setDeleteTarget(null)
      }}>
        <DialogContent className="provider-delete-dialog" overlayClassName="provider-delete-overlay" closeLabel={t('common.close')}
          onCloseAutoFocus={event => {
            event.preventDefault()
            const { trigger, fallback } = deleteTarget
            const focusTarget = trigger.isConnected ? trigger : fallback
            focusTarget?.focus()
          }}>
          <DialogTitle>{t(deleteTarget.oauth ? 'modelOAuth.signOutTitle' : 'settings.deleteTitle', { name: deleteTarget.provider.name })}</DialogTitle>
          <DialogDescription>{t(section === 'web' ? 'settings.deleteWebDescription' : deleteTarget.configVersion !== undefined
            ? 'settings.deleteCustomDescription' : 'settings.deleteModelDescription', { name: deleteTarget.provider.name })}</DialogDescription>
          {checkDelete ? <div className="feedback-with-action">
            <InlineFeedback tone="warning" role="status">{t(deleteError?.key === 'settings.deleteConfigUnconfirmed'
              ? deleteError.key : 'settings.writeUnconfirmed')}</InlineFeedback>
            <Button variant="outline" size="sm" disabled={deleting} onClick={checkDelete}>{t('schedule.checkAgain')}</Button>
          </div> : deleteError?.status === 409 && deleteTarget.configVersion !== undefined ? <div className="feedback-with-action">
            <InlineFeedback tone="warning" role="alert">{t('settings.configConflict')}</InlineFeedback>
            <Button variant="outline" size="sm" disabled={deleting} onClick={() => void refreshDelete()}>{t('settings.reloadConfig')}</Button>
          </div> : deleteError && <InlineFeedback role="alert"><NoticeText notice={deleteError} /></InlineFeedback>}
          <div className="provider-actions">
            <Button variant="secondary" disabled={deleting} onClick={() => setDeleteTarget(null)}>{t('common.cancel')}</Button>
            <Button variant="destructive" disabled={deleting || !!checkDelete || deleteTarget.configVersion !== undefined
              && (!!discovery?.configError || deleteError?.status === 409)} onClick={() => void confirmDelete()}>
              {t(deleting ? 'common.deleting' : deleteTarget.oauth ? 'modelOAuth.signOut' : 'common.delete')}
            </Button>
          </div>
        </DialogContent>
      </Dialog>}
    </DialogContent>
  </Dialog><ModelOAuthDialog login={oauth} providerName={discovery?.providers.find(provider => provider.id === oauth.provider)?.name ?? oauth.provider}
    onCloseAutoFocus={event => {
      if (!open) { onCloseAutoFocus(event); return }
      event.preventDefault()
      if (oauthButton.current?.isConnected && !oauthButton.current.disabled) oauthButton.current.focus()
      else modelTab.current?.focus()
    }}
    onPickProvider={() => {
      oauth.close()
      navigate('models')
      if (addable.length) changeEditor({ kind: 'add', providerId: addable[0].id })
      onOpenChange(true)
    }} /></>
}

function QuestionWaitSetting() {
  const { t } = useTranslation()
  const [timeout, setTimeout] = useState<120 | -1>()
  const [busy, setBusy] = useState(true)
  const [error, setError] = useState<Notice>()
  const [unconfirmed, setUnconfirmed] = useState<120 | -1>()
  const [attempt, retry] = useState(0)
  useEffect(() => {
    let active = true
    void getQuestionWait().then(result => {
      if (active) {
        setTimeout(result.timeout)
        setError(undefined)
      }
    }, error => {
      if (active) setError(errorNotice('question.setting', error))
    }).finally(() => { if (active) setBusy(false) })
    return () => { active = false }
  }, [attempt])

  async function select(value: 120 | -1, checkOnly = false) {
    setBusy(true)
    setError(undefined)
    try {
      if (!checkOnly) {
        try {
          setTimeout((await saveQuestionWait(value)).timeout)
          return
        } catch (error) {
          const notice = errorNotice('question.settingSaveFailed', error)
          if (!writeOutcomeUncertain(notice)) {
            setError(notice)
            return
          }
        }
      }
      setUnconfirmed(value)
      const latest = await getQuestionWait().catch(() => undefined)
      if (!latest) return
      setTimeout(latest.timeout)
      setUnconfirmed(undefined)
      if (latest.timeout !== value) setError({ key: 'settings.updateFailed' })
    } finally {
      setBusy(false)
    }
  }

  return <>
    <div className="settings-option-row">
      <label htmlFor="settings-question-wait">{t('question.setting')}</label>
      <Select value={timeout === undefined ? '' : String(timeout)} disabled={busy || timeout === undefined || unconfirmed !== undefined}
        onValueChange={value => { if (value === '120' || value === '-1') void select(value === '120' ? 120 : -1) }}>
        <SelectTrigger id="settings-question-wait"><SelectValue /></SelectTrigger>
        <SelectContent align="end">
          <SelectItem value="120">{t('question.settingTimed')}</SelectItem>
          <SelectItem value="-1">{t('question.settingForever')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    {unconfirmed !== undefined ? <div className="feedback-with-action">
      <InlineFeedback tone="warning" role="status">{t('question.settingSaveFailed')}</InlineFeedback>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => { void select(unconfirmed, true) }}>{t('schedule.checkAgain')}</Button>
    </div> : error && (timeout === undefined ? <RegionFeedback notice={error} populated={false} onRetry={() => {
      setBusy(true)
      retry(value => value + 1)
    }} /> : <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>)}
  </>
}
