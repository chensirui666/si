import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { CircleAlertIcon, CircleCheckIcon, InfoIcon, TriangleAlertIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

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

type ToastOptions = { scope?: 'site' | 'chat'; tone?: Tone; id?: string }
type Toast = { sequence: number; scope: 'site' | 'chat'; tone: Tone; message: string }
type ShowToast = (message: string, options?: ToastOptions) => void
const ToastContext = createContext({ show: (() => {}) as ShowToast, setChatAnchor: (_: HTMLDivElement | null) => {}, clearChat: () => {} })

export function useToast() { return useContext(ToastContext).show }
export function useChatToast() { return useContext(ToastContext) }

export function ToastProvider({ children }: { children: ReactNode }) {
  const [queue, setQueue] = useState<Toast[]>([])
  const [chatAnchor, setAnchor] = useState<HTMLDivElement | null>(null)
  const visibleAnchor = useRef<HTMLDivElement | null>(null)
  const sequence = useRef(0)
  const recent = useRef(new Set<string>())
  const show = useCallback<ShowToast>((message, { scope = 'site', tone = 'info', id } = {}) => {
    if (!message || scope === 'chat' && !visibleAnchor.current) return
    if (id !== undefined) {
      if (recent.current.has(id)) return
      recent.current.add(id)
      if (recent.current.size > 100) recent.current.delete(recent.current.values().next().value!)
    }
    const toast = { sequence: ++sequence.current, message, scope, tone }
    setQueue(current => [...current, toast])
  }, [])
  const clearChat = useCallback(() => setQueue(current => current.some(toast => toast.scope === 'chat')
    ? current.filter(toast => toast.scope !== 'chat') : current), [])
  const setChatAnchor = useCallback((anchor: HTMLDivElement | null) => {
    visibleAnchor.current = anchor
    setAnchor(anchor)
    if (!anchor) clearChat()
  }, [clearChat])
  const context = useMemo(() => ({ show, setChatAnchor, clearChat }), [show, setChatAnchor, clearChat])
  const toast = queue[0]
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setQueue(current => current[0] === toast ? current.slice(1) : current), 4000)
    return () => clearTimeout(timer)
  }, [toast])

  const target = toast?.scope === 'chat' ? chatAnchor : typeof document !== 'undefined' ? document.body : null
  return <ToastContext.Provider value={context}>
    {children}
    {toast && target && createPortal(<div key={toast.sequence} className="feedback-toast" data-scope={toast.scope} role="status" aria-live="polite">
      <InlineFeedback tone={toast.tone}>{toast.message}</InlineFeedback>
    </div>, target)}
  </ToastContext.Provider>
}
