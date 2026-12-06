import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ChevronLeftIcon, LoaderCircleIcon, PlusIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { AppConnectionCancel, AppConnectionView } from '@agent-learning/server/protocol'
import { cancelAppConnection, getAppConnections, startAppConnection, updateAppConnection } from '../chat/client'
import { reserveAuthorizationPopup } from '../components/McpSettings'
import { Button } from '../components/ui/button'
import { Switch } from '../components/ui/switch'
import { InlineFeedback, RegionFeedback, useToast } from '../components/ui/feedback'
import type { CopyKey } from '../i18n/en'
import { errorNotice, writeOutcomeUncertain } from '../i18n/messages'
import { PluginAppRow, PluginIcon } from './PluginAppRow'

type ConfigurationLink = (trigger: HTMLButtonElement) => void
const iconUrl = (id: string) => `/app-icons/${encodeURIComponent(id)}.svg`

function cleaningSession(app: AppConnectionView) {
  return app.cleanupPending && app.status !== 'disconnect_pending' && app.error !== 'cleanup_failed'
}

function revokingAccount(app: AppConnectionView) {
  return app.status === 'disconnect_pending' && app.error !== 'revoke_failed'
}

export function AppConnections({ catalogVisible, selectedAppId, onOpen, onBack, openConfiguration }: {
  catalogVisible: boolean
  selectedAppId?: string
  onOpen(id: string): void
  onBack(): void
  openConfiguration: ConfigurationLink
}) {
  const { t } = useTranslation()
  const [apps, setApps] = useState<AppConnectionView[]>()
  const [readFailed, setReadFailed] = useState(false)
  const [reload, setReload] = useState(0)
  const [detailTarget, setDetailTarget] = useState<HTMLDivElement | null>(null)
  const updated = useRef(0)
  const catalog = useRef<HTMLElement>(null)
  const openedFrom = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<HTMLButtonElement>(null)
  const visible = catalogVisible || selectedAppId !== undefined
  const watchProgress = apps?.some(app => app.status === 'connecting' || cleaningSession(app) || revokingAccount(app)) ?? false

  useEffect(() => {
    if (!visible && !watchProgress) return
    const controller = new AbortController()
    let pending = false
    async function refresh() {
      if (pending) return
      pending = true
      const revision = updated.current
      try {
        const result = await getAppConnections(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)]))
        if (controller.signal.aborted || revision !== updated.current) return
        updated.current++
        setApps(result)
        setReadFailed(false)
      } catch {
        if (!controller.signal.aborted && revision === updated.current) setReadFailed(true)
      } finally { pending = false }
    }
    function refreshOnFocus() { if (document.visibilityState === 'visible') void refresh() }
    void refresh()
    window.addEventListener('focus', refreshOnFocus)
    document.addEventListener('visibilitychange', refreshOnFocus)
    const timer = watchProgress ? window.setInterval(() => void refresh(), 800) : undefined
    return () => {
      controller.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', refreshOnFocus)
      document.removeEventListener('visibilitychange', refreshOnFocus)
    }
  }, [visible, watchProgress, reload])

  function update(app: AppConnectionView) {
    updated.current++
    setApps(previous => previous?.map(item => item.id === app.id ? app : item))
  }

  async function verify(id: string) {
    const revision = updated.current
    const result = await getAppConnections(AbortSignal.timeout(5000))
    if (revision !== updated.current) return undefined
    const app = result.find(item => item.id === id)
    if (!app) return undefined
    updated.current++
    setApps(result)
    setReadFailed(false)
    return app
  }

  useLayoutEffect(() => {
    if (!catalogVisible || !returnTo.current) return
    returnTo.current.focus()
    returnTo.current = null
  }, [catalogVisible])

  function retry() { setReload(value => value + 1) }

  const selected = apps?.some(app => app.id === selectedAppId)
  const readFailure = (populated: boolean) => readFailed && <RegionFeedback
    notice={{ key: 'apps.readFailed' }} populated={populated} onRetry={retry} />

  return <>
    <section ref={catalog} className="plugin-group app-connections" aria-labelledby="app-connections-heading" hidden={!catalogVisible}>
      <h2 id="app-connections-heading">{t('apps.title')}</h2>
      {catalogVisible && readFailure(Boolean(apps?.length))}
      {apps && <ul className="plugins-grid" role="list" aria-labelledby="app-connections-heading">
        {apps.map(app => <AppConnection key={app.id} app={app} visible={selectedAppId === app.id} detailTarget={detailTarget}
          onOpen={trigger => {
            if (!catalog.current || catalog.current.closest('[hidden]')) return
            openedFrom.current = trigger
            onOpen(app.id)
          }} onBack={() => {
            returnTo.current = openedFrom.current
            onBack()
          }} openConfiguration={openConfiguration} update={update} verify={verify} refresh={retry} readFailure={readFailure(true)} />)}
      </ul>}
    </section>
    <div ref={setDetailTarget} hidden={selectedAppId === undefined} />
    {selectedAppId !== undefined && !selected && <section className="plugin-detail plugin-profile">
      <Button variant="ghost" size="sm" className="plugin-back" onClick={onBack}>
        <ChevronLeftIcon aria-hidden="true" />{t('plugins.catalog')}
      </Button>
      {readFailed ? readFailure(false) : apps && <RegionFeedback notice={{ key: 'apps.detailMissing' }} populated={false} onRetry={retry} />}
    </section>}
  </>
}

type Attempt = { id: string; popup: Window | null }
type Waiting = { kind: 'waiting'; attempt: Attempt; url?: string; watchPopup?: boolean }
type Action = { kind: 'connect'; attempt: Attempt } | Waiting | { kind: 'update' }
type AppUpdate = 'disable' | 'disconnect' | 'retry-cleanup' | { cancelAttemptId: string }
type AppCheck = {
  label: CopyKey
  matches: (result: AppConnectionView) => boolean
  authorizationAttempt?: string
}

function AuthorizationCountdown({ expiresAt }: { expiresAt: number }) {
  const { t } = useTranslation()
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000)
    return () => window.clearInterval(timer)
  }, [])
  return <span className="settings-help">{t('question.remaining', { seconds: Math.max(0, Math.ceil((expiresAt - now) / 1000)) })}</span>
}

function AppConnection({ app, visible, detailTarget, onOpen, onBack, openConfiguration, update, verify, refresh, readFailure }: {
  app: AppConnectionView
  visible: boolean
  detailTarget: HTMLDivElement | null
  onOpen(trigger: HTMLButtonElement | null): void
  onBack(): void
  openConfiguration: ConfigurationLink
  update(app: AppConnectionView): void
  verify(id: string): Promise<AppConnectionView | undefined>
  refresh(): void
  readFailure: ReactNode
}) {
  const { t } = useTranslation()
  const toast = useToast()
  const [action, setAction] = useState<Action>()
  const [failed, setFailed] = useState<{ label: CopyKey; unchanged?: boolean }>()
  const [verification, setVerification] = useState<AppCheck>()
  const [lostAuthorization, setLostAuthorization] = useState<string>()
  const active = useRef<Action>(undefined)
  const backButton = useRef<HTMLButtonElement>(null)
  const rowButton = useRef<HTMLButtonElement>(null)
  const attempt = action && 'attempt' in action ? action.attempt : undefined
  const attemptId = app.attemptId ?? attempt?.id
  const progress = app.progress
  const connecting = action?.kind === 'connect' || app.status === 'connecting'
  const checking = action?.kind === 'update' && verification !== undefined
  const busy = !!verification || !!action && action.kind !== 'waiting'
  const showSwitch = !connecting && (app.status === 'enabled' || app.status === 'disabled')
  const checked = app.enabled ?? (app.status === 'enabled')

  useEffect(() => {
    if (action?.kind === 'waiting' && (app.status !== 'connecting' || app.attemptId !== action.attempt.id) && active.current === action) {
      action.attempt.popup?.close()
      active.current = undefined
      setAction(undefined)
    }
  }, [action, app.status, app.attemptId])

  const reportClosedAuthorization = useEffectEvent(async (waiting: Waiting) => {
    if (active.current !== waiting) return
    const reported = { ...waiting, watchPopup: false }
    changeAction(reported)
    try { await updateAppConnection(app.id, 'authorization-closed', waiting.attempt.id) }
    catch { /* If the hint is lost, the server's regular deadline still applies. */ }
    if (active.current === reported) refresh()
  })

  useEffect(() => {
    if (action?.kind !== 'waiting' || !action.watchPopup || progress?.phase !== 'authorizing' || app.attemptId !== action.attempt.id) return
    const waiting = action
    const { popup } = waiting.attempt
    function checkPopup() {
      // Cross-site isolation can look like closure. Only report it when SI is in the foreground.
      if (document.visibilityState === 'visible' && document.hasFocus() && popup?.closed) void reportClosedAuthorization(waiting)
    }
    checkPopup()
    window.addEventListener('focus', checkPopup)
    document.addEventListener('visibilitychange', checkPopup)
    const timer = window.setInterval(checkPopup, 500)
    return () => {
      window.clearInterval(timer)
      window.removeEventListener('focus', checkPopup)
      document.removeEventListener('visibilitychange', checkPopup)
    }
  }, [action, app.attemptId, progress?.phase])

  useEffect(() => () => {
    if (active.current && 'attempt' in active.current) active.current.attempt.popup?.close()
    active.current = undefined
  }, [])

  useLayoutEffect(() => {
    if (visible) backButton.current?.focus()
  }, [visible, detailTarget])

  function changeAction(next?: Action) {
    active.current = next
    setAction(next)
  }

  async function checkResult(check: AppCheck, waiting?: Waiting) {
    const current = { kind: 'update' } as const
    changeAction(current)
    setVerification(check)
    try {
      const next = await verify(app.id)
      if (active.current !== current || !next) return
      if ((next.error !== undefined && next.error !== app.error) || check.matches(next)) {
        setVerification(undefined)
        if (check.authorizationAttempt && next.attemptId === check.authorizationAttempt) {
          setLostAuthorization(next.attemptId)
        }
      } else if (!check.authorizationAttempt) {
        setVerification(undefined)
        setFailed({ label: check.label, unchanged: true })
      }
    } catch {
      // Keep the operation unconfirmed so Retry only reads the current state.
    } finally {
      if (active.current === current) changeAction(waiting)
    }
  }

  async function connect(replaceAccount = false, showDetails?: () => void) {
    if (active.current || verification) return
    const label = replaceAccount ? 'apps.replaceAccount' : 'apps.connect'
    const popup = app.status === 'disabled' && !replaceAccount ? null : reserveAuthorizationPopup()
    const attempt = { id: crypto.randomUUID(), popup }
    const current = { kind: 'connect', attempt } as const
    changeAction(current)
    setFailed(undefined)
    setLostAuthorization(undefined)
    try {
      const result = await startAppConnection(app.id, attempt.id, replaceAccount)
      if (active.current !== current) return
      update(result.app)
      if (result.app.status !== 'connecting') {
        popup?.close()
        changeAction()
        if (result.app.error) showDetails?.()
        return
      }
      const url = result.authorization?.attemptId === attempt.id && result.app.attemptId === attempt.id ? result.authorization.url : undefined
      let watchPopup = Boolean(url && popup?.closed)
      if (url && popup && !popup.closed) {
        try {
          popup.location.replace(url)
          watchPopup = true
        } catch { popup.close() }
      } else { popup?.close() }
      changeAction({ kind: 'waiting', attempt, url, watchPopup })
      if (result.authorization) showDetails?.()
    } catch (error) {
      if (active.current !== current) return
      popup?.close()
      showDetails?.()
      if (writeOutcomeUncertain(errorNotice('apps.actionFailed', error))) {
        await checkResult({ label, authorizationAttempt: attempt.id,
          matches: next => next.attemptId === attempt.id || !replaceAccount && next.status === 'enabled' })
      } else {
        setFailed({ label })
        changeAction()
        refresh()
      }
    }
  }

  async function operate(operation: AppUpdate, showDetails?: () => void) {
    const previous = active.current
    const cancelAttemptId = typeof operation === 'string' ? undefined : operation.cancelAttemptId
    if ((previous && (!cancelAttemptId || previous.kind === 'update')) || (verification && !cancelAttemptId)) return
    const label = operation === 'disable' ? 'apps.disable' : operation === 'disconnect' ? 'apps.disconnect'
      : operation === 'retry-cleanup' ? 'apps.retryCleanup' : 'common.cancel'
    if (previous && 'attempt' in previous && previous.attempt.id === cancelAttemptId) previous.attempt.popup?.close()
    const current = { kind: 'update' } as const
    changeAction(current)
    setFailed(undefined)
    setVerification(undefined)
    try {
      const { app: next, outcome }: AppConnectionCancel = typeof operation === 'string'
        ? { app: await updateAppConnection(app.id, operation) }
        : await cancelAppConnection(app.id, operation.cancelAttemptId)
      if (active.current !== current) return
      update(next)
      if (outcome === 'already_switched') toast(t('apps.accountAlreadySwitched'), { tone: 'success' })
      changeAction()
      if (next.error) showDetails?.()
    } catch (error) {
      if (active.current !== current) return
      const waiting = previous?.kind === 'waiting' ? { ...previous, watchPopup: false } : undefined
      showDetails?.()
      if (writeOutcomeUncertain(errorNotice('apps.actionFailed', error))) {
        await checkResult({ label, matches: next => operation === 'disable' ? next.status === 'disabled'
          : operation === 'disconnect' ? next.status === 'disconnect_pending' || !next.hasAccount
          : operation === 'retry-cleanup' ? !next.cleanupPending || cleaningSession(next)
          : next.attemptId !== cancelAttemptId }, waiting)
      } else {
        setFailed({ label })
        changeAction(waiting)
        refresh()
      }
    }
  }

  const error = !verification && !failed ? app.error : undefined
  const disconnectPending = app.status === 'disconnect_pending'
  const revoking = revokingAccount(app)
  const accountActions = app.hasAccount && !connecting && !disconnectPending
  const cleaning = cleaningSession(app)
  const waitingForAuthorization = progress?.phase === 'authorizing'
  const authorizationUnavailable = waitingForAuthorization && lostAuthorization !== undefined && lostAuthorization === app.attemptId
  const cancelTarget = verification?.authorizationAttempt ?? (connecting ? attemptId : undefined)
  const busyButton = connecting && !waitingForAuthorization
  const connectionLabel = waitingForAuthorization ? t('apps.waitingAuthorization')
    : progress?.phase === 'preparing' ? t('apps.preparingTools') : t('apps.connect')

  function toggle(enabled: boolean, showDetails?: () => void) {
    if (enabled) void connect(false, showDetails)
    else void operate('disable', showDetails)
  }

  return <>
    <PluginAppRow name={app.name} icon={<PluginIcon src={iconUrl(app.id)} />} buttonRef={rowButton}
      onOpen={event => onOpen(event.currentTarget)}
      trailing={!app.hasAccount && <PlusIcon className="plugin-row-add" aria-hidden="true" strokeWidth={1.5} />}
      action={app.hasAccount && <Switch className="plugin-row-toggle" aria-label={t('mcp.toggle', { name: app.name })}
        checked={checked} disabled={busy || connecting || disconnectPending}
        onCheckedChange={enabled => toggle(enabled, () => onOpen(rowButton.current))} />} />
    {/* The row owns the connection attempt; render its detail outside the catalog list. */}
    {visible && detailTarget && createPortal(
      <article className="plugin-detail plugin-profile" aria-label={app.name}>
        <Button ref={backButton} variant="ghost" size="sm" className="plugin-back" onClick={onBack}>
          <ChevronLeftIcon aria-hidden="true" />{t('plugins.catalog')}
        </Button>
        <header className="plugins-header plugin-profile-header">
          <div className="plugin-detail-heading">
            <PluginIcon src={iconUrl(app.id)} />
            <div className="plugin-profile-copy">
              <h1>{app.name}</h1>
              {app.id === 'gmail' && <p>{t('apps.gmailDisclosure')}</p>}
            </div>
          </div>
          <div className="plugin-actions">
            {showSwitch ? <Switch aria-label={t('mcp.toggle', { name: app.name })}
              checked={checked} disabled={busy} onCheckedChange={enabled => toggle(enabled)} /> : !disconnectPending && <Button size="sm" disabled={busy || connecting}
                aria-busy={busyButton || undefined} onClick={() => void connect()}>
              {busyButton && <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" />}{connectionLabel}
            </Button>}
          </div>
        </header>
        {!verification && readFailure}
        {(verification || failed || error || accountActions || disconnectPending || app.cleanupPending || connecting) && <div className="app-connection-feedback">
          {verification && <>
            <InlineFeedback tone="warning" role="status">{t('apps.actionUnconfirmed', { action: t(verification.label) })}</InlineFeedback>
            <Button variant="outline" size="sm" disabled={checking} onClick={() => {
              void checkResult(verification, action?.kind === 'waiting' ? action : undefined)
            }}>{t('common.checkAgain')}</Button>
          </>}
          {failed && <InlineFeedback role="alert">{t(failed.unchanged ? 'apps.actionUnchanged' : 'apps.actionFailed', { action: t(failed.label) })}</InlineFeedback>}
          {error && <InlineFeedback role="alert">{t(`apps.error.${error}`)}</InlineFeedback>}
          {authorizationUnavailable && !verification && <InlineFeedback tone="warning" role="status">{t('apps.authorizationUnavailable')}</InlineFeedback>}
          {error === 'configuration_required' && <Button variant="secondary" size="sm"
            onClick={event => openConfiguration(event.currentTarget)}>{t('apps.configure')}</Button>}
          {waitingForAuthorization && <AuthorizationCountdown expiresAt={progress.expiresAt} />}
          {waitingForAuthorization && action?.kind === 'waiting' && action.attempt.id === app.attemptId && action.url
            && <a href={action.url} target="_blank" rel="noopener noreferrer" onClick={() => changeAction({ ...action, watchPopup: false })}>
            {t('apps.openAuthorization')}
          </a>}
          {cancelTarget && <Button variant="secondary" size="sm" disabled={action?.kind === 'update'}
            onClick={() => void operate({ cancelAttemptId: cancelTarget })}>{t('common.cancel')}</Button>}
          {accountActions && <>
            <Button variant="outline" size="sm" disabled={busy} onClick={() => void connect(true)}>{t('apps.replaceAccount')}</Button>
            <Button variant="destructive" size="sm" disabled={busy} onClick={() => void operate('disconnect')}>{t('apps.disconnect')}</Button>
          </>}
          {revoking && <span className="settings-help" role="status">{t('apps.revoking')}</span>}
          {disconnectPending && !revoking && <Button variant="outline" size="sm" disabled={busy}
            onClick={() => void operate('disconnect')}>{t('apps.retryRevoke')}</Button>}
          {cleaning && <span className="settings-help" role="status">{t('apps.cleaning')}</span>}
          {app.cleanupPending && !disconnectPending && !cleaning && <Button variant="outline" size="sm" disabled={busy || connecting}
            onClick={() => void operate('retry-cleanup')}>{t('apps.retryCleanup')}</Button>}
        </div>}
      </article>,
      detailTarget,
    )}
  </>
}
