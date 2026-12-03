import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon } from 'lucide-react'
import { cn } from '@/lib/utils'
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

type Toast = { sequence: number; tone: Tone; message: string }
type ShowToast = (message: string, options?: { tone?: Tone }) => void
const ToastContext = createContext<ShowToast>(() => {})

export function useToast() { return useContext(ToastContext) }

export function ToastProvider({ children, visible = true }: { children: ReactNode; visible?: boolean }) {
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
    {visible && toast && createPortal(<div key={toast.sequence} className="feedback-toast" role="status">
      <InlineFeedback tone={toast.tone}>{toast.message}</InlineFeedback>
    </div>, document.body)}
  </ToastContext.Provider>
}
