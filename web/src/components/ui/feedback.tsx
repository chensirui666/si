import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, RotateCwIcon, TriangleAlertIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { cn } from '@/lib/utils'
import { noticeSummary, type Notice } from '../../i18n/messages'
import { Button } from './button'
import './feedback.css'

type Tone = 'error' | 'warning' | 'success' | 'info'
const icons = { error: CircleAlertIcon, warning: TriangleAlertIcon, success: CircleCheckIcon, info: InfoIcon }

export function InlineFeedback({ as: Tag = 'div', tone = 'error', children, className, role }: {
  as?: 'div' | 'span'
  tone?: Tone
  children: ReactNode
  className?: string
  role?: 'status' | 'alert'
}) {
  const Icon = icons[tone]
  return <Tag className={cn('inline-feedback', className)} data-tone={tone} role={role}>
    <Icon aria-hidden="true" /><span className="feedback-text">{children}</span>
  </Tag>
}

export function RegionFeedback({ notice, populated, onRetry, retryLabel, className }: {
  notice: Notice
  populated: boolean
  onRetry: () => void
  retryLabel?: string
  className?: string
}) {
  const { t } = useTranslation()
  const readFailed = notice.key === 'request.failed' && !!notice.label
  const unavailable = readFailed && notice.status === 503
  const summary = noticeSummary(t, readFailed
    ? { ...notice, key: unavailable ? 'request.readUnavailable' : 'request.readFailed' } : notice)
  const detail = notice.detail?.trim()
  return <div className={cn('region-feedback', className)} data-populated={populated}>
    <div className="region-feedback-message" role="alert">
      <span className="region-feedback-icon"><TriangleAlertIcon aria-hidden="true" /></span>
      <span className="region-feedback-copy">
        <strong>{summary}</strong>
        {!unavailable && detail && detail !== summary && <> <span>{detail}</span></>}
      </span>
    </div>
    <Button type="button" variant="outline" size="sm" className="region-feedback-action"
      aria-description={unavailable ? detail : undefined} title={unavailable ? detail : undefined} onClick={onRetry}>
      <RotateCwIcon aria-hidden="true" />
      {retryLabel ?? t('common.reload')}
    </Button>
  </div>
}

type Toast = { sequence: number; tone: Tone; message: string }
type ShowToast = (message: string, options?: { tone?: Tone }) => void
const ToastContext = createContext<ShowToast>(() => {})

export function useToast() { return useContext(ToastContext) }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<Toast[]>([])
  const sequence = useRef(0)
  const show = useCallback<ShowToast>((message, { tone = 'info' } = {}) => {
    if (!message) return
    const toast = { sequence: ++sequence.current, message, tone }
    setQueue(current => [...current, toast])
  }, [])
  const toast = queue[0]
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setQueue(current => current[0] === toast ? current.slice(1) : current), 4000)
    return () => clearTimeout(timer)
  }, [toast])

  return <ToastContext.Provider value={show}>
    {children}
    {createPortal(<div aria-live="polite" aria-atomic="true" className={toast ? 'feedback-toast' : undefined} role={toast ? 'status' : undefined}>
      {toast && <InlineFeedback key={toast.sequence} className="feedback-toast-body" tone={toast.tone}>{toast.message}</InlineFeedback>}
    </div>, document.body)}
  </ToastContext.Provider>
}
