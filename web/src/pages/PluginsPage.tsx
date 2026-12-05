import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronLeftIcon, DownloadIcon, EllipsisIcon, LoaderCircleIcon, PlugIcon, PlusIcon, SettingsIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ManagedSkillView, McpServerView, PluginView } from '@agent-learning/server/protocol'
import { deletePlugin, enablePlugin, installPlugin, updatePlugin } from '../chat/client'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { InlineFeedback, ToastProvider, useToast } from '../components/ui/feedback'
import { SidebarDismiss } from '../components/ui/sidebar'
import { Switch } from '../components/ui/switch'
import { AppConnections } from './AppConnections'
import { PluginAppRow, PluginIcon } from './PluginAppRow'
import { mcpStatus, needsMcpSetup, PluginMcpSettings, type McpConnectionIssue, type McpConnectionTarget, type McpTarget } from './PluginMcpSettings'
import { PluginSettings, type PluginTab } from './PluginSettings'
import { PluginSkills } from './PluginSkills'
import './plugins.css'

export type PluginSelection = { kind: 'catalog' }
  | { kind: 'official'; id: string; fromSettings?: boolean }
  | { kind: 'app'; id: string }
  | { kind: 'settings'; tab: PluginTab; service?: McpTarget }

type PluginCatalog = {
  plugins: PluginView[] | null
  selection: PluginSelection
  onSelect(value: PluginSelection): void
}

function pluginCopy(plugin: PluginView, language: string) {
  return (!language.startsWith('zh') && plugin.english) || plugin
}

function firstMcpSetup(plugin: PluginView, servers: McpServerView[] | null) {
  if (!plugin.enabled) return
  let pending = false
  let issue: McpConnectionIssue | undefined
  for (const component of plugin.mcp) {
    const server = component.serverId ? servers?.find(item => item.id === component.serverId) : undefined
    if (component.serverId && !server) {
      pending = true
      continue
    }
    const target = { id: component.id, pluginId: plugin.id, serverId: component.serverId }
    const status = mcpStatus(server, component)
    if (needsMcpSetup(status)) return { target }
    switch (status) {
      case 'unavailable':
        issue ??= { target, notice: { key: 'plugins.status.unavailable', detail: server?.error ?? component.error } }
        break
      case 'preparing':
      case 'not_connected':
      case 'connecting':
      case 'recovering':
      case 'authorizing':
        pending = true
        break
    }
  }
  if (pending) return 'pending' as const
  if (issue) return { issue }
}

const catalogGroups = [
  { name: 'web', ids: ['browser', 'sentry'] },
  { name: 'development', ids: ['gitlab', 'vercel', 'cloudflare', 'github', 'superpowers'] },
  { name: 'collaboration', ids: ['notion', 'linear', 'clickup', 'atlassian'] },
  { name: 'data', ids: ['supabase', 'stripe'] },
]
const categoryNames: Record<string, string> = {
  'developer tools': 'plugins.group.development',
  productivity: 'plugins.group.collaboration',
  'data & analytics': 'plugins.group.data',
}

function OfficialPluginCatalog({ plugins, busy, onOpen, onToggle }: {
  plugins: PluginView[]
  busy: boolean
  onOpen(id: string): void
  onToggle(plugin: PluginView, enabled: boolean): void
}) {
  const { t, i18n } = useTranslation()
  const catalogId = useId()
  const groups = new Map<string, PluginView[]>()
  for (const plugin of plugins) {
    if (!plugin.available) continue
    const knownGroup = catalogGroups.find(group => group.ids.includes(plugin.id))
    const category = knownGroup ? t(`plugins.group.${knownGroup.name}`)
      : plugin.category ? t(categoryNames[plugin.category.toLowerCase()] ?? plugin.category) : t('plugins.group.development')
    const entries = groups.get(category) ?? []
    entries.push(plugin)
    groups.set(category, entries)
  }

  if (!groups.size) return <p className="settings-help">{t('plugins.noCatalog')}</p>
  return <div className="plugins-catalog">
    {[...groups].map(([category, entries], index) => {
      const headingId = `${catalogId}-${index}`
      return <section className="plugin-group" key={category}>
        <h2 id={headingId}>{category}</h2>
        <ul className="plugins-grid" role="list" aria-labelledby={headingId}>
          {entries.map(plugin => {
            const copy = pluginCopy(plugin, i18n.language)
            const summary = t(`plugins.summary.${plugin.id}`, { defaultValue: copy.description })
            return <PluginAppRow key={plugin.id} name={copy.name} description={summary}
              icon={<PluginIcon src={plugin.logoUrl} fallbackSrc={plugin.composerIconUrl} />}
              onOpen={() => onOpen(plugin.id)}
              trailing={!plugin.installed && <PlusIcon className="plugin-row-add" aria-hidden="true" strokeWidth={1.5} />}
              action={plugin.installed && <Switch className="plugin-row-toggle" checked={plugin.enabled} disabled={busy}
                aria-label={t('mcp.toggle', { name: copy.name })} onCheckedChange={enabled => onToggle(plugin, enabled)} />} />
          })}
        </ul>
      </section>
    })}
  </div>
}

export function PluginsSidebar({ plugins, selection, onSelect }: PluginCatalog) {
  const { t, i18n } = useTranslation()
  return <div className="plugins-sidebar">
    <SidebarDismiss><Button variant={selection.kind === 'catalog' ? 'secondary' : 'ghost'} className="sidebar-section-action"
      aria-current={selection.kind === 'catalog' ? 'page' : undefined} onClick={() => onSelect({ kind: 'catalog' })}>
      <PlugIcon aria-hidden="true" /><span>{t('plugins.catalog')}</span>
    </Button></SidebarDismiss>
    <nav className="plugins-installed" aria-label={t('plugins.installed')}>
      <h2>{t('plugins.installed')}</h2>
      {plugins?.filter(plugin => plugin.installed).map(plugin => {
        const selected = selection.kind === 'official' && selection.id === plugin.id
        return <SidebarDismiss key={plugin.id}><Button variant={selected ? 'secondary' : 'ghost'} className="plugins-nav-button"
          aria-current={selected ? 'page' : undefined} onClick={() => onSelect({ kind: 'official', id: plugin.id })}>
          <PluginIcon src={plugin.composerIconUrl} fallbackSrc={plugin.logoUrl} /><span>{pluginCopy(plugin, i18n.language).name}</span>
        </Button></SidebarDismiss>
      })}
    </nav>
  </div>
}

type Props = PluginCatalog & {
  hidden: boolean
  error: Notice | null
  servers: McpServerView[] | null
  skillRevision: number
  refreshServers(options?: { requireCurrent?: boolean }): Promise<McpServerView[] | undefined>
  refreshPlugins(): Promise<PluginView[] | undefined>
  onPluginChange(view: PluginView): void
  onSkillChanged(): void
  onRemoved(id: string): void
  openComposioSettings(trigger: HTMLButtonElement): void
}

export function PluginsPage(props: Props) {
  return <ToastProvider visible={!props.hidden}>
    <PluginsPageContent {...props} />
  </ToastProvider>
}

function PluginsPageContent({ plugins, servers, selection, onSelect, refreshServers, refreshPlugins, onPluginChange, onSkillChanged, onRemoved,
  error, hidden, skillRevision, openComposioSettings }: Props) {
  const { t, i18n } = useTranslation()
  const showToast = useToast()
  const [removing, setRemoving] = useState<PluginView>()
  const [notice, setNotice] = useState<Notice>()
  const [busy, setBusy] = useState(false)
  const [connection, setConnection] = useState<McpConnectionTarget>()
  const [installIssue, setInstallIssue] = useState<McpConnectionIssue>()
  const detailSwitch = useRef<HTMLButtonElement>(null)
  const actionLock = useRef(false)
  const startedInstalls = useRef(new Set<string>()).current
  const more = useRef<HTMLButtonElement>(null)
  const official = selection.kind === 'official' ? plugins?.find(item => item.id === selection.id) : undefined
  const refresh = useCallback(async () => {
    await Promise.all([refreshPlugins(), refreshServers()])
  }, [refreshPlugins, refreshServers])

  const pending = startedInstalls.size > 0 || plugins?.some(plugin => plugin.installation?.status === 'preparing' || plugin.update?.status === 'preparing'
    || plugin.mcp.some(component => component.status === 'preparing'))
  useEffect(() => {
    if (!pending || hidden) return
    const timer = window.setInterval(() => { void refresh() }, 1000)
    return () => window.clearInterval(timer)
  }, [hidden, pending, refresh])

  useEffect(() => {
    for (const plugin of plugins ?? []) {
      if (!startedInstalls.has(plugin.id)) continue
      if (plugin.installation?.status === 'failed') {
        startedInstalls.delete(plugin.id)
        const label = t(plugin.installation.failure === 'download' ? 'plugins.downloadFailed' : 'plugins.installFailed')
        showToast([label, plugin.installation.error].filter(Boolean).join(' · '), { tone: 'error' })
      }
    }

    if (hidden || connection) return
    for (const plugin of plugins ?? []) {
      if (!startedInstalls.has(plugin.id) || !plugin.installed) continue
      const setup = firstMcpSetup(plugin, servers)
      if (setup === 'pending') continue
      startedInstalls.delete(plugin.id)
      if (setup?.issue) setInstallIssue(setup.issue)
      if (setup?.target) {
        setConnection(setup.target)
        return
      }
    }
  }, [connection, hidden, plugins, servers, showToast, startedInstalls, t])

  function select(value: PluginSelection) {
    setNotice(undefined)
    onSelect(value)
  }

  const selectMcp = useCallback((service?: McpTarget) => {
    onSelect({ kind: 'settings', tab: 'mcp', service })
  }, [onSelect])

  async function run(operation: () => Promise<void>, fallback: Notice['key'] = 'settings.updateFailed') {
    if (actionLock.current) return
    setBusy(true)
    actionLock.current = true
    setNotice(undefined)
    try { await operation() }
    catch (failure) { setNotice(errorNotice(fallback, failure)) }
    finally {
      await refresh()
      actionLock.current = false
      setBusy(false)
    }
  }

  function setEnabled(plugin: PluginView, enabled: boolean) {
    void run(async () => {
      onPluginChange(await enablePlugin(plugin.id, enabled))
      onSkillChanged()
    })
  }

  function install(plugin: PluginView) {
    if (actionLock.current) return
    const received = installPlugin(plugin.id)
    void run(async () => {
      try {
        const result = await received
        startedInstalls.add(plugin.id)
        onPluginChange(result)
        if (result.installed) onSkillChanged()
      } catch (error) {
        const message = errorNotice('plugins.installFailed', error)
        showToast([t('plugins.installFailed'), message.detail].filter(Boolean).join(' · '), { tone: 'error' })
      }
    })
  }

  function updateSkill(item: ManagedSkillView) {
    if (official) onPluginChange({ ...official, skills: official.skills.map(skill => skill.id === item.id ? item : skill) })
    onSkillChanged()
    void refreshPlugins()
  }

  const copy = official && pluginCopy(official, i18n.language)
  const noticeText = (message: Notice) => <InlineFeedback role="alert"><NoticeText notice={message} /></InlineFeedback>
  const back = selection.kind === 'official' && selection.fromSettings ? { kind: 'settings', tab: 'plugins' } as const : { kind: 'catalog' } as const
  const mcpSettings = selection.kind === 'settings' && selection.tab === 'mcp' ? selection : undefined
  const mcpScope = hidden ? undefined : official ? `plugin:${official.id}`
    : mcpSettings ? JSON.stringify(['mcp', mcpSettings.service?.pluginId, mcpSettings.service?.id]) : undefined

  function renderPluginDetail(renderRows: (pluginId: string) => ReactNode) {
    if (!official || !copy) return null
    const homepage = official.homepage && /^https?:\/\//i.test(official.homepage) ? official.homepage : undefined
    const installing = busy || official.installation?.status === 'preparing'
    const updating = official.update?.status === 'preparing'
    const version = official.package?.version
    const revision = official.package?.revision || official.source.revision

    return <article className="plugin-detail plugin-profile" aria-label={copy.name}>
      <Button variant="ghost" size="sm" className="plugin-back" onClick={() => select(back)}>
        <ChevronLeftIcon aria-hidden="true" />{t(back.kind === 'settings' ? 'plugins.settings' : 'plugins.catalog')}
      </Button>
      <header className="plugins-header plugin-profile-header">
        <div className="plugin-detail-heading">
          <PluginIcon src={official.logoUrl} fallbackSrc={official.composerIconUrl} />
          <div className="plugin-profile-copy"><h1>{copy.name}</h1><p>{copy.description}</p></div>
        </div>
        <div className="plugin-actions">
          {official.installed ? <>
            {updating && <span className="plugin-update-progress" role="status" aria-label={t('plugins.updating')}>
              <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" />
            </span>}
            <Switch ref={detailSwitch} checked={official.enabled} disabled={busy} aria-label={t('mcp.toggle', { name: copy.name })}
              onCheckedChange={enabled => setEnabled(official, enabled)} />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button ref={more} variant="ghost" size="icon-sm"
                aria-label={t('mcp.moreActions')} disabled={busy}><EllipsisIcon aria-hidden="true" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (removing) event.preventDefault() }}>
                <DropdownMenuItem className="delete-provider" onSelect={() => {
                  setNotice(undefined)
                  setRemoving(official)
                }}>{t('plugins.uninstall')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </> : official.available && <Button size="sm" disabled={installing} aria-busy={installing || undefined}
            onClick={() => install(official)}>
            {installing ? <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
            {t('plugins.install')}
          </Button>}
        </div>
      </header>
      {!!official.mcp.length && <section className="plugin-profile-section" aria-labelledby="plugin-profile-mcp">
        <h2 id="plugin-profile-mcp">{t('plugins.mcp')}</h2>
        {renderRows(official.id)}
      </section>}
      {!!official.skills.length && <section className="plugin-profile-section" aria-labelledby="plugin-profile-skills">
        <h2 id="plugin-profile-skills">{t('plugins.skills')}</h2>
        <PluginSkills key={official.id} skills={official.skills} pluginName={copy.name}
          pluginIconUrl={official.composerIconUrl ?? official.logoUrl} paused={!official.enabled} onSaved={updateSkill} />
      </section>}
      <section className="plugin-profile-section" aria-labelledby="plugin-profile-information">
        <h2 id="plugin-profile-information">{t('plugins.versionInfo')}</h2>
        <dl className="plugin-facts plugin-profile-facts">
          <dt>{t('plugins.version')}</dt>
          <dd>{version && <span>{version}</span>}
            {revision && <>{version && ' · '}<code title={revision}>{revision.length > 12 ? revision.slice(0, 12) : revision}</code></>}
            {!version && !revision && t('plugins.localVersion')}
          </dd>
          {official.publisher && <><dt>{t('plugins.publisher')}</dt><dd>{official.publisher}</dd></>}
          {homepage && <><dt>{t('plugins.website')}</dt><dd><a href={homepage} target="_blank" rel="noopener noreferrer">{homepage}</a></dd></>}
        </dl>
        {official.update?.status === 'failed' && <div className="plugins-load-error">
          <InlineFeedback role="alert">{t('plugins.updateFailed')}{official.update.error && ` · ${official.update.error}`}</InlineFeedback>
          {official.available && <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(async () => {
            onPluginChange(await updatePlugin(official.id))
          }, 'plugins.updateFailed')}>{t('plugins.update')}</Button>}
        </div>}
      </section>
    </article>
  }

  return <section className="plugins-page" aria-label={t('plugins.title')} hidden={hidden}>
    <div className="plugins-content">
      {error && <div className="plugins-load-error">
        {noticeText(error)}<Button variant="outline" size="sm" onClick={() => void refresh()}>{t('mcp.refresh')}</Button>
      </div>}
      {notice && !removing && noticeText(notice)}
      {selection.kind === 'catalog' && <>
        <header className="plugins-header">
          <h1>{t('plugins.catalog')}</h1>
          <Button variant="outline" size="sm" onClick={() => select({ kind: 'settings', tab: 'plugins' })}>
            <SettingsIcon aria-hidden="true" />{t('plugins.settings')}
          </Button>
        </header>
        {!plugins && !error && <p className="settings-help" role="status">{t('plugins.loading')}</p>}
        {plugins && <OfficialPluginCatalog plugins={plugins} busy={busy} onOpen={id => select({ kind: 'official', id })} onToggle={setEnabled} />}
      </>}
      <AppConnections catalogVisible={!hidden && selection.kind === 'catalog'}
        selectedAppId={!hidden && selection.kind === 'app' ? selection.id : undefined}
        onOpen={id => select({ kind: 'app', id })} onBack={() => select({ kind: 'catalog' })}
        openConfiguration={openComposioSettings} />
      {selection.kind === 'settings' && !mcpSettings?.service && <PluginSettings plugins={plugins}
        tab={selection.tab} skillRevision={skillRevision} busy={busy}
        onTab={tab => select({ kind: 'settings', tab })} onBack={() => select({ kind: 'catalog' })}
        onPlugin={id => select({ kind: 'official', id, fromSettings: true })}
        onToggle={setEnabled} onSkillChanged={onSkillChanged} />}
      <PluginMcpSettings plugins={plugins} servers={servers} visible={!hidden && !!mcpSettings} selected={mcpSettings?.service}
        onSelect={selectMcp} refreshServers={refreshServers} refreshPlugins={refreshPlugins} onRemoved={onRemoved}
        scope={mcpScope} installIssue={installIssue} connection={connection} showConnection={!hidden}
        onConnection={setConnection} renderPluginDetail={renderPluginDetail}
        restorePluginFocus={() => detailSwitch.current?.focus()} />
      {selection.kind === 'official' && plugins && !official && <Button variant="ghost" onClick={() => select(back)}>{t('plugins.catalog')}</Button>}
    </div>
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined) }}>
      <DialogContent className="form-dialog" closeLabel={t('common.close')} onCloseAutoFocus={event => {
        event.preventDefault()
        more.current?.focus()
      }}>
        <DialogTitle>{t('plugins.uninstallTitle', { name: pluginCopy(removing, i18n.language).name })}</DialogTitle>
        <DialogDescription>{t('plugins.uninstallDescription')}</DialogDescription>
        {notice && noticeText(notice)}
        <div className="provider-actions">
          <Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('common.cancel')}</Button>
          <Button variant="outline" className="delete-provider" disabled={busy} onClick={() => void run(async () => {
            const result = await deletePlugin(removing.id)
            setRemoving(undefined)
            if (result.error) setNotice({ key: 'plugins.cleanupFailed', detail: result.error })
            onSkillChanged()
            if (selection.kind === 'official' && selection.fromSettings) onSelect({ kind: 'settings', tab: 'plugins' })
          })}>{t(busy ? 'common.deleting' : 'plugins.uninstall')}</Button>
        </div>
      </DialogContent>
    </Dialog>}
  </section>
}
