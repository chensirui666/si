import { isPermissionMode, type PermissionMode } from '@agent-learning/server/protocol'
import { useTranslation } from 'react-i18next'
import { useId } from 'react'
import { NoticeText, type Notice } from '../i18n/messages'
import { InlineFeedback } from './ui/feedback'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export function PermissionPicker({ mode, disabled, onSelect, id, error }: {
  mode: PermissionMode | null
  disabled?: boolean
  onSelect(mode: PermissionMode): void
  id?: string
  error?: Notice
}) {
  const { t } = useTranslation()
  const errorId = useId()
  const control = <Select value={mode ?? ''} disabled={disabled || !mode} onValueChange={value => {
    if (isPermissionMode(value) && value !== mode) onSelect(value)
  }}>
    <SelectTrigger id={id} aria-label={t('permission.label')} className={id ? undefined : 'composer-permission'}
      aria-describedby={error ? errorId : undefined}>
      <SelectValue placeholder={t('permission.label')} />
    </SelectTrigger>
    <SelectContent>
      <SelectItem value="normal">{t('permission.normal')}</SelectItem>
      <SelectItem value="read-only">{t('permission.read-only')}</SelectItem>
    </SelectContent>
  </Select>
  if (id && !error) return control
  return <div className="composer-control-feedback">
    {control}
    {error && <div id={errorId}><InlineFeedback role="status"><NoticeText notice={error} /></InlineFeedback></div>}
  </div>
}
