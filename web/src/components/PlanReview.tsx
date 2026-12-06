import { useEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'

import { reviewPlan, type PlanReviewAction } from '../chat/client'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { InlineFeedback } from './ui/feedback'

export function PlanReview({ sessionId, planId, steps, disabled, snapshot, onAction, onSync }: {
  sessionId: string; planId: string; steps: string[]; disabled: boolean; snapshot: ConversationSnapshot | null
  onAction: (action: PlanReviewAction) => void
  onSync: () => void
}) {
  const { t } = useTranslation()
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>()
  const [unconfirmed, setUnconfirmed] = useState<{ action: PlanReviewAction; before: ConversationSnapshot | null }>()
  const attempt = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const latestSnapshot = useRef(snapshot)
  useEffect(() => { latestSnapshot.current = snapshot }, [snapshot])
  useEffect(() => () => {
    clearTimeout(attempt.current)
    attempt.current = undefined
  }, [])

  const checked = !!unconfirmed && !!snapshot && snapshot !== unconfirmed.before
  function check(action: PlanReviewAction) {
    setUnconfirmed({ action, before: latestSnapshot.current })
    onSync()
  }

  function isDisabled(action: PlanReviewAction) {
    return disabled || busy || !!unconfirmed && (!checked || action !== unconfirmed.action)
  }

  function decide(action: PlanReviewAction) {
    if (isDisabled(action) || attempt.current !== undefined) return
    setBusy(true)
    setNotice(undefined)
    setUnconfirmed(undefined)
    onAction(action)
    const finish = (error?: unknown) => {
      if (attempt.current !== timeout) return
      clearTimeout(timeout)
      attempt.current = undefined
      setBusy(false)
      const result = errorNotice('plan.reviewFailed', error)
      if (!error || writeOutcomeUncertain(result)) {
        check(action)
      } else {
        setNotice(result)
        onSync()
      }
    }
    const timeout = attempt.current = setTimeout(finish, 12_000)
    void reviewPlan(sessionId, planId, action).then(() => {
      if (attempt.current === timeout) onSync()
    }, finish)
  }

  return <section className="plan-review" aria-label={t('plan.review')} aria-busy={busy}>
    <h2>{t('plan.review')}</h2>
    <ol>{steps.map((step, index) => <li key={index}>{step}</li>)}</ol>
    {notice && <InlineFeedback role="alert"><NoticeText notice={notice} /></InlineFeedback>}
    {unconfirmed && <InlineFeedback tone="warning" role="status">
      {t(checked ? 'plan.reviewStillPending' : 'plan.reviewUnconfirmed')}
      {!checked && <Button type="button" variant="outline" size="sm" disabled={disabled}
        onClick={() => check(unconfirmed.action)}>{t('common.checkAgain')}</Button>}
    </InlineFeedback>}
    <div className="plan-review-actions">
      <Button type="button" variant="outline" disabled={isDisabled('discuss')} onClick={() => decide('discuss')}>{t('plan.discuss')}</Button>
      <Button type="button" disabled={isDisabled('approve')} onClick={() => decide('approve')}>{t('plan.approve')}</Button>
    </div>
  </section>
}
