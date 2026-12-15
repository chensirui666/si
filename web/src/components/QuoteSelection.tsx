import { useEffect, useState, type RefObject } from 'react'
import { QuoteIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'

export function QuoteSelection({ list, onQuote, positionWithin }: {
  list: RefObject<HTMLElement | null>
  onQuote: (text: string) => void
  positionWithin?: RefObject<HTMLElement | null>
}) {
  const { t } = useTranslation()
  const [selection, setSelection] = useState<{ text: string; x: number; y: number } | null>(null)

  useEffect(() => {
    const root = list.current
    if (!root) return
    const scroll = positionWithin ? root : root.closest('.chat-main') ?? root
    const composer = positionWithin ? null : scroll.querySelector('.composer-stack')
    function update() {
      const selected = window.getSelection()
      if (!selected || selected.isCollapsed || !selected.rangeCount) return setSelection(null)
      const range = selected.getRangeAt(0)
      const start = range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement
      const end = range.endContainer instanceof Element ? range.endContainer : range.endContainer.parentElement
      const reply = start?.closest('[data-response-text]')
      const text = selected.toString()
      if (!root?.contains(reply ?? null) || reply !== end?.closest('[data-response-text]')
        || start?.closest('[data-copy-exclude]') || end?.closest('[data-copy-exclude]')
        || !text.trim()) return setSelection(null)
      const bounds = scroll.getBoundingClientRect()
      const bottom = Math.min(bounds.bottom, composer?.getBoundingClientRect().top ?? bounds.bottom)
      const visibleRects = [...range.getClientRects()].filter(rect => rect.width > 0 && rect.right > bounds.left && rect.left < bounds.right
        && rect.bottom > bounds.top && rect.top < bottom)
      if (!visibleRects.length) return setSelection(null)
      const first = visibleRects[0]
      const selectionTop = Math.min(...visibleRects.map(rect => rect.top))
      const selectionBottom = Math.max(...visibleRects.map(rect => rect.bottom))
      const center = (Math.max(first.left, bounds.left) + Math.min(first.right, bounds.right)) / 2
      const above = selectionTop - bounds.top >= 52
      const y = above ? selectionTop - 50 : selectionBottom + 6
      const host = positionWithin?.current?.getBoundingClientRect()
      if (host) {
        const left = Math.max(0, bounds.left)
        const right = Math.min(innerWidth, bounds.right)
        const inset = Math.min(84, (right - left) / 2)
        setSelection({ text, x: Math.max(left + inset, Math.min(right - inset, center)) - host.left,
          y: Math.max(bounds.top, Math.min(bottom - 48, y)) - host.top })
      } else setSelection({ text, x: Math.max(84, Math.min(innerWidth - 84, center)), y })
    }
    document.addEventListener('selectionchange', update)
    document.addEventListener('scroll', update, true)
    window.addEventListener('resize', update)
    return () => {
      document.removeEventListener('selectionchange', update)
      document.removeEventListener('scroll', update, true)
      window.removeEventListener('resize', update)
    }
  }, [list, positionWithin])

  if (!selection) return null
  return <div className="quote-selection" style={{ position: positionWithin ? 'absolute' : undefined, left: selection.x, top: selection.y }} data-copy-exclude>
    <Button type="button" variant="ghost" size="sm"
      onPointerDown={event => event.preventDefault()}
      onKeyDown={event => {
        if (event.key !== 'Escape') return
        window.getSelection()?.removeAllRanges()
        list.current?.focus({ preventScroll: true })
      }}
      onClick={() => {
        window.getSelection()?.removeAllRanges()
        setSelection(null)
        onQuote(selection.text)
      }}>
      <QuoteIcon aria-hidden="true" />{t('chat.quoteSelection')}
    </Button>
  </div>
}
