import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { clampPreviewWidth } from './file-preview-layout'

const widthKey = 'agent-learning:file-preview-width'

function savedWidth() {
  try {
    const width = Number(localStorage.getItem(widthKey))
    return Number.isFinite(width) && width > 0 ? width : undefined
  } catch { return undefined }
}

export function FilePreviewPanel({ children, onClose, onSplit }: {
  children: ReactNode; onClose: () => void; onSplit: (split: boolean) => void
}) {
  const { t } = useTranslation()
  const panel = useRef<HTMLElement>(null)
  const drag = useRef<{ pointer: number; x: number; width: number } | undefined>(undefined)
  const [dragging, setDragging] = useState(false)
  const [width, setWidth] = useState(savedWidth)

  useLayoutEffect(() => {
    const element = panel.current
    if (!element || typeof ResizeObserver === 'undefined') return
    const measure = () => onSplit(element.clientWidth >= 620)
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(element)
    return () => { observer.disconnect(); onSplit(false) }
  }, [onSplit])

  function resize(next: number | undefined, persist = false) {
    const layout = panel.current?.parentElement
    if (!layout) return
    const clamped = next === undefined ? undefined : clampPreviewWidth(next, layout.clientWidth, window.innerWidth)
    setWidth(clamped)
    if (persist) {
      try {
        if (clamped === undefined) localStorage.removeItem(widthKey)
        else localStorage.setItem(widthKey, String(clamped))
      } catch { /* The current width still applies if storage is unavailable. */ }
    }
  }

  return <aside ref={panel} className="file-preview-panel" aria-label={t('file.preview')} data-file-preview
    style={width === undefined ? undefined : { '--file-preview-width': `${width}px` } as CSSProperties}
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) onClose() }}>
    <div className="file-preview-divider" role="separator" aria-label={t('file.resize')} aria-orientation="vertical"
      tabIndex={0} data-dragging={dragging || undefined}
      onPointerDown={event => {
        if (event.button !== 0 || !event.isPrimary || !panel.current) return
        event.preventDefault()
        drag.current = { pointer: event.pointerId, x: event.clientX, width: panel.current.offsetWidth }
        event.currentTarget.setPointerCapture(event.pointerId)
        setDragging(true)
      }}
      onPointerMove={event => {
        const start = drag.current
        if (start?.pointer === event.pointerId) resize(start.width + start.x - event.clientX)
      }}
      onPointerUp={event => {
        const start = drag.current
        if (start?.pointer === event.pointerId && start.x !== event.clientX) resize(start.width + start.x - event.clientX, true)
      }}
      onLostPointerCapture={() => { drag.current = undefined; setDragging(false) }}
      onDoubleClick={() => resize(undefined, true)}
      onKeyDown={event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
        event.preventDefault()
        if (event.key === 'Home') resize(undefined, true)
        else if (panel.current) resize(panel.current.offsetWidth + (event.key === 'ArrowLeft' ? 24 : -24), true)
      }} />
    {children}
  </aside>
}
