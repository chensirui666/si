import { useTranslation } from 'react-i18next'
import { NoticeText } from '../i18n/messages'
import type { LocalSubmission } from '../types'
import { Button } from './ui/button'
import { InlineFeedback } from './ui/feedback'

export type SubmissionRetry = {
  retryDisabled?: boolean
  canRetrySubmission?: (local: LocalSubmission) => boolean
  onRetrySubmission?: (local: LocalSubmission) => void
}

export function SubmissionFeedback({ local, prefix, retryDisabled, canRetrySubmission, onRetrySubmission }: SubmissionRetry & {
  local: LocalSubmission
  prefix?: string
}) {
  const { t } = useTranslation()
  const status = local.accepted ? 'chat.accepted' : local.state === 'pending' ? 'chat.sending'
    : local.state === 'failed' ? 'chat.sendFailed' : 'chat.notConfirmed'
  const tone = local.accepted ? 'success' : local.state === 'failed' ? 'error' : local.state === 'unconfirmed' ? 'warning' : 'info'
  const canRetry = local.state === 'unconfirmed' && !local.accepted && onRetrySubmission
    && (canRetrySubmission?.(local) ?? Boolean(local.retry))
  return <div className="submission-status" data-state={local.state}>
    <InlineFeedback tone={tone} role="status">
      {prefix && `${prefix} · `}{local.errorMessage ? <NoticeText notice={local.errorMessage} /> : t(status)}
    </InlineFeedback>
    {canRetry && <Button variant="outline" size="sm" disabled={retryDisabled}
      onClick={() => onRetrySubmission(local)}>{t('chat.retrySend')}</Button>}
  </div>
}
