import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { useTranslation } from 'react-i18next'
import { previewWidths } from './file-preview-layout'
import { ResizeDivider, useResizableWidth, useViewportWidth } from './ui/ResizeDivider'

export function FilePreviewPanel({ children, onClose, onWidth }: {
  children: ReactNode; onClose: () => void; onWidth: (width: number) => void
}) {
  const { t } = useTranslation()
  const panel = useRef<HTMLElement>(null)
  const viewport = useViewportWidth()
  const [layoutWidth, setLayoutWidth] = useState(0)
  const { initial, min, max } = previewWidths(layoutWidth, viewport)
  const size = useResizableWidth('agent-learning:file-preview-width', initial, min, max)

  useLayoutEffect(() => {
    const layout = panel.current?.parentElement
    if (!layout) return
    const measure = () => setLayoutWidth(layout.clientWidth)
    measure()
    const observer = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(measure) : undefined
    observer?.observe(layout)
    return () => observer?.disconnect()
  }, [])
  useLayoutEffect(() => { onWidth(size.width) }, [size.width, onWidth])
  useLayoutEffect(() => {
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return
      const overlays = document.querySelectorAll('[role="menu"], [role="dialog"], [role="listbox"], .background-task-panel')
      for (const overlay of overlays) {
        if (overlay.closest('[hidden], [aria-hidden="true"], [data-state="closed"]')) continue
        if (overlay.getClientRects().length && getComputedStyle(overlay).visibility === 'visible') return
      }
      onClose()
    }
    window.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('keydown', escape)
      onWidth(0)
    }
  }, [onClose, onWidth])

  return <aside ref={panel} className="file-preview-panel" aria-label={t('file.preview')} data-file-preview
    style={{ width: size.width }}>
    <ResizeDivider label={t('file.resize')} side="right" size={size} />
    {children}
  </aside>
}
