import { useEffect, useState } from 'react'
import { CalendarClockIcon, ChevronDownIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ScheduledRunView, ScheduleView } from '@agent-learning/server/protocol'
import { getScheduleRuns } from '../chat/client'
import { errorNotice, type Notice } from '../i18n/messages'
import { TaskFailure } from './TaskFailure'
import { Button } from './ui/button'
import { RegionFeedback } from './ui/feedback'
import './schedule-run-records.css'

const runLabels = {
  pending: 'schedule.runPending', submitting: 'schedule.runSubmitting', accepted: 'chat.accepted',
  skipped: 'schedule.runSkipped', failed: 'schedule.runFailed', unknown: 'schedule.runUnknown',
  running: 'assistant.running', completed: 'assistant.completed', aborted: 'assistant.runAborted', interrupted: 'chat.interrupted',
} as const

export function ScheduleRunRecords({ schedule: { id, timezone, sessionId }, revision, onOpenSession }: {
  schedule: Pick<ScheduleView, 'id' | 'timezone' | 'sessionId'>
  revision: number
  onOpenSession?: (id: string) => void
}) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(false)
  const [runs, setRuns] = useState<ScheduledRunView[]>()
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Notice>()
  const [refresh, setRefresh] = useState(0)
  const reload = () => { if (!loading) setRefresh(value => value + 1) }
  useEffect(() => {
    if (!open) return
    const lifetime = new AbortController()
    setLoading(true)
    void getScheduleRuns(id, AbortSignal.any([lifetime.signal, AbortSignal.timeout(5000)])).then(value => {
      if (lifetime.signal.aborted) return
      setRuns(value)
      setError(undefined)
    }).catch(error => {
      if (!lifetime.signal.aborted) setError(errorNotice('schedule.runsReadFailed', error))
    }).finally(() => {
      if (!lifetime.signal.aborted) setLoading(false)
    })
    return () => lifetime.abort()
  }, [id, open, refresh, revision])

  const format = new Intl.DateTimeFormat(i18n.language, {
    timeZone: timezone, year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit',
  })

  return <details className="schedule-run-records" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary><CalendarClockIcon aria-hidden="true" />{t('schedule.runs')}<ChevronDownIcon aria-hidden="true" /></summary>
    <div className="schedule-run-content" aria-busy={loading}>
      {error ? <RegionFeedback notice={error} populated={!!runs?.length} onRetry={reload} />
        : runs && <Button type="button" size="xs" variant="secondary" disabled={loading} onClick={reload}>{t('common.reload')}</Button>}
      {loading && !runs?.length && !error && <span role="status">{t('schedule.loading')}</span>}
      {runs?.length === 0 && !loading && !error && <span role="status">{t('schedule.runsEmpty')}</span>}
      {!!runs?.length && <ol aria-label={t('schedule.runs')}>
        {runs.map(run => {
          const status = run.runStatus ?? run.status
          const title = t(runLabels[status])
          const reason = run.errorCode === 'schedule_model_invalid' ? t('schedule.modelInvalid') : run.reason
          const deliverySession = run.sessionId
          return <li key={run.id}>
            <time dateTime={new Date(run.scheduledAt).toISOString()}>{format.format(run.scheduledAt)}</time>
            {status === 'failed'
              ? <TaskFailure title={title}>{reason ?? t('schedule.runSeeConversation')}</TaskFailure>
              : <p><strong>{title}</strong>{reason && <> · <span>{reason}</span></>}</p>}
            {deliverySession && deliverySession !== sessionId && onOpenSession && <Button type="button" size="xs" variant="secondary"
              onClick={() => onOpenSession(deliverySession)}>{t('schedule.runOpen')}</Button>}
          </li>
        })}
      </ol>}
    </div>
  </details>
}
