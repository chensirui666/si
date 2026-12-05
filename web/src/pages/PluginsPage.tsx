import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronLeftIcon, DownloadIcon, EllipsisIcon, LoaderCircleIcon, PlugIcon, PlusIcon, SettingsIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ManagedSkillView, McpServerView, PluginView } from '@agent-learning/server/protocol'
import { deletePlugin, enablePlugin, installPlugin, updatePlugin } from '../chat/client'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { InlineFeedback, RegionFeedback } from '../components/ui/feedback'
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

function OfficialPluginCatalog({ plugins, busy, onOpen, onToggle, renderFeedback, toggleBlocked }: {
  plugins: PluginView[]
  busy: boolean
  onOpen(id: string): void
  onToggle(plugin: PluginView, enabled: boolean): void
  renderFeedback(plugin: PluginView): ReactNode
  toggleBlocked(id: string): boolean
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
              feedback={renderFeedback(plugin)}
              action={plugin.installed && <Switch className="plugin-row-toggle" checked={plugin.enabled} disabled={busy || toggleBlocked(plugin.id)}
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
  pluginError?: Notice | null
  mcpError?: Notice | null
  servers: McpServerView[] | null
  skillRevision: number
  refreshServers(options?: { requireCurrent?: boolean }): Promise<McpServerView[] | undefined>
  refreshPlugins(options?: { requireCurrent?: boolean }): Promise<PluginView[] | undefined>
  onPluginChange(view: PluginView): void
  onSkillChanged(): void
  onRemoved(id: string): void
  openComposioSettings(trigger: HTMLButtonElement): void
}

type PluginAction = 'install' | 'toggle' | 'update' | 'uninstall'
type PluginFeedback = { action: PluginAction; notice: Notice; check?: () => Promise<void> }

export function PluginsPage({ plugins, servers, selection, onSelect, refreshServers, refreshPlugins, onPluginChange, onSkillChanged, onRemoved,
  pluginError, mcpError, hidden, skillRevision, openComposioSettings }: Props) {
  const { t, i18n } = useTranslation()
  const [removing, setRemoving] = useState<PluginView>()
  const [feedback, setFeedback] = useState<Record<string, PluginFeedback | undefined>>({})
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

  const pending = plugins?.some(plugin => plugin.installation?.status === 'preparing' || plugin.update?.status === 'preparing'
    || plugin.mcp.some(component => component.status === 'preparing')
    || startedInstalls.has(plugin.id) && plugin.installed && firstMcpSetup(plugin, servers) === 'pending')
  useEffect(() => {
    if (!pending || busy) return
    let stopped = false
    let timer = window.setTimeout(() => { void poll() }, 1000)
    async function poll() {
      await refresh()
      if (!stopped) timer = window.setTimeout(() => { void poll() }, 1000)
    }
    return () => {
      stopped = true
      window.clearTimeout(timer)
    }
  }, [busy, pending, refresh])

  useEffect(() => {
    for (const plugin of plugins ?? []) {
      if (!startedInstalls.has(plugin.id)) continue
      if (plugin.installation?.status === 'failed') {
        startedInstalls.delete(plugin.id)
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
  }, [connection, hidden, plugins, servers, startedInstalls])

  function select(value: PluginSelection) {
    onSelect(value)
  }

  const selectMcp = useCallback((service?: McpTarget) => {
    onSelect({ kind: 'settings', tab: 'mcp', service })
  }, [onSelect])

  async function run(operation: () => Promise<void>) {
    if (actionLock.current) return
    setBusy(true)
    actionLock.current = true
    try { await operation() }
    finally {
      actionLock.current = false
      setBusy(false)
    }
  }

  function remember(id: string, value?: PluginFeedback) {
    setFeedback(current => ({ ...current, [id]: value }))
  }

  function change(plugin: PluginView, action: PluginAction, fallback: Notice['key'], write: () => Promise<void>,
    committed: (latest: PluginView | undefined) => boolean, onVerified?: (latest: PluginView | undefined) => void) {
    void run(async () => {
      remember(plugin.id)
      try {
        await write()
      } catch (failure) {
        const cause = errorNotice(fallback, failure)
        const notice: Notice = { key: fallback, detail: cause.detail }
        if (!writeOutcomeUncertain(cause)) {
          remember(plugin.id, { action, notice })
          return
        }
        async function check() {
          const result = await refreshPlugins({ requireCurrent: true })
          if (!result) {
            remember(plugin.id, { action, notice, check })
            return
          }
          const latest = result.find(item => item.id === plugin.id)
          if (committed(latest)) {
            remember(plugin.id)
            onVerified?.(latest)
          } else remember(plugin.id, { action, notice })
        }
        remember(plugin.id, { action, notice, check })
        await check()
      }
    })
  }

  function setEnabled(plugin: PluginView, enabled: boolean) {
    change(plugin, 'toggle', 'settings.updateFailed', async () => {
      onPluginChange(await enablePlugin(plugin.id, enabled))
      onSkillChanged()
      void refreshServers()
    }, latest => latest?.enabled === enabled, () => {
      onSkillChanged()
      void refreshServers()
    })
  }

  function install(plugin: PluginView) {
    function accepted(result: PluginView) {
      if (result.installation?.status !== 'failed') startedInstalls.add(plugin.id)
      onPluginChange(result)
      if (result.installed) {
        onSkillChanged()
        void refreshServers()
      }
    }
    change(plugin, 'install', 'plugins.installFailed', async () => {
      accepted(await installPlugin(plugin.id))
    }, latest => !!latest && (latest.installed || latest.installation !== undefined), latest => {
      if (latest) accepted(latest)
    })
  }

  function updateSkill(item: ManagedSkillView) {
    if (official) onPluginChange({ ...official, skills: official.skills.map(skill => skill.id === item.id ? item : skill) })
    onSkillChanged()
    void refreshPlugins()
  }

  const copy = official && pluginCopy(official, i18n.language)
  const renderFeedback = (plugin: Pick<PluginView, 'id' | 'installation'>, action?: PluginAction) => {
    const current = feedback[plugin.id]
    if (current && (action === undefined || current.action === action)) {
      const check = current.check
      if (check) return <div className="feedback-with-action">
        <InlineFeedback tone="warning" role="status">{t('plugins.changeUnconfirmed')}</InlineFeedback>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(check)}>{t('schedule.checkAgain')}</Button>
      </div>
      const cleanup = current.notice.key === 'plugins.cleanupFailed' || current.notice.key === 'plugins.cleanupUnconfirmed'
      return <InlineFeedback tone={cleanup ? 'warning' : 'error'} role={cleanup ? 'status' : 'alert'}>
        <NoticeText notice={current.notice} />
      </InlineFeedback>
    }
    if ((!action || action === 'install') && plugin.installation?.status === 'failed') {
      const key = plugin.installation.failure === 'download' ? 'plugins.downloadFailed' : 'plugins.installFailed'
      return <InlineFeedback role="alert"><NoticeText notice={{ key, detail: plugin.installation.error }} /></InlineFeedback>
    }
  }
  const isChecking = (id: string) => !!feedback[id]?.check
  const reloadPlugins = () => { void refreshPlugins() }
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
            <Switch ref={detailSwitch} checked={official.enabled} disabled={busy || isChecking(official.id)} aria-label={t('mcp.toggle', { name: copy.name })}
              onCheckedChange={enabled => setEnabled(official, enabled)} />
            <DropdownMenu modal={false}>
              <DropdownMenuTrigger asChild><Button ref={more} variant="ghost" size="icon-sm"
                aria-label={t('mcp.moreActions')} disabled={busy || isChecking(official.id)}><EllipsisIcon aria-hidden="true" /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (removing) event.preventDefault() }}>
                <DropdownMenuItem className="delete-provider" onSelect={() => {
                  if (feedback[official.id]?.action === 'uninstall') remember(official.id)
                  setRemoving(official)
                }}>{t('plugins.uninstall')}</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </> : official.available && <Button size="sm" disabled={installing || isChecking(official.id)} aria-busy={installing || undefined}
            onClick={() => install(official)}>
            {installing ? <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" /> : <DownloadIcon aria-hidden="true" />}
            {t('plugins.install')}
          </Button>}
        </div>
      </header>
      {pluginError && !isChecking(official.id) && <RegionFeedback notice={pluginError} populated onRetry={reloadPlugins} />}
      {renderFeedback(official, official.installed ? 'toggle' : 'install')}
      {!removing && renderFeedback(official, 'uninstall')}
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
        {(official.update?.status === 'failed' || feedback[official.id]?.action === 'update') && <div className="feedback-with-action">
          {renderFeedback(official, 'update') ?? <InlineFeedback role="alert">{t('plugins.updateFailed')}{official.update?.status === 'failed' && ` · ${official.update.error}`}</InlineFeedback>}
          {official.available && <Button variant="outline" size="sm" disabled={busy || isChecking(official.id)} onClick={() => {
            change(official, 'update', 'plugins.updateFailed', async () => {
              onPluginChange(await updatePlugin(official.id))
            }, latest => !!latest?.installed && latest.update?.status !== 'available')
          }}>{t('plugins.update')}</Button>}
        </div>}
      </section>
    </article>
  }

  return <section className="plugins-page" aria-label={t('plugins.title')} hidden={hidden}>
    <div className="plugins-content">
      {selection.kind === 'catalog' && <>
        <header className="plugins-header">
          <h1>{t('plugins.catalog')}</h1>
          <Button variant="outline" size="sm" onClick={() => select({ kind: 'settings', tab: 'plugins' })}>
            <SettingsIcon aria-hidden="true" />{t('plugins.settings')}
          </Button>
        </header>
        {pluginError && !plugins?.some(plugin => plugin.available && isChecking(plugin.id)) && <RegionFeedback notice={pluginError}
          populated={!!plugins?.some(plugin => plugin.available)} onRetry={reloadPlugins} />}
        {!plugins && !pluginError && <p className="settings-help" role="status">{t('plugins.loading')}</p>}
        {plugins && <OfficialPluginCatalog plugins={plugins} busy={busy} onOpen={id => select({ kind: 'official', id })} onToggle={setEnabled}
          renderFeedback={renderFeedback} toggleBlocked={isChecking} />}
      </>}
      <AppConnections catalogVisible={!hidden && selection.kind === 'catalog'}
        selectedAppId={!hidden && selection.kind === 'app' ? selection.id : undefined}
        onOpen={id => select({ kind: 'app', id })} onBack={() => select({ kind: 'catalog' })}
        openConfiguration={openComposioSettings} />
      {selection.kind === 'settings' && !mcpSettings?.service && <PluginSettings plugins={plugins}
        tab={selection.tab} skillRevision={skillRevision} busy={busy}
        onTab={tab => select({ kind: 'settings', tab })} onBack={() => select({ kind: 'catalog' })}
        onPlugin={id => select({ kind: 'official', id, fromSettings: true })}
        onToggle={setEnabled} onSkillChanged={onSkillChanged} readError={pluginError} onRetry={reloadPlugins}
        renderFeedback={plugin => renderFeedback(plugin, 'toggle')} toggleBlocked={isChecking} />}
      <PluginMcpSettings plugins={plugins} servers={servers} visible={!hidden && !!mcpSettings} selected={mcpSettings?.service}
        onSelect={selectMcp} refreshServers={refreshServers} refreshPlugins={refreshPlugins} onRemoved={onRemoved} readError={mcpError}
        scope={mcpScope} installIssue={installIssue} connection={connection} showConnection={!hidden}
        onConnection={setConnection} renderPluginDetail={renderPluginDetail}
        restorePluginFocus={() => detailSwitch.current?.focus()} />
      {selection.kind === 'official' && !official && <>
        <Button variant="ghost" onClick={() => select(back)}>{t('plugins.catalog')}</Button>
        {renderFeedback({ id: selection.id }, 'uninstall') ?? (pluginError
          ? <RegionFeedback notice={pluginError} populated={false} onRetry={reloadPlugins} />
          : plugins && <RegionFeedback notice={{ key: 'plugins.missing' }} populated={false} onRetry={reloadPlugins} />)}
      </>}
    </div>
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined) }}>
      <DialogContent className="form-dialog" closeLabel={t('common.close')} onCloseAutoFocus={event => {
        event.preventDefault()
        more.current?.focus()
      }}>
        <DialogTitle>{t('plugins.uninstallTitle', { name: pluginCopy(removing, i18n.language).name })}</DialogTitle>
        <DialogDescription>{t('plugins.uninstallDescription')}</DialogDescription>
        {renderFeedback(removing, 'uninstall')}
        <div className="provider-actions">
          <Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('common.cancel')}</Button>
          <Button variant="outline" className="delete-provider" disabled={busy || isChecking(removing.id)} onClick={() => {
            const plugin = removing
            function finish(detail?: string, verified = false) {
              setRemoving(undefined)
              if (detail || verified) remember(plugin.id, { action: 'uninstall', notice: {
                key: detail ? 'plugins.cleanupFailed' : 'plugins.cleanupUnconfirmed', detail,
              } })
              onSkillChanged()
              void refresh()
              if (selection.kind === 'official' && selection.fromSettings && !detail && !verified) onSelect({ kind: 'settings', tab: 'plugins' })
            }
            change(plugin, 'uninstall', 'settings.updateFailed', async () => finish((await deletePlugin(plugin.id)).error),
              latest => !latest?.installed, () => finish(undefined, true))
          }}>{t(busy ? 'common.deleting' : 'plugins.uninstall')}</Button>
        </div>
      </DialogContent>
    </Dialog>}
  </section>
}
