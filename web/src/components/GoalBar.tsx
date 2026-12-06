import { CrosshairIcon, PauseIcon, PlayIcon, Trash2Icon } from 'lucide-react'
import { useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { GoalControlInput, GoalView } from '@agent-learning/server/protocol'
import { controlGoal } from '../chat/client'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { Button } from './ui/button'

export function GoalBar({ goal, sessionId, disabled, onSync }: {
  goal: GoalView
  sessionId: string
  disabled: boolean
  onSync(): void
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  const pending = useRef(false)
  if (goal.status === 'done') return null

  const resume = goal.status === 'paused'
  const toggle = t(resume ? 'goal.resume' : 'goal.pause')
  const saveFailure = goal.judgeSaveFailure

  async function apply(action: GoalControlInput['action']) {
    if (disabled || pending.current) return
    pending.current = true
    setBusy(true)
    setNotice(undefined)
    try {
      await controlGoal(sessionId, { action, goalId: goal.id, expectedRevision: goal.revision })
    } catch (error) {
      setNotice(errorNotice('goal.controlFailed', error))
    } finally {
      onSync()
      pending.current = false
      setBusy(false)
    }
  }

  return <section className="goal-bar" aria-label={t('goal.label')} aria-busy={busy}>
    <div className="goal-bar-line">
      <CrosshairIcon size={16} aria-hidden="true" />
      <span className="goal-bar-objective" title={goal.objective}>{goal.objective}</span>
      <div className="goal-bar-actions">
        <Button type="button" variant="ghost" size="icon-sm" aria-label={toggle} title={toggle}
          disabled={disabled || busy} onClick={() => void apply(resume ? 'resume' : 'pause')}>
          {resume ? <PlayIcon aria-hidden="true" /> : <PauseIcon aria-hidden="true" />}
        </Button>
        <Button type="button" variant="ghost" size="icon-sm" className="text-destructive" aria-label={t('goal.clear')} title={t('goal.clear')}
          disabled={disabled || busy} onClick={() => void apply('clear')}><Trash2Icon aria-hidden="true" /></Button>
      </div>
    </div>
    {resume && goal.reason && <p className="goal-bar-reason">{goal.reason}</p>}
    {saveFailure && <div className="flex items-center gap-2">
      <p className="configuration-error" role="alert">{t(saveFailure === 'unconfirmed' ? 'goal.judgeSaveUnconfirmed'
        : saveFailure === 'storage-full' ? 'goal.judgeSaveDiskFull' : 'goal.judgeSaveFailed')}</p>
      {saveFailure !== 'unconfirmed' && <Button type="button" variant="outline" size="sm" disabled={disabled || busy}
        onClick={() => void apply('retry-judgement')}>{t('goal.retryJudgement')}</Button>}
    </div>}
    {notice && <p className="configuration-error" role="alert"><NoticeText notice={notice} /></p>}
  </section>
}
