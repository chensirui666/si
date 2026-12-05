import { useCallback, useEffect, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react'
import { ChevronLeftIcon, ChevronRightIcon, EllipsisIcon, LoaderCircleIcon, PlusIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { McpServerView, PluginView } from '@agent-learning/server/protocol'
import { cancelMcpOAuth, deleteMcpServer, enableMcpServer, preparePluginMcp, reconnectMcpServer, saveMcpToken, startMcpOAuth } from '../chat/client'
import { McpSettings, reserveAuthorizationPopup } from '../components/McpSettings'
import { Button } from '../components/ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../components/ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '../components/ui/dropdown-menu'
import { InlineFeedback, RegionFeedback } from '../components/ui/feedback'
import { Switch } from '../components/ui/switch'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { McpConnectionCard, type McpConnectionAction } from './McpConnectionCard'
import { PluginAppRow, PluginIcon } from './PluginAppRow'
import { pluginMcpPanelId } from './PluginSettings'

export type McpTarget = { id: string; pluginId?: string }
export type McpConnectionTarget = McpTarget & { serverId?: string }
export type McpComponent = PluginView['mcp'][number]
export type McpConnectionIssue = { target: McpTarget; notice: Notice }
type ConnectionCheck = {
  target: McpTarget
  serverId: string
  scope: string
  trigger: HTMLElement | null
  authorized?: boolean
  unconfirmedRequest?: boolean
} & ({ phase: 'requesting' | 'checking' } | { phase: 'failed'; notice: Notice })
type AuthorizationIntent = {
  popup: Window | null | undefined
  phase: 'requested' | 'connecting' | 'opening'
  key: string
  cancelled?: boolean
}
type AuthorizationAttempt = { attemptId: string; url?: string; popup?: Window }
type DeleteFeedback = { state: 'checking' | 'verified' } | { state: 'rejected' | 'still-present' | 'unconfirmed'; notice: Notice }
type CardNotice = { key: string; notice: Notice; check?: () => void }

type Entry = {
  target: McpTarget
  name: string
  description?: string
  plugin?: PluginView
  component?: McpComponent
  server?: McpServerView
}

const targetKey = ({ id, pluginId }: McpTarget) => JSON.stringify([pluginId, id])

export function mcpStatus(server?: McpServerView, component?: McpComponent, paused?: boolean) {
  if (paused || server?.pluginEnabled === false) return 'disabled'
  if (server?.status === 'connection_failed' || server?.status === 'disconnected') return 'unavailable'
  if (server?.status === 'authorization_required' && server.transport === 'http' && server.authMode === 'token') return 'credential_required'
  return server?.status ?? component?.status ?? 'not_connected'
}

export function needsMcpSetup(status: ReturnType<typeof mcpStatus>) {
  return status === 'authorization_required' || status === 'credential_required'
    || status === 'dependency_required' || status === 'failed'
}

type Props = {
  plugins: PluginView[] | null
  servers: McpServerView[] | null
  readError?: Notice | null
  visible: boolean
  scope?: string
  installIssue?: McpConnectionIssue
  selected?: McpTarget
  onSelect(value?: McpTarget): void
  connection?: McpConnectionTarget
  showConnection: boolean
  onConnection: Dispatch<SetStateAction<McpConnectionTarget | undefined>>
  renderPluginDetail?: (renderRows: (pluginId: string) => ReactNode) => ReactNode
  restorePluginFocus?(): void
  refreshServers(options?: { requireCurrent?: boolean }): Promise<McpServerView[] | undefined>
  refreshPlugins(options?: { requireCurrent?: boolean }): Promise<PluginView[] | undefined>
  onRemoved(id: string): void
}

export function PluginMcpSettings({ plugins, servers, visible, scope, installIssue, selected, onSelect, connection, showConnection, onConnection,
  renderPluginDetail, restorePluginFocus, refreshServers, refreshPlugins, onRemoved, readError }: Props) {
  const { t, i18n } = useTranslation()
  const [editor, setEditor] = useState<{ original?: McpServerView }>()
  const [removing, setRemoving] = useState<McpServerView>()
  const [deleteFeedback, setDeleteFeedback] = useState<DeleteFeedback>()
  const [notice, setNotice] = useState<Notice>()
  const [disableIssue, setDisableIssue] = useState<{ id: string; notice: Notice; unconfirmed?: boolean }>()
  const [savedServerId, setSavedServerId] = useState<string>()
  const [busy, setBusy] = useState(false)
  const [attempts, setAttempts] = useState<Record<string, AuthorizationAttempt | undefined>>({})
  const [connectionNotice, setConnectionNotice] = useState<CardNotice>()
  const [working, setWorking] = useState<string>()
  const [check, setCheck] = useState<ConnectionCheck>()
  const [checkIssue, setCheckIssue] = useState<McpConnectionIssue>()
  const intents = useRef(new Map<string, AuthorizationIntent>()).current
  const actionLock = useRef(false)
  const connectionLock = useRef<{ key: string } | undefined>(undefined)
  const add = useRef<HTMLButtonElement>(null)
  const more = useRef<HTMLButtonElement>(null)
  const editorFocus = useRef<HTMLButtonElement | null>(null)
  const connectionFocus = useRef<HTMLElement | null>(null)
  const byId = new Map((servers ?? []).map(item => [item.id, item]))
  const owned: Entry[] = (plugins ?? []).filter(item => item.installed).flatMap(plugin => plugin.mcp.map(component => {
    const copy = (!i18n.language.startsWith('zh') && plugin.english) || plugin
    const description = t(`plugins.summary.${plugin.id}`, { defaultValue: copy.description })
    return { plugin, component, target: { id: component.id, pluginId: plugin.id }, name: component.name,
      description, server: component.serverId ? byId.get(component.serverId) : undefined }
  }))
  const custom: Entry[] = (servers ?? []).filter(item => !item.pluginId).map(server => ({
    target: { id: server.id }, name: server.name, description: server.transport === 'http' ? server.url : server.command, server,
  }))
  const find = (target?: McpTarget) => target && (target.pluginId ? owned : custom).find(entry =>
    entry.target.pluginId === target.pluginId && (entry.target.id === target.id || entry.server?.id === target.id))
  const detail = find(selected)
  const connectionComponent = connection?.pluginId ? plugins?.find(plugin => plugin.id === connection.pluginId && plugin.installed)
    ?.mcp.find(component => component.id === connection.id || component.serverId === connection.id) : undefined
  const connectionRemoved = connection?.pluginId && plugins !== null
    && (!connectionComponent || !!connection.serverId && connectionComponent.serverId !== connection.serverId)
  const connecting = showConnection && !connectionRemoved ? find(connection) : undefined
  const cardServer = connecting?.server
  const cardKey = connecting && targetKey(connecting.target)
  const cardAttempt = cardServer?.attemptId
  const cardAuthorization = cardServer && attempts[cardServer.id]
  const refresh = useCallback(() => Promise.all([refreshPlugins(), refreshServers()]), [refreshPlugins, refreshServers])

  const openConnection = useCallback((target: McpConnectionTarget, trigger: HTMLElement | null) => {
    connectionFocus.current = trigger
    setConnectionNotice(undefined)
    onConnection(target)
  }, [onConnection])

  useEffect(() => {
    if (!check) return
    if (check.scope !== scope) {
      setCheck(undefined)
      return
    }
    if (check.phase === 'failed') {
      setCheckIssue({ target: check.target, notice: check.notice })
      setCheck(undefined)
      return
    }
    if (check.phase !== 'checking') return
    let stopped = false
    let timer: number
    const finish = (issue?: Notice) => {
      stopped = true
      window.clearTimeout(timer)
      window.clearTimeout(deadline)
      if (issue) setCheckIssue({ target: check.target, notice: issue })
      setCheck(undefined)
    }
    const deadline = window.setTimeout(() => finish({ key: 'mcp.statusUnconfirmed' }), 30_000)
    const readStatus = async () => {
      const latest = await refreshServers({ requireCurrent: true })
      if (stopped) return
      const server = latest?.find(item => item.id === check.serverId)
      const status = mcpStatus(server)
      if (latest && (!server || status === 'disabled')) {
        finish(check.unconfirmedRequest ? { key: server ? 'mcp.stillDisabled' : 'mcp.missing' } : undefined)
      } else if (!server || isConnecting(status) || status === 'not_connected') {
        timer = window.setTimeout(() => { void readStatus() }, 1000)
      } else if (status === 'unavailable') {
        finish({ key: 'plugins.status.unavailable', detail: server.error })
      } else if (check.authorized && status === 'authorization_required') {
        finish({ key: 'plugins.authorizationRejectedByService' })
      } else {
        finish()
        if (needsMcpSetup(status)) openConnection({ ...check.target, serverId: server.id }, check.trigger)
      }
    }
    void readStatus()
    return () => {
      stopped = true
      window.clearTimeout(timer)
      window.clearTimeout(deadline)
    }
  }, [check, scope, refreshServers, openConnection])

  const forget = useCallback((key: string) => {
    intents.get(key)?.popup?.close()
    intents.delete(key)
  }, [intents])

  useEffect(() => {
    if (!connection) return
    if (connectionRemoved) {
      const key = targetKey(connection)
      const id = connection.serverId
      if (id) {
        forget(id)
        attempts[id]?.popup?.close()
        setAttempts(previous => previous[id] ? { ...previous, [id]: undefined } : previous)
      }
      if (connectionLock.current?.key === key) connectionLock.current = undefined
      setWorking(current => current === key ? undefined : current)
      setConnectionNotice(current => current?.key === key ? undefined : current)
      onConnection(current => current === connection ? undefined : current)
    } else if (!connection.serverId && connectionComponent?.serverId) {
      const serverId = connectionComponent.serverId
      onConnection(current => current === connection ? { ...connection, serverId } : current)
    }
  }, [attempts, connection, connectionComponent, connectionRemoved, forget, onConnection])

  useEffect(() => {
    if (!cardServer || !cardAuthorization || !cardKey || !connecting?.target) return
    const result = cardServer.authorizationResults?.find(item => item.attemptId === cardAuthorization.attemptId)
    if (!result) return
    setAttempts(previous => ({ ...previous, [cardServer.id]: undefined }))
    if (result.status === 'succeeded') {
      const trigger = Array.from(document.querySelectorAll<HTMLButtonElement>('[data-mcp-switch]'))
        .find(button => button.dataset.mcpSwitch === cardKey && !button.closest('[hidden]'))
      connectionFocus.current = trigger ?? connectionFocus.current
      if (scope && cardServer.status !== 'connected') {
        setCheckIssue(undefined)
        setCheck({ target: connecting.target, serverId: cardServer.id, scope, trigger: null, authorized: true, phase: 'checking' })
      }
      onConnection(undefined)
    } else if (result.status !== 'cancelled') {
      setConnectionNotice({ key: cardKey, notice: { key: result.status === 'denied' ? 'plugins.authorizationDeclined'
        : result.status === 'expired' ? 'plugins.authorizationExpired' : 'plugins.authorizationNotCompleted' } })
    }
  }, [cardAuthorization, cardKey, cardServer, connecting?.target, onConnection, scope])

  const finishCustomRemoval = useCallback((id: string) => {
    forget(id)
    setAttempts(previous => ({ ...previous, [id]: undefined }))
    setSavedServerId(current => current === id ? undefined : current)
    onSelect(undefined)
  }, [forget, onSelect])
  const confirmedAbsentId = removing && (deleteFeedback?.state === 'unconfirmed' || deleteFeedback?.state === 'still-present')
    && servers && !servers.some(item => item.id === removing.id) ? removing.id : undefined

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
      const servers = await refreshServers({ requireCurrent: true })
      const latest = servers?.find(item => item.id === id)
      if (servers && !latest) return
      if (intent.cancelled) {
        await cancelMcpOAuth(id, attempt.attemptId).catch(() => undefined)
        return
      }
      if (intents.get(key) !== intent) return
      const completed = latest?.authorizationResults?.some(result => result.attemptId === attempt.attemptId)
      let openedPopup: Window | undefined
      if (attempt.authorizationUrl && !completed) {
        if (intent.popup === undefined) {
          try { intent.popup = reserveAuthorizationPopup() }
          catch { intent.popup = null }
        }
        const popup = intent.popup
        if (popup && !popup.closed) {
          try {
            popup.location.replace(attempt.authorizationUrl)
            intent.popup = undefined
            openedPopup = popup
          } catch { popup.close() }
        }
      }
      setAttempts(previous => ({ ...previous, [key]: {
        attemptId: attempt.attemptId, url: attempt.authorizationUrl, popup: openedPopup,
      } }))
    } catch (failure) {
      if (intents.get(key) !== intent) return
      const nextNotice = errorNotice('settings.updateFailed', failure)
      if (nextNotice.status === 409 || writeOutcomeUncertain(nextNotice)) {
        async function check() {
          const next = (await refreshServers({ requireCurrent: true }))?.find(item => item.id === id)
          if (next?.enabled && (isConnecting(mcpStatus(next)) || next.status === 'connected')) {
            setConnectionNotice(current => current?.key === intent.key ? undefined : current)
          } else if (next?.status === 'authorizing' && next.attemptId) {
            const attemptId = next.attemptId
            setAttempts(current => ({ ...current, [id]: { attemptId } }))
            setConnectionNotice({ key: intent.key, notice: { key: 'mcp.authorizationLinkUnconfirmed' } })
          } else if (next) {
            setConnectionNotice({ key: intent.key, notice: nextNotice })
          } else {
            setConnectionNotice({ key: intent.key, notice: { key: 'mcp.statusUnconfirmed' }, check: () => { void check() } })
          }
        }
        await check()
        return
      }
      setConnectionNotice({ key: intent.key, notice: nextNotice })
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
        if (!writeOutcomeUncertain(uncertain)) {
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

  async function disableServer(server: McpServerView, previous?: Notice) {
    if (actionLock.current) return
    const intent = intents.get(server.id)
    if (intent) intent.cancelled = true
    forget(server.id)
    attempts[server.id]?.popup?.close()
    setAttempts(previous => ({ ...previous, [server.id]: undefined }))
    actionLock.current = true
    setBusy(true)
    try {
      let uncertain = previous
      if (!uncertain) {
        setDisableIssue(undefined)
        try {
          await enableMcpServer(server.id, false)
          await refresh()
          return
        } catch (failure) {
          uncertain = errorNotice('settings.updateFailed', failure)
          if (!writeOutcomeUncertain(uncertain)) {
            setDisableIssue({ id: server.id, notice: uncertain })
            return
          }
        }
      }
      setDisableIssue({ id: server.id, notice: uncertain, unconfirmed: true })
      const latest = await refreshServers({ requireCurrent: true })
      if (latest) setDisableIssue(latest.some(item => item.id === server.id && item.enabled)
        ? { id: server.id, notice: uncertain } : undefined)
    } finally {
      actionLock.current = false
      setBusy(false)
    }
  }

  async function checkConnection(entry: Entry, trigger: HTMLElement | null) {
    const { target, plugin, component, server } = entry
    if (scope === undefined || check) return
    setCheckIssue(undefined)
    const status = mcpStatus(server, component, plugin?.enabled === false)
    if ((!server || server.enabled) && (needsMcpSetup(status) || status === 'authorizing')) {
      openConnection({ ...target, serverId: server?.id }, trigger)
      return
    }
    if (!server) return
    const attempt: ConnectionCheck = { target, serverId: server.id, scope, trigger, phase: 'requesting' }
    setCheck(attempt)
    try {
      await (server.enabled ? reconnectMcpServer(server.id) : enableMcpServer(server.id, true))
      setCheck(current => current === attempt ? { ...attempt, phase: 'checking' } : current)
      void refreshPlugins()
    } catch (failure) {
      const notice = errorNotice('plugins.status.unavailable', failure)
      setCheck(current => current === attempt
        ? writeOutcomeUncertain(notice) ? { ...attempt, phase: 'checking', unconfirmedRequest: true } : { ...attempt, phase: 'failed', notice }
        : current)
    }
  }

  function saved(item: McpServerView, popup: Window | null | undefined) {
    const target = { id: item.id }
    const key = item.id
    forget(key)
    if (item.transport === 'http' && item.authMode === 'oauth' && item.status !== 'connected') {
      intents.set(key, { popup, phase: 'connecting', key: targetKey(target) })
      onConnection(target)
      advance(item.id, item.status)
    } else popup?.close()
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

  async function runConnection(entry: Entry, operation: () => Promise<unknown>, {
    afterRead, cancelledAttempt, readOnly = false,
  }: { afterRead?: (server: McpServerView | undefined, confirmed: boolean) => void; cancelledAttempt?: string; readOnly?: boolean } = {}) {
    if (connectionLock.current) return
    const key = targetKey(entry.target)
    const pending = { key }
    connectionLock.current = pending
    setWorking(key)
    setConnectionNotice(undefined)
    try {
      await operation()
      if (!readOnly) await refresh()
    }
    catch (failure) {
      if (connectionLock.current !== pending) return
      const cause = errorNotice('settings.updateFailed', failure)
      if (!writeOutcomeUncertain(cause)) {
        setConnectionNotice({ key, notice: cause })
        return
      }
      async function check() {
        const [currentServers, currentPlugins] = await Promise.all([refreshServers({ requireCurrent: true }),
          entry.component && refreshPlugins({ requireCurrent: true })])
        const component = currentPlugins?.find(plugin => plugin.id === entry.plugin?.id)?.mcp.find(item => item.id === entry.component?.id)
        const id = component?.serverId ?? entry.server?.id
        const server = currentServers?.find(item => item.id === id)
        if (!currentServers || entry.component && !currentPlugins) {
          setConnectionNotice({ key, notice: { key: 'mcp.statusUnconfirmed' }, check: () => { void runConnection(entry, check, { readOnly: true }) } })
          return
        }
        const confirmed = cancelledAttempt ? server?.attemptId !== cancelledAttempt
          : server?.status === 'connected' || server?.status !== entry.server?.status || server?.hasCredential !== entry.server?.hasCredential
            || component?.status !== entry.component?.status || component?.serverId !== entry.component?.serverId
        afterRead?.(server, confirmed)
        if (!confirmed) setConnectionNotice({ key, notice: cause })
      }
      await check()
    }
    finally {
      if (connectionLock.current === pending) {
        connectionLock.current = undefined
        setWorking(undefined)
      }
    }
  }

  function closeConnection(entry: Entry) {
    const id = entry.server?.id
    if (id) {
      const intent = intents.get(id)
      if (intent) intent.cancelled = true
      forget(id)
      const attempt = attempts[id]
      if (attempt && !entry.server?.authorizationResults?.some(result => result.attemptId === attempt.attemptId)) {
        attempt.popup?.close()
        void cancelMcpOAuth(id, attempt.attemptId).catch(() => undefined).finally(refresh)
      }
      setAttempts(previous => ({ ...previous, [id]: undefined }))
    }
    const key = targetKey(entry.target)
    if (connectionLock.current?.key === key) {
      connectionLock.current = undefined
      setWorking(undefined)
    }
    onConnection(undefined)
  }

  function cancelAuthorization(entry: Entry, attemptId: string) {
    if (!entry.server) return
    const { id } = entry.server
    function finish() {
      forget(id)
      attempts[id]?.popup?.close()
      setAttempts(previous => ({ ...previous, [id]: undefined }))
    }
    void runConnection(entry, async () => {
      await cancelMcpOAuth(id, attemptId)
      finish()
    }, { cancelledAttempt: attemptId, afterRead: (_, confirmed) => { if (confirmed) finish() } })
  }

  function submitConnection(entry: Entry, action: McpConnectionAction, token?: string) {
    const { server, plugin, component } = entry
    if (connectionLock.current) return
    if (action === 'login' && server) {
      if (intents.has(server.id)) return
      let popup: Window | null
      try { popup = reserveAuthorizationPopup() }
      catch { popup = null }
      const intent: AuthorizationIntent = { popup, phase: 'requested', key: targetKey(entry.target) }
      intents.set(server.id, intent)
      setAttempts(previous => ({ ...previous, [server.id]: undefined }))
      void runConnection(entry, async () => {
        try {
          if (server.status === 'authorization_required' && server.enabled) {
            await authorize(server.id, intent)
            return
          }
          const next = await (server.enabled ? reconnectMcpServer(server.id) : enableMcpServer(server.id, true))
          if (intents.get(server.id) !== intent) return
          intent.phase = 'connecting'
          advance(server.id, next.status)
        } catch (error) {
          if (!writeOutcomeUncertain(errorNotice('settings.updateFailed', error))) forget(server.id)
          throw error
        }
      }, { afterRead: (next, confirmed) => {
        if (!confirmed || !next || intents.get(server.id) !== intent) {
          if (intents.get(server.id) === intent) forget(server.id)
          return
        }
        intent.phase = 'connecting'
        advance(server.id, next.status)
      } })
    } else {
      void runConnection(entry, async () => {
        if (action === 'token' && token) {
          if (server) await saveMcpToken(server.id, token)
          else if (plugin && component) await preparePluginMcp(plugin.id, component.id, { token })
        } else if (action === 'prepare' && plugin && component) {
          await preparePluginMcp(plugin.id, component.id, { confirm: true })
        } else if (server) {
          await (server.enabled ? reconnectMcpServer(server.id) : enableMcpServer(server.id, true))
        }
      })
    }
  }

  const noticeText = (message: Notice) => <InlineFeedback tone={message.key === 'mcp.deleteCleanupFailed' ? 'warning' : 'error'}
    role={message.key === 'mcp.deleteCleanupFailed' ? 'status' : 'alert'}><NoticeText notice={message} /></InlineFeedback>
  const select = (target?: McpTarget) => {
    setNotice(undefined)
    setSavedServerId(undefined)
    onSelect(target)
  }

  const toggle = (entry: Entry) => {
    const { plugin, component, server, name, target } = entry
    const status = mcpStatus(server, component, plugin?.enabled === false)
    const active = status === 'connected'
    const key = targetKey(target)
    const loading = isConnecting(status) || working === key || !!check && targetKey(check.target) === key
    const awaitingCheck = server?.enabled && disableIssue?.id === server.id && disableIssue.unconfirmed
      || !active && checkIssue?.notice.key === 'mcp.statusUnconfirmed' && targetKey(checkIssue.target) === key
    const disabled = busy || !!check || awaitingCheck || plugin?.enabled === false || server?.pluginEnabled === false || !server && !needsMcpSetup(status)
    return <span className="relative inline-flex">
      <Switch className="plugin-row-toggle" checked={active} aria-busy={loading || undefined} data-mcp-switch={key}
        aria-label={t('mcp.toggle', { name })} aria-disabled={loading || undefined} disabled={!loading && disabled}
        onCheckedChange={() => {
          if (loading || disabled) return
          if (active && server) void disableServer(server)
          else void checkConnection(entry, document.activeElement instanceof HTMLElement ? document.activeElement : null)
        }} />
      {loading && <LoaderCircleIcon aria-hidden="true" className="plugin-install-spinner pointer-events-none absolute left-1 top-1 size-3" />}
    </span>
  }

  const connectionIssue = (entry: Entry) => {
    const status = mcpStatus(entry.server, entry.component, entry.plugin?.enabled === false)
    const key = targetKey(entry.target)
    const server = entry.server
    if (server && disableIssue?.id === server.id && server.enabled) {
      return disableIssue.unconfirmed ? <div className="feedback-with-action">
        <InlineFeedback tone="warning" role="status">{t('settings.writeUnconfirmed')}</InlineFeedback>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void disableServer(server, disableIssue.notice)}>{t('mcp.checkAgain')}</Button>
      </div> : noticeText(disableIssue.notice)
    }
    if (status === 'connected' || check && targetKey(check.target) === key) return
    if (checkIssue && targetKey(checkIssue.target) === key) {
      if (checkIssue.notice.key === 'mcp.statusUnconfirmed' && server && scope) return <div className="feedback-with-action">
        <InlineFeedback tone="warning" role="status"><NoticeText notice={checkIssue.notice} /></InlineFeedback>
        <Button variant="outline" size="sm" onClick={event => {
          setCheckIssue(undefined)
          setCheck({ target: entry.target, serverId: server.id, scope, trigger: event.currentTarget, phase: 'checking', unconfirmedRequest: true })
        }}>{t('mcp.checkAgain')}</Button>
      </div>
      if (!isConnecting(status)) return noticeText(checkIssue.notice)
    }
    if (status === 'unavailable' && installIssue && targetKey(installIssue.target) === key) return noticeText(installIssue.notice)
    if (status === 'unavailable') return noticeText({ key: 'plugins.status.unavailable', detail: server?.error ?? entry.component?.error })
  }
  const row = (entry: Entry, openLabel?: string) => <PluginAppRow key={targetKey(entry.target)} name={entry.name} description={entry.description}
    icon={<PluginIcon src={entry.plugin?.composerIconUrl} fallbackSrc={entry.plugin?.logoUrl} />} onOpen={() => select(entry.target)}
    openLabel={openLabel} trailing={<ChevronRightIcon aria-hidden="true" />} action={toggle(entry)} feedback={connectionIssue(entry)} />
  const renderRows = (pluginId: string) => <>
    {readError && !check && !disableIssue?.unconfirmed && <RegionFeedback notice={readError}
      populated={owned.some(entry => entry.target.pluginId === pluginId)} onRetry={() => { void refreshServers() }} />}
    <ul className="plugin-management-list">
      {owned.filter(entry => entry.target.pluginId === pluginId).map(entry => row(entry, t('plugins.manageMcp', { name: entry.name })))}
    </ul>
  </>
  const server = detail?.server
  const cardComponent = connecting?.component
  const cardStatus = mcpStatus(cardServer, cardComponent, connecting?.plugin?.enabled === false)
  const cardPluginName = connecting?.plugin && ((!i18n.language.startsWith('zh') && connecting.plugin.english) || connecting.plugin).name
  const cardName = cardPluginName && cardPluginName.toLowerCase() === connecting?.name.toLowerCase()
    ? cardPluginName : connecting?.name
  const cardAction: McpConnectionAction = cardStatus === 'credential_required' ||
      cardServer?.transport === 'http' && cardServer.authMode === 'token' && !cardServer.hasCredential ? 'token'
    : !cardServer && (cardStatus === 'dependency_required' || cardStatus === 'failed') ? 'prepare'
      : cardServer?.transport === 'http' && cardServer.authMode === 'oauth' ? 'login' : 'connect'
  const cardLoading = !!cardKey && working === cardKey || isConnecting(cardStatus) || !!cardComponent?.serverId && !cardServer
  const cardPhase = connecting?.plugin?.enabled === false || cardServer?.pluginEnabled === false ? 'paused'
    : cardServer && intents.get(cardServer.id)?.phase === 'opening' ? 'opening'
      : cardLoading ? 'connecting'
        : cardStatus === 'authorizing' ? 'authorizing'
          : cardStatus === 'connected' ? 'connected' : 'ready'

  return <>
    {renderPluginDetail?.(renderRows)}
    <div className="plugin-settings-panel" role="tabpanel" aria-label={t('plugins.mcp')} id={pluginMcpPanelId} hidden={!visible}>
      <div className="plugin-management">
        {!selected && <>
        <section className="plugin-group">
          <h2>{t('plugins.pluginMcp')}</h2>
          {owned.length ? <ul aria-label={t('plugins.pluginMcp')} className="plugin-management-list">
            {owned.map(entry => row(entry))}
          </ul> : <p className="settings-help">{t('plugins.noPluginMcp')}</p>}
        </section>
        <section className="plugin-group">
          <header className="plugins-header">
            <h2>{t('plugins.customMcp')}</h2>
            <Button ref={add} size="sm" className="bg-black active:bg-black" disabled={!servers || busy}
              onClick={event => openEditor(event.currentTarget)}><PlusIcon aria-hidden="true" />{t('mcp.add')}</Button>
          </header>
          {custom.length ? <ul aria-label={t('plugins.customMcp')} className="plugin-management-list">
            {custom.map(entry => row(entry))}
          </ul> : <p className="settings-help">{t('plugins.noCustomMcp')}</p>}
        </section>
        </>}
        {selected && <Button variant="ghost" size="sm" className="mcp-back" onClick={() => select(undefined)}>
          <ChevronLeftIcon aria-hidden="true" />{t('plugins.backMcp')}
        </Button>}
        {readError && !check && !disableIssue?.unconfirmed && <RegionFeedback notice={readError} populated={selected ? !!detail : owned.length + custom.length > 0}
          onRetry={() => { void refreshServers() }} />}
        {selected && !detail && !readError && servers && <RegionFeedback notice={{ key: 'mcp.missing' }} populated={false} onRetry={() => { void refresh() }} />}
        {notice && !removing && noticeText(notice)}
        {detail && <article className="plugin-detail mcp-detail" aria-label={detail.name}>
          <header className="plugins-header">
            <div className="plugin-detail-heading">
              <PluginIcon src={detail.plugin?.logoUrl} fallbackSrc={detail.plugin?.composerIconUrl} />
              <h2>{detail.name}</h2>
            </div>
            <div className="plugin-actions">
              {toggle(detail)}
              {server && (!server.pluginId || server.enabled && server.status !== 'connected' && server.pluginEnabled !== false) && <DropdownMenu modal={false}>
                <DropdownMenuTrigger asChild>
                  <Button ref={more} variant="ghost" size="icon-sm" aria-label={t('mcp.moreActions')} disabled={busy}><EllipsisIcon aria-hidden="true" /></Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" onCloseAutoFocus={event => { if (editor || removing) event.preventDefault() }}>
                  {server.enabled && server.status !== 'connected' && <DropdownMenuItem disabled={disableIssue?.id === server.id && disableIssue.unconfirmed}
                    onSelect={() => { void disableServer(server) }}>
                    {t('plugins.disableMcp')}
                  </DropdownMenuItem>}
                  {!server.pluginId && <>
                    <DropdownMenuItem onSelect={() => openEditor(more.current, server)}>{t('common.edit')}</DropdownMenuItem>
                    <DropdownMenuItem className="delete-provider" onSelect={() => {
                      setNotice(undefined)
                      setDeleteFeedback(undefined)
                      setRemoving(server)
                    }}>{t('common.delete')}</DropdownMenuItem>
                  </>}
                </DropdownMenuContent>
              </DropdownMenu>}
            </div>
          </header>
          {connectionIssue(detail)}
          {detail.plugin && detail.description && <p className="settings-help">{detail.description}</p>}
          {server && savedServerId === server.id && <InlineFeedback tone="success" role="status">{t('mcp.saved')}</InlineFeedback>}
          {server && <dl className="plugin-facts">
            <dt>{t('plugins.transport')}</dt><dd>{t(server.transport === 'stdio' ? 'plugins.stdio' : 'plugins.http')}</dd>
            {server.transport === 'http' && <><dt>{t('mcp.url')}</dt><dd>{server.url}</dd></>}
            {server.transport === 'stdio' && !server.pluginId && <><dt>{t('plugins.command')}</dt><dd><code>{server.command}</code></dd></>}
          </dl>}
          {!!server?.tools.length && <Collapsible className="mcp-tools plugin-tool-list">
            <CollapsibleTrigger asChild><Button type="button" variant="ghost" size="sm" className="group">
              <ChevronRightIcon aria-hidden="true" className="group-data-[state=open]:rotate-90" />
              {t('mcp.tools', { count: server.tools.length })}
            </Button></CollapsibleTrigger>
            <CollapsibleContent asChild><ul>{server.tools.map(tool => <li key={tool.name}>
              <code>{tool.name}</code>{tool.description && <p>{tool.description}</p>}
            </li>)}</ul></CollapsibleContent>
          </Collapsible>}
        </article>}
      </div>
    </div>
    {editor && <McpSettings original={editor.original} servers={servers} refresh={() => refreshServers({ requireCurrent: true })}
      onClose={() => setEditor(undefined)} onSaved={saved} restoreFocus={() => {
        if (editorFocus.current?.isConnected) editorFocus.current.focus()
        else (more.current ?? add.current)?.focus()
      }} />}
    {removing && <Dialog open onOpenChange={open => { if (!open && !busy) setRemoving(undefined) }}>
      <DialogContent className="form-dialog" closeLabel={t('common.close')} onCloseAutoFocus={event => {
        event.preventDefault()
        const trigger = more.current ?? add.current
        trigger?.focus()
      }}>
        <DialogTitle>{t('settings.deleteTitle', { name: removing.name })}</DialogTitle>
        {deleteFeedback?.state === 'verified' || confirmedAbsentId ? <>
          <DialogDescription><InlineFeedback as="span" tone="warning" role="status">{t('mcp.deleteVerified')}</InlineFeedback></DialogDescription>
          <div className="provider-actions"><Button onClick={() => setRemoving(undefined)}>{t('common.done')}</Button></div>
        </> : <>
          <DialogDescription>{t('mcp.deleteDescription', { name: removing.name })}</DialogDescription>
          {notice && noticeText(notice)}
          {deleteFeedback?.state === 'checking' && <InlineFeedback tone="info" role="status">{t('mcp.deleteChecking')}</InlineFeedback>}
          {deleteFeedback?.state === 'unconfirmed' && <div className="feedback-with-action">
            <InlineFeedback tone="warning" role="status">
              {t('mcp.deleteUnconfirmed')}
              {deleteFeedback.notice.detail && <> · <span>{deleteFeedback.notice.detail}</span></>}
            </InlineFeedback>
            <Button variant="outline" onClick={() => { void removeCustomServer(removing.id, deleteFeedback.notice) }}>{t('mcp.checkAgain')}</Button>
          </div>}
          {(deleteFeedback?.state === 'rejected' || deleteFeedback?.state === 'still-present') && noticeText(deleteFeedback.notice)}
          <div className="provider-actions">
            <Button variant="outline" disabled={busy} onClick={() => setRemoving(undefined)}>{t('common.cancel')}</Button>
            <Button variant="outline" className="delete-provider" disabled={busy || deleteFeedback?.state === 'unconfirmed'}
              onClick={() => void removeCustomServer(removing.id)}>{t(busy && !deleteFeedback ? 'common.deleting' : 'common.delete')}</Button>
          </div>
        </>}
      </DialogContent>
    </Dialog>}
    {connecting && <McpConnectionCard key={cardKey} name={cardName ?? connecting.name} pluginName={cardPluginName}
      logoUrl={connecting.plugin?.logoUrl} composerIconUrl={connecting.plugin?.composerIconUrl}
      action={cardAction} phase={cardPhase} error={cardAction === 'login' ? undefined : cardServer?.error ?? cardComponent?.error}
      notice={connectionNotice?.key === cardKey && cardPhase !== 'connected' ? connectionNotice?.notice : undefined}
      onCheck={connectionNotice?.key === cardKey && cardPhase !== 'connected' ? connectionNotice?.check : undefined}
      authorizationUrl={cardAttempt === cardAuthorization?.attemptId ? cardAuthorization?.url : undefined}
      canCancelAuthorization={cardPhase === 'authorizing' && !!cardAttempt}
      onSubmit={token => submitConnection(connecting, cardAction, token)}
      onClose={() => closeConnection(connecting)}
      onCancelAuthorization={() => { if (cardAttempt) cancelAuthorization(connecting, cardAttempt) }}
      restoreFocus={() => {
        const trigger = connectionFocus.current
        connectionFocus.current = null
        if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus()
        else restorePluginFocus?.()
      }} />}
  </>
}

function isConnecting(status: ReturnType<typeof mcpStatus>): boolean {
  return status === 'preparing' || status === 'connecting' || status === 'recovering'
}
