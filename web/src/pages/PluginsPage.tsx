import { useCallback, useEffect, useId, useRef, useState, type ReactNode, type RefObject } from 'react'
import { ArrowUpRightIcon, ChevronRightIcon, EllipsisIcon, InfoIcon, LoaderCircleIcon, PlugIcon, PlusIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { McpServerView, OfficialPluginView } from '@agent-learning/server/protocol'
import { cancelMcpOAuth, cancelPluginInstall, deleteMcpServer, deleteOfficialPlugin, enableMcpServer, installOfficialPlugin, reconnectMcpServer, startMcpOAuth, startPluginOAuth } from '../chat/client'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { McpSettings, reserveAuthorizationPopup } from '../components/McpSettings'
import { Button } from '../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { InlineFeedback } from '../components/ui/feedback'
import { SidebarDismiss } from '../components/ui/sidebar'
import { Switch } from '../components/ui/switch'
import './plugins.css'

export type PluginSelection = { kind: 'catalog' } | { kind: 'official' | 'custom'; id: string }

type PluginCatalog = {
  plugins: OfficialPluginView[] | null
  servers: McpServerView[] | null
  selection: PluginSelection
  onSelect: (value: PluginSelection) => void
}

function pluginCopy(plugin: OfficialPluginView, language: string) {
  return language.startsWith('zh') ? plugin : plugin.english
}

function PluginIcon({ id }: { id?: string }) {
  return <span className="plugin-icon" aria-hidden="true">
    {id ? <img src={`/plugins/${encodeURIComponent(id)}.svg`} width={24} height={24} alt="" />
      : <PlugIcon />}
  </span>
}

const catalogGroups = [
  { name: 'recommended', ids: ['browser', 'notion', 'vercel'] },
  { name: 'web', ids: ['browser', 'sentry'] },
  { name: 'development', ids: ['gitlab', 'vercel', 'cloudflare'] },
  { name: 'collaboration', ids: ['notion', 'linear', 'clickup', 'atlassian'] },
  { name: 'data', ids: ['supabase', 'stripe'] },
] as const
const groupedPluginIds = new Set<string>(catalogGroups.slice(1).flatMap(group => [...group.ids]))

function OfficialPluginCatalog({ plugins, servers, busy, onOpen, onToggle }: {
  plugins: OfficialPluginView[]
  servers: McpServerView[] | null
  busy: boolean
  onOpen: (id: string) => void
  onToggle: (server: McpServerView, enabled: boolean) => void
}) {
  const { t, i18n } = useTranslation()
  const catalogId = useId()
  const byId = new Map(plugins.map(plugin => [plugin.id, plugin]))

  return <div className="plugins-catalog">
    {catalogGroups.map(group => {
      const entries = group.ids.map(id => byId.get(id)).filter(plugin => plugin !== undefined)
      if (group.name === 'development') entries.push(...plugins.filter(plugin => !groupedPluginIds.has(plugin.id)))
      if (!entries.length) return null
      const headingId = `${catalogId}-${group.name}`
      return <section className="plugin-group" key={group.name}>
        <h2 id={headingId}>{t(`plugins.group.${group.name}`)}</h2>
        <ul className="plugins-grid" role="list" aria-labelledby={headingId}>
          {entries.map(plugin => {
            const copy = pluginCopy(plugin, i18n.language)
            const summary = t(`plugins.summary.${plugin.id}`, { defaultValue: copy.description })
            const server = servers?.find(item => item.id === plugin.installedServerId)
            const descriptionId = `${headingId}-${plugin.id}`
            return <li className="plugin-row" key={plugin.id}>
              <Button type="button" variant="ghost" className="plugin-row-button" aria-label={copy.name}
                aria-describedby={descriptionId} onClick={() => onOpen(plugin.id)}>
                <PluginIcon id={plugin.id} />
                <span className="plugin-row-copy">
                  <strong>{copy.name}</strong><span id={descriptionId}>{summary}</span>
                </span>
                {!plugin.installedServerId && <PlusIcon className="plugin-row-add" aria-hidden="true" strokeWidth={1.5} />}
              </Button>
              {server && <Switch className="plugin-row-toggle" checked={server.enabled} disabled={busy}
                title={server.status === 'authorization_required' ? t('plugins.status.authorization_required') : undefined}
                aria-label={t('mcp.toggle', { name: copy.name })} onCheckedChange={next => onToggle(server, next)} />}
            </li>
          })}
        </ul>
      </section>
    })}
  </div>
}

export function PluginsSidebar({ plugins, servers, selection, onSelect }: PluginCatalog) {
  const { t, i18n } = useTranslation()
  return <div className="plugins-sidebar">
    <SidebarDismiss><Button variant={selection.kind === 'catalog' ? 'secondary' : 'ghost'} className="sidebar-section-action"
      aria-current={selection.kind === 'catalog' ? 'page' : undefined} onClick={() => onSelect({ kind: 'catalog' })}>
      <PlugIcon aria-hidden="true" /><span>{t('plugins.catalog')}</span>
    </Button></SidebarDismiss>
    <nav className="plugins-installed" aria-label={t('plugins.installed')}>
      <h2>{t('plugins.installed')}</h2>
      {servers?.map(server => {
        const plugin = plugins?.find(item => item.id === server.pluginId)
        if (server.pluginId && !plugin) return null
        const target = plugin ? { kind: 'official' as const, id: plugin.id } : { kind: 'custom' as const, id: server.id }
        const selected = selection.kind === target.kind && selection.id === target.id
        const name = plugin ? pluginCopy(plugin, i18n.language).name : server.name
        return <SidebarDismiss key={server.id}><Button variant={selected ? 'secondary' : 'ghost'} className="plugins-nav-button"
          aria-current={selected ? 'page' : undefined} onClick={() => onSelect(target)}>
          <PluginIcon id={plugin?.id} /><span>{name}</span>
        </Button></SidebarDismiss>
      })}
    </nav>
  </div>
}

type AuthorizationIntent = {
  popup: Window | null | undefined
  phase: 'requested' | 'connecting' | 'opening'
}
type AuthorizationLink = { attemptId: string; url?: string }
type DeleteFeedback = { state: 'checking' | 'verified' } | { state: 'rejected' | 'still-present' | 'unconfirmed'; notice: Notice }

type Props = PluginCatalog & {
  hidden: boolean
  error: Notice | null
  refreshServers: (options?: { requireCurrent?: boolean }) => Promise<McpServerView[] | undefined>
  refreshPlugins: () => Promise<OfficialPluginView[] | undefined>
  onRemoved(id: string): void
}

export function PluginsPage({ plugins, servers, selection, onSelect, refreshServers, refreshPlugins, onRemoved, error, hidden }: Props) {
  const { t, i18n } = useTranslation()
  const [editor, setEditor] = useState<{ original?: McpServerView }>()
  const [removing, setRemoving] = useState<{ server: McpServerView; name: string; plugin?: OfficialPluginView }>()
  const [deleteFeedback, setDeleteFeedback] = useState<DeleteFeedback>()
  const [notice, setNotice] = useState<Notice>()
  const [savedServerId, setSavedServerId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [links, setLinks] = useState<Record<string, AuthorizationLink | undefined>>({})
  const intents = useRef(new Map<string, AuthorizationIntent>()).current
  const actionLock = useRef(false)
  const add = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const install = useRef<HTMLButtonElement>(null)
  const editorFocus = useRef<HTMLButtonElement | null>(null)
  const official = selection.kind === 'official' ? plugins?.find(item => item.id === selection.id) : undefined
  const server = selection.kind === 'custom' ? servers?.find(item => item.id === selection.id)
    : servers?.find(item => item.id === official?.installedServerId)

  const refresh = useCallback(async () => {
    await Promise.all([refreshPlugins(), refreshServers()])
  }, [refreshPlugins, refreshServers])

  const forget = useCallback((key: string) => {
    intents.get(key)?.popup?.close()
    intents.delete(key)
  }, [intents])

  const finishCustomRemoval = useCallback((id: string) => {
    forget(id)
    setLinks(previous => ({ ...previous, [id]: undefined }))
    setSavedServerId(current => current === id ? undefined : current)
    onSelect({ kind: 'catalog' })
  }, [forget, onSelect])
  const confirmedAbsentId = removing && !removing.plugin && (deleteFeedback?.state === 'unconfirmed' || deleteFeedback?.state === 'still-present')
    && servers && !servers.some(item => item.id === removing.server.id) ? removing.server.id : undefined

  useEffect(() => {
    if (!confirmedAbsentId) return
    finishCustomRemoval(confirmedAbsentId)
    setDeleteFeedback({ state: 'verified' })
  }, [confirmedAbsentId, finishCustomRemoval])

  const authorize = useCallback(async (id: string, intent: AuthorizationIntent) => {
    const key = id
    intent.phase = 'opening'
    try {
      const attempt = await startMcpOAuth(id)
      if (intents.get(key) !== intent) return
      if (intent.popup === undefined) intent.popup = reserveAuthorizationPopup()
      let url: string | undefined = attempt.authorizationUrl
      const popup = intent.popup
      if (popup && !popup.closed) {
        popup.location.replace(url)
        intent.popup = undefined
        url = undefined
      }
      setLinks(previous => ({ ...previous, [key]: { attemptId: attempt.attemptId, url } }))
    } catch (failure) {
      if (intents.get(key) !== intent) return
      const nextNotice = errorNotice('settings.updateFailed', failure)
      if (nextNotice.status === 409) {
        const next = (await refreshServers())?.find(item => item.id === id)
        if (intents.get(key) !== intent || next?.enabled && (next.status === 'connecting' || next.status === 'connected')) return
      }
      setNotice(nextNotice)
    } finally {
      if (intents.get(key) === intent) forget(key)
      await refresh()
    }
  }, [forget, intents, refresh, refreshServers])

  const advance = useCallback((id: string, status: string | undefined) => {
    const key = id
    const intent = intents.get(key)
    if (intent?.phase !== 'connecting' || !status || status === 'connecting' || status === 'preparing') return
    if (status === 'authorization_required') void authorize(id, intent)
    else forget(key)
  }, [authorize, forget, intents])

  useEffect(() => {
    for (const item of servers ?? []) {
      const status = item.enabled || item.status === 'connection_failed' ? item.status : undefined
      advance(item.id, status)
    }
  }, [advance, servers])

  useEffect(() => () => {
    for (const key of intents.keys()) forget(key)
  }, [forget, intents])

  const pendingInstall = plugins?.some(plugin => plugin.installation && plugin.installation.status !== 'failed')
  useEffect(() => {
    if (!pendingInstall) return
    const interval = window.setInterval(() => { void refresh() }, 1000)
    return () => window.clearInterval(interval)
  }, [pendingInstall, refresh])

  function beginAuthorization(id: string) {
    const key = id
    if (intents.get(key)?.phase === 'opening') return
    setNotice(undefined)
    forget(key)
    const intent: AuthorizationIntent = { popup: reserveAuthorizationPopup(), phase: 'opening' }
    intents.set(key, intent)
    void authorize(id, intent)
  }

  async function run(operation: () => Promise<void>, done?: () => void) {
    if (actionLock.current) return
    actionLock.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      await operation()
      await refresh()
      done?.()
    } catch (failure) {
      setNotice(errorNotice('settings.updateFailed', failure))
      await refresh()
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }

  async function removeCustomServer(id: string, previousNotice?: Notice) {
    if (actionLock.current) return
    actionLock.current = true
    setBusy(true)
    setDeleteFeedback(undefined)
    let uncertain = previousNotice
    try {
      if (!uncertain) {
        const outcome = await deleteMcpServer(id).then(
          result => ({ result }),
          failure => ({ notice: errorNotice('settings.updateFailed', failure) }),
        )
        if ('result' in outcome) {
          setNotice(outcome.result.error ? { key: 'mcp.deleteCleanupFailed', detail: outcome.result.error } : undefined)
          onRemoved(id)
          finishCustomRemoval(id)
          setRemoving(undefined)
          void refreshServers()
          return
        }
        uncertain = outcome.notice
        if (uncertain.key !== 'request.network' && uncertain.key !== 'request.invalid' && (uncertain.status ?? 0) < 500) {
          setDeleteFeedback({ state: 'rejected', notice: uncertain })
          await refreshServers()
          return
        }
      }

      setDeleteFeedback({ state: 'checking' })
      const latest = await refreshServers({ requireCurrent: true })
      if (!latest) setDeleteFeedback({ state: 'unconfirmed', notice: uncertain })
      else if (latest.some(item => item.id === id)) setDeleteFeedback({ state: 'still-present', notice: uncertain })
      else {
        finishCustomRemoval(id)
        setDeleteFeedback({ state: 'verified' })
      }
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }

  function updateServer(server: McpServerView, enabled: boolean, reconnect = false) {
    const key = server.id
    void run(async () => {
      if (!enabled) {
        forget(key)
        setLinks(previous => ({ ...previous, [key]: undefined }))
        await enableMcpServer(server.id, false)
        return
      }
      if (selection.kind === 'catalog') {
        await enableMcpServer(server.id, true)
        return
      }
      const popup = server.transport === 'http' && server.authMode === 'oauth' && (!server.hasCredential || server.status === 'authorization_required')
        ? reserveAuthorizationPopup() : undefined
      const intent: AuthorizationIntent = { popup, phase: 'requested' }
      intents.set(key, intent)
      try {
        const result = await (reconnect ? reconnectMcpServer(server.id) : enableMcpServer(server.id, true))
        intent.phase = 'connecting'
        advance(server.id, result.status)
      } catch (failure) {
        forget(key)
        throw failure
      }
    })
  }

  function saved(item: McpServerView, popup: Window | null | undefined) {
    const target = { kind: 'custom' as const, id: item.id }
    const key = item.id
    forget(key)
    intents.set(key, { popup, phase: 'connecting' })
    advance(item.id, item.status)
    setSavedServerId(item.id)
    onSelect(target)
    setEditor(undefined)
    void refresh()
  }

  function openEditor(button: HTMLButtonElement | null, original?: McpServerView) {
    setNotice(undefined)
    editorFocus.current = button
    setEditor({ original })
  }

  function authorizationActions(id: string, attemptId: string | undefined) {
    const key = id
    const local = links[key]
    const link = local?.attemptId === attemptId && local?.url
    return <div className="mcp-authorization">
      {link ? <Button asChild variant="link" size="sm">
        <a href={link} target="_blank" rel="noopener noreferrer">{t('mcp.openOAuth')}</a>
      </Button> : (!local || local.attemptId !== attemptId) && <Button variant="outline" size="sm" disabled={busy}
        onClick={() => beginAuthorization(id)}>{t('mcp.openOAuth')}</Button>}
      {attemptId && <Button variant="ghost" size="sm" disabled={busy} onClick={() => void run(async () => {
        forget(key)
        setLinks(previous => ({ ...previous, [key]: undefined }))
        await cancelMcpOAuth(id, attemptId)
      })}>{t('mcp.cancelOAuth')}</Button>}
    </div>
  }

  const details = official && pluginCopy(official, i18n.language)
  const name = details?.name ?? server?.name
  const url = (official?.transport === 'http' ? official.url : undefined)
    ?? (server?.transport === 'http' ? server.url : undefined)
  const status = server?.status
  const canReconnect = server?.transport === 'http' && (status === 'not_connected' || status === 'disconnected'
    || status === 'connection_failed' || status === 'authorization_required' && !server.enabled)
  const showServerStatus = canReconnect || status === 'connecting' || status === 'connection_failed'
    || status === 'recovering' || status === 'authorizing' || status === 'authorization_required'
  const noticeText = (message: Notice) => <InlineFeedback tone={message.key === 'mcp.deleteCleanupFailed' ? 'warning' : 'error'}
    role={message.key === 'mcp.deleteCleanupFailed' ? 'status' : 'alert'}><NoticeText notice={message} /></InlineFeedback>

  return <section className="plugins-page" aria-label={t('plugins.title')} hidden={hidden}>
    <div className="plugins-content">
      {error && (!official || official.installedServerId) && <div className="plugins-load-error">
        {noticeText(error)}<Button variant="outline" size="sm" onClick={() => void refresh()}>{t('mcp.refresh')}</Button>
      </div>}
      {notice && !removing && noticeText(notice)}
      {selection.kind === 'catalog' && <>
        <header className="plugins-header">
          <h1>{t('plugins.catalog')}</h1>
          <Button ref={add} size="sm" className="bg-black active:bg-black" disabled={!servers || busy} onClick={event => openEditor(event.currentTarget)}>
            <PlusIcon aria-hidden="true" strokeWidth={1.5} />{t('mcp.add')}
          </Button>
        </header>
        {!plugins && !error && <p className="settings-help" role="status">{t('plugins.loading')}</p>}
        {plugins && <OfficialPluginCatalog plugins={plugins} servers={servers} busy={busy}
          onOpen={id => { setNotice(undefined); onSelect({ kind: 'official', id }) }} onToggle={updateServer} />}
      </>}
      {name && <article className="plugin-detail" aria-label={name}>
        <header className="plugins-header">
          <div className="plugin-detail-heading"><PluginIcon id={official?.id} /><h1>{name}</h1></div>
          <div className="plugin-actions">
            {server ? <>
              {canReconnect && <Button variant="outline" size="sm" disabled={busy} onClick={() => updateServer(server, true, true)}>
                {t('plugins.reconnect')}
              </Button>}
              <Switch checked={server.enabled} disabled={busy} aria-label={t('mcp.toggle', { name })}
                onCheckedChange={next => updateServer(server, next)} />
              <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button ref={more} variant="ghost" size="icon-sm" aria-label={t('mcp.moreActions')} disabled={busy}>
                    <EllipsisIcon aria-hidden="true" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (editor || removing) event.preventDefault() }}>
                  {!official && <DropdownMenuItem onSelect={() => openEditor(more.current, server)}>{t('common.edit')}</DropdownMenuItem>}
                  <DropdownMenuItem className="delete-provider" onSelect={() => {
                    setNotice(undefined)
                    setDeleteFeedback(undefined)
                    setRemoving({ server, name, plugin: official })
                  }}>{t('common.delete')}</DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </> : official && <OfficialPluginInstall key={official.id} plugin={official}
              name={name} hidden={hidden} disabled={busy} button={install} refresh={refresh} refreshError={error} />}
          </div>
        </header>
        {details && <p className="plugin-intro">{details.description}</p>}
        {showServerStatus && status && <p className="settings-help" role="status">{t(`plugins.status.${status}`)}</p>}
        {server?.error && <InlineFeedback role="alert">{server.error}</InlineFeedback>}
        {server && savedServerId === server.id && <InlineFeedback tone="success" role="status">{t('mcp.saved')}</InlineFeedback>}
        {server?.enabled && (status === 'authorization_required' || status === 'authorizing')
          && authorizationActions(server.id, server.attemptId)}
        <dl className="plugin-facts">
          {official && <><dt>{t('plugins.publisher')}</dt><dd>{official.publisher}</dd></>}
          <dt>{t('plugins.transport')}</dt><dd>{t((official?.transport ?? server?.transport) === 'stdio' ? 'plugins.stdio' : 'plugins.http')}</dd>
          {url && <><dt>{t('mcp.url')}</dt><dd>{url}</dd></>}
          {server?.transport === 'stdio' && !official && <><dt>{t('plugins.command')}</dt><dd><code>{server.command}</code></dd></>}
          {official?.homepage && <><dt>{t('plugins.website')}</dt><dd>
            <a href={official.homepage} target="_blank" rel="noopener noreferrer">{official.homepage}</a>
          </dd></>}
        </dl>
        {details && <>
          <PluginTextSection title={t('plugins.examples')} items={details.examples} />
          <PluginTextSection title={t('plugins.capabilities')} items={details.capabilities} />
        </>}
        {server?.tools.length ? <Collapsible className="mcp-tools plugin-tool-list">
          <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className="group">
            <ChevronRightIcon aria-hidden="true" className="group-data-[state=open]:rotate-90" />
            {t('mcp.tools', { count: server.tools.length })}
          </Button></CollapsibleTrigger>
          <CollapsibleContent asChild><ul>{server.tools.map(tool => <li key={tool.name}>
            <code>{tool.name}</code>{tool.description && <p>{tool.description}</p>}
          </li>)}</ul></CollapsibleContent>
        </Collapsible> : null}
      </article>}
    </div>
    {editor && <McpSettings original={editor.original} servers={servers} refresh={refreshServers}
      onClose={() => setEditor(undefined)} onSaved={saved} restoreFocus={() => {
        if (editorFocus.current?.isConnected) editorFocus.current.focus()
        else more.current?.focus()
      }} />}
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined) }}>
      <DialogContent className="form-dialog" closeLabel={t('common.close')} onCloseAutoFocus={event => {
        event.preventDefault()
        const focus = more.current ?? install.current ?? add.current
        focus?.focus()
      }}>
        <DialogTitle>{t('settings.deleteTitle', { name: removing.name })}</DialogTitle>
        {deleteFeedback?.state === 'verified' || confirmedAbsentId ? <>
          <DialogDescription><InlineFeedback as="span" tone="warning" role="status">{t('mcp.deleteVerified')}</InlineFeedback></DialogDescription>
          <div className="provider-actions"><Button onClick={() => setRemoving(undefined)}>{t('common.done')}</Button></div>
        </> : <>
          <DialogDescription>{t('mcp.deleteDescription', { name: removing.name })}</DialogDescription>
          {notice && noticeText(notice)}
          {deleteFeedback?.state === 'checking' && <InlineFeedback tone="info" role="status">{t('mcp.deleteChecking')}</InlineFeedback>}
          {deleteFeedback?.state === 'unconfirmed' && <>
            <InlineFeedback tone="warning" role="status">{t('mcp.deleteUnconfirmed')} · <NoticeText notice={deleteFeedback.notice} /></InlineFeedback>
            <Button variant="outline" onClick={() => { void removeCustomServer(removing.server.id, deleteFeedback.notice) }}>{t('mcp.checkAgain')}</Button>
          </>}
          {(deleteFeedback?.state === 'rejected' || deleteFeedback?.state === 'still-present') && noticeText(deleteFeedback.notice)}
          <div className="provider-actions">
            <Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('common.cancel')}</Button>
            <Button variant="outline" className="delete-provider" disabled={busy || deleteFeedback?.state === 'unconfirmed'} onClick={() => {
              const pluginId = removing.plugin?.id
              if (!pluginId) { void removeCustomServer(removing.server.id); return }
              void run(async () => {
                const result = await deleteOfficialPlugin(pluginId)
                if (result.error) setNotice({ key: 'mcp.deleteCleanupFailed', detail: result.error })
              }, () => {
                const key = removing.server.id
                forget(key)
                setLinks(previous => ({ ...previous, [key]: undefined }))
                setRemoving(undefined)
              })
            }}>{t(busy && !deleteFeedback ? 'common.deleting' : 'common.delete')}</Button>
          </div>
        </>}
      </DialogContent>
    </Dialog>}
  </section>
}

function PluginTextSection({ title, items }: { title: ReactNode; items: string[] }) {
  return <section className="plugin-text-section">
    <h2>{title}</h2>
    <ul>{items.map(item => <li key={item}>{item}</li>)}</ul>
  </section>
}

type InstallAction = 'check' | 'authorization' | 'connection' | 'dependency' | 'cancel'
type InstallRequest = { action: InstallAction; cancelled?: boolean }

function OfficialPluginInstall({ plugin, name, hidden, disabled, button, refresh, refreshError }: {
  plugin: OfficialPluginView
  name: string
  hidden: boolean
  disabled: boolean
  button: RefObject<HTMLButtonElement | null>
  refresh: () => Promise<void>
  refreshError: Notice | null
}) {
  const { t } = useTranslation()
  const [action, setAction] = useState<InstallAction>()
  const [issue, setIssue] = useState<{ action: InstallAction; notice: Notice }>()
  const [link, setLink] = useState<{ attemptId: string; url: string }>()
  const [followUp, setFollowUp] = useState<string>()
  const [dismissed, setDismissed] = useState<string>()
  const request = useRef<InstallRequest | undefined>(undefined)
  const popup = useRef<Window | null>(null)
  const installation = plugin.installation?.attemptId === dismissed ? undefined : plugin.installation
  const stage = installation?.status
  const attemptId = installation?.attemptId
  const active = stage === 'preparing' || stage === 'connecting'
  const failure = stage === 'failed' ? installation?.failure ?? 'check' : undefined
  const nextStep = failure ?? (stage === 'authorization_required' || stage === 'authorizing'
    ? 'authorization' : stage === 'dependency_required' ? 'dependency' : 'check')
  const localIssue = issue?.action === 'cancel' || !active && !failure && issue?.action === nextStep ? issue : undefined
  const open = !hidden && !plugin.installedServerId && Boolean(localIssue || failure
    || stage === 'authorization_required' || stage === 'authorizing' || stage === 'dependency_required'
    || action === 'check' && followUp !== undefined || active && followUp === attemptId)
  const spinning = !open && (action === 'check' || active)
  const running = action !== undefined || active || stage === 'authorizing' && localIssue?.action !== 'authorization'

  useEffect(() => () => {
    request.current = undefined
    popup.current?.close()
  }, [])

  async function run(next: InstallAction, operation: (flight: InstallRequest) => Promise<void>) {
    if (request.current && (next !== 'cancel' || request.current.action === 'cancel')) return
    if (request.current) request.current.cancelled = true
    const flight = { action: next }
    request.current = flight
    setAction(next)
    setIssue(undefined)
    try {
      await operation(flight)
    } catch (error) {
      if (request.current === flight) setIssue({
        action: next,
        notice: next === 'cancel' ? { key: 'plugins.stopFailed' } : errorNotice('plugins.installFailed', error),
      })
    } finally {
      await refresh()
      if (request.current === flight) {
        request.current = undefined
        setAction(undefined)
      }
    }
  }

  function check(retry = false) {
    if (retry) setFollowUp(attemptId ?? '')
    void run('check', async flight => {
      const result = await installOfficialPlugin(plugin.id)
      const id = result.installation?.attemptId
      if (id && flight.cancelled) await cancelPluginInstall(plugin.id, id)
      else if (request.current === flight && retry) setFollowUp(id)
    })
  }

  function signIn() {
    if (request.current) return
    popup.current?.close()
    try { popup.current = reserveAuthorizationPopup() }
    catch { popup.current = null }
    setFollowUp(attemptId)
    setLink(undefined)
    void run('authorization', async flight => {
      try {
        const attempt = await startPluginOAuth(plugin.id)
        if (request.current !== flight) return
        setLink({ attemptId: attempt.attemptId, url: attempt.authorizationUrl })
        if (popup.current && !popup.current.closed) {
          try { popup.current.location.replace(attempt.authorizationUrl) }
          catch { popup.current.close() }
        }
      } catch (error) {
        if (request.current === flight) {
          popup.current?.close()
          popup.current = null
        }
        throw error
      }
    })
  }

  function continueInstall(next: 'dependency' | 'connection') {
    if (!attemptId) return
    setFollowUp(attemptId)
    void run(next, async () => { await installOfficialPlugin(plugin.id, attemptId) })
  }

  function close() {
    if (request.current?.action === 'cancel') return
    popup.current?.close()
    popup.current = null
    setLink(undefined)
    if (!attemptId) {
      if (request.current) request.current.cancelled = true
      request.current = undefined
      setAction(undefined)
      setFollowUp(undefined)
      setIssue(undefined)
      return
    }
    void run('cancel', async () => {
      await cancelPluginInstall(plugin.id, attemptId)
      setDismissed(attemptId)
      setFollowUp(undefined)
    })
  }

  const progress = action === 'cancel' ? 'plugins.stopping'
    : action === 'check' || stage === 'preparing' ? 'plugins.stage.preparing'
      : action === 'authorization' ? 'plugins.openingSignIn'
        : stage === 'authorizing' ? 'plugins.stage.authorizing'
          : action === 'dependency' || stage === 'connecting' && plugin.transport === 'stdio' ? 'plugins.installingDependencies'
            : 'plugins.stage.connecting'
  const description = running ? t(progress)
    : nextStep === 'authorization' ? t('plugins.signInDescription', { name })
      : nextStep === 'dependency' ? t('plugins.dependenciesDescription')
        : t('plugins.installDescription', { name })
  const authorizationUrl = stage === 'authorizing' && action === undefined && link?.attemptId === attemptId ? link?.url : undefined
  const showIssue = !action ? localIssue?.notice ?? (failure ? undefined : refreshError) : undefined
  const failureKey = failure === 'authorization' && installation?.reason ? `plugins.failure.${installation.reason}`
    : failure ? `plugins.failure.${failure}` : undefined
  const error = !action && failureKey && !showIssue ? t(failureKey) : undefined

  return <>
    <Button ref={button} size="sm" aria-busy={spinning || undefined}
      disabled={disabled || running || open || Boolean(plugin.installedServerId)}
      onClick={() => check()}>
      {spinning && <LoaderCircleIcon aria-hidden="true" className="plugin-install-spinner" />}
      {t('plugins.install')}
    </Button>
    <Dialog open={open} onOpenChange={next => { if (!next) close() }}>
      <DialogContent className="form-dialog plugin-install-dialog" closeLabel={t('common.close')}
        onPointerDownOutside={event => event.preventDefault()} onCloseAutoFocus={event => {
          event.preventDefault()
          button.current?.focus()
        }}>
        <PluginIcon id={plugin.id} />
        <DialogTitle>{t('plugins.installTitle', { name })}</DialogTitle>
        <DialogDescription role={running ? 'status' : undefined}>
          {running && <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" />}{description}
        </DialogDescription>
        {(showIssue || error) && <div className="plugin-install-notice" role="alert">
          <InfoIcon aria-hidden="true" /><div>{showIssue ? <NoticeText notice={showIssue} /> : error}</div>
        </div>}
        {authorizationUrl && <Button asChild variant="secondary">
          <a href={authorizationUrl} target="_blank" rel="noopener noreferrer">{t('mcp.openOAuth')}<ArrowUpRightIcon aria-hidden="true" /></a>
        </Button>}
        {!running && (nextStep === 'authorization'
          ? <Button onClick={signIn}>{t('plugins.signIn', { name })}<ArrowUpRightIcon aria-hidden="true" /></Button>
          : nextStep === 'dependency' || nextStep === 'connection'
            ? <Button onClick={() => continueInstall(nextStep)}>
              {t(nextStep === 'dependency' ? 'plugins.installDependencies' : 'plugins.reconnect')}
            </Button>
            : <Button onClick={() => check(true)}>{t('plugins.retryCheck')}</Button>)}
      </DialogContent>
    </Dialog>
  </>
}
