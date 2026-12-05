import { useCallback, useEffect, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { CircleCheckIcon, LoaderCircleIcon, RotateCwIcon, WifiOffIcon } from 'lucide-react'
import type { ChatState } from '../chat/state'
import { Button } from './ui/button'

type Recovery = 'reconnecting' | 'recovered' | undefined

export function useConnectionRecovery() {
  const [recovery, setRecovery] = useState<Recovery>()
  const trackConnection = useCallback((state: ChatState) => {
    if (state.connection === 'disconnected') setRecovery('reconnecting')
    else if (state.connection === 'ready' && state.error) setRecovery(undefined)
    else if (state.connection === 'ready' && (!state.sessionId || state.snapshot)) {
      setRecovery(current => current === 'reconnecting' ? 'recovered' : current)
    }
  }, [])
  useEffect(() => {
    if (recovery !== 'recovered') return
    const timer = setTimeout(() => setRecovery(undefined), 1800)
    return () => clearTimeout(timer)
  }, [recovery])
  return { recovery, trackConnection }
}

export function ConnectionFeedback({ state, recovery, reconnect, compact }: {
  state: ChatState
  recovery: Recovery
  reconnect?: () => void
  compact: boolean
}) {
  const { t } = useTranslation()
  const status = state.connection === 'disconnected' ? state.connectionNotice === 'chat.offline' ? 'offline' : 'disconnected'
    : state.connection === 'ready' ? recovery === 'recovered' ? 'recovered' : null
    : recovery === 'reconnecting' ? 'reconnecting'
    : state.connection === 'connecting' && state.slow ? 'slow' : null
  if (!status) return null
  const key = {
    offline: 'chat.offline', disconnected: 'chat.connectionLost', recovered: 'chat.connectionRecovered',
    reconnecting: 'chat.disconnected', slow: 'chat.connectionSlow',
  } as const
  const Icon = { offline: WifiOffIcon, disconnected: RotateCwIcon, recovered: CircleCheckIcon, reconnecting: LoaderCircleIcon, slow: LoaderCircleIcon }[status]
  const label = t(key[status])
  const className = compact ? 'chat-connection chat-connection-fallback' : 'chat-connection'
  const canReconnect = status === 'disconnected' && reconnect
  const content = <span className="chat-connection-visual">
    <Icon aria-hidden="true" />
    <span className={compact ? 'sr-only' : 'chat-connection-label'}>{label}</span>
    {!compact && canReconnect && <span className="chat-connection-action" aria-hidden="true">{t('chat.reconnectShort')}</span>}
  </span>
  if (canReconnect) return <Button type="button" size="sm" variant="ghost" className={className}
    data-state={status} aria-label={t('chat.reconnect')} aria-description={label} title={t('chat.reconnect')} onClick={reconnect}>{content}</Button>
  return <div className={className} data-state={status} role="status" title={label}>{content}</div>
}
