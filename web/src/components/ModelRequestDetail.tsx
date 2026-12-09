import { useEffect, useState } from 'react'
import { ChevronDownIcon, WifiIcon, WifiOffIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { isModelInteractionErrorCode } from '@agent-learning/model/selection'
import { assistantErrorText } from '../i18n/messages'
import type { AssistantMessage } from '@agent-learning/model'
import type { ModelRetryState } from '@agent-learning/server/protocol'
import { needsServerDeadline, retryReasons } from '../chat/model-retry'
import { TaskFailure } from './TaskFailure'

function retryTime(deadline: number) {
  return new Intl.DateTimeFormat('sv-SE', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    second: '2-digit', timeZoneName: 'longOffset',
  }).format(Math.ceil(deadline / 1000) * 1000).replace('GMT', 'UTC')
}

function RetryRecord({ label, reason, phase }: { label: string; reason: string; phase?: ModelRetryState['phase'] }) {
  const { t } = useTranslation()
  const RetryIcon = phase ? WifiIcon : WifiOffIcon
  return <details className="model-retry-record">
    <summary data-run-detail={phase}>
      <RetryIcon aria-hidden="true" />
      <span className="model-retry-label">{label}</span>
      <ChevronDownIcon className="retry-chevron" aria-hidden="true" />
    </summary>
    <p className="model-retry-reason"><span>{t('retry.reason')}</span> {reason}</p>
  </details>
}

export function ModelRequestDetail({ retry, ending }: { retry?: ModelRetryState; ending?: AssistantMessage }) {
  const { t } = useTranslation()
  const deadline = retry?.retryAt
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (deadline === undefined) return
    let timer: ReturnType<typeof setTimeout>
    function tick() {
      const now = Date.now()
      setNow(now)
      const remaining = deadline! - now
      if (remaining > 0) timer = setTimeout(tick, remaining % 1000 || 1000)
    }
    tick()
    return () => clearTimeout(timer)
  }, [deadline])

  if (retry) {
    const seconds = Math.max(0, Math.ceil(((deadline ?? now) - now) / 1000))
    const text = retry.mode === 'connection'
      ? t(retry.phase === 'waiting' ? 'retry.connectionWait' : 'retry.reconnecting', { seconds })
      : t('retry.retrying', { attempt: retry.attempt, max: retry.maxAttempts })
        + (retry.phase === 'waiting' ? t('retry.countdown', { seconds }) : '')
    const reason = retry.mode === 'connection' ? t('retry.connectionReason') : t(retryReasons[retry.reason], { status: retry.status })
    return <RetryRecord label={text + (retry.incomplete ? t('retry.incomplete') : '')} reason={reason} phase={retry.phase} />
  }

  if (ending?.stopReason === 'aborted') return <p className="message-ending" data-run-detail="aborted" role="alert">{t('retry.aborted')}</p>
  if (ending?.stopReason === 'length') return <p className="message-ending" data-run-detail="length">{t('assistant.length')}</p>
  const failure = ending?.failure
  if (!failure || isModelInteractionErrorCode(ending?.errorCode)) return ending?.stopReason === 'error'
    ? <TaskFailure title={t('assistant.turnFailed')} runDetail="failed">{assistantErrorText(t, ending)}</TaskFailure>
    : null
  const reason = t(retryReasons[failure.kind], { status: failure.status })
  const text = failure.attempts
    ? failure.retryAt === undefined ? reason : t('retry.exhaustedUntil', { reason, time: retryTime(failure.retryAt) })
    : needsServerDeadline.has(failure.kind)
      ? t(failure.kind === 'rate-limit' ? 'retry.tryLater' : 'retry.tryLaterOrSwitch', { reason })
      : reason
  return <>
    {failure.attempts && <RetryRecord label={t('retry.finished', { attempts: failure.attempts })} reason={reason} />}
    <TaskFailure title={t('assistant.turnFailed')} runDetail="failed">{text}</TaskFailure>
  </>
}
