import { useTranslation } from 'react-i18next'
import type { LocalSubmission } from '../types'
import { Button } from './ui/button'

export type SubmissionRetry = {
  retryDisabled?: boolean
  canRetrySubmission?: (local: LocalSubmission) => boolean
  onRetrySubmission?: (local: LocalSubmission) => void
}

export function SubmissionRetryButton({ local, retryDisabled, canRetrySubmission, onRetrySubmission }: SubmissionRetry & { local: LocalSubmission }) {
  const { t } = useTranslation()
  if (local.state !== 'unconfirmed' || local.accepted || !onRetrySubmission || !canRetrySubmission?.(local)) return null
  return <Button variant="outline" size="sm" disabled={retryDisabled} onClick={() => onRetrySubmission(local)}>{t('chat.retrySend')}</Button>
}
