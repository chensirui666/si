import { useCallback, useLayoutEffect, useRef, useState } from 'react'

const BOTTOM_TOLERANCE = 2

function bottomOf(scroll: HTMLElement) {
  return Math.max(0, scroll.scrollHeight - scroll.clientHeight)
}

export function useChatScroll(sessionId: string | null, hasSnapshot: boolean) {
  const scrollRef = useRef<HTMLElement>(null)
  const initialized = useRef(false)
  const firstSendSession = useRef<string | null>(null)
  const position = useRef<{ top: number; bottom: number; following: boolean } | null>(null)
  const [showToBottom, setShowToBottom] = useState(false)

  const updatePosition = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll?.clientHeight) return
    const top = scroll.scrollTop
    const bottom = bottomOf(scroll)
    if (initialized.current) {
      const previous = position.current
      const justSentFirstMessage = sessionId !== null && firstSendSession.current === sessionId
      let following = justSentFirstMessage || bottom - top <= BOTTOM_TOLERANCE
      if (previous) {
        // Read the offset before following. User scrolling can precede the scroll event.
        const moved = Math.abs(top - Math.min(previous.top, bottom)) > 0.5
        const reachedBottom = bottom - top <= BOTTOM_TOLERANCE
          || (top > previous.top && previous.bottom - top <= BOTTOM_TOLERANCE)
        following = bottom === 0 || (moved ? reachedBottom : previous.following)
      }
      if (following && bottom - top > 1) scroll.scrollTop = bottom
      position.current = { top: scroll.scrollTop, bottom, following }
      if (justSentFirstMessage) firstSendSession.current = null
    }
    setShowToBottom(bottom - scroll.scrollTop > BOTTOM_TOLERANCE)
  }, [sessionId])

  useLayoutEffect(() => {
    initialized.current = false
    position.current = null
    if (firstSendSession.current !== sessionId) firstSendSession.current = null
    setShowToBottom(false)
    const scroll = scrollRef.current
    if (!scroll) return
    scroll.scrollTop = 0
    if (sessionId === null || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(updatePosition)
    observer.observe(scroll)
    for (const child of scroll.children) observer.observe(child)
    return () => observer.disconnect()
  }, [sessionId, updatePosition])

  useLayoutEffect(() => {
    if (!hasSnapshot || initialized.current) return
    initialized.current = true
    updatePosition()
  }, [sessionId, hasSnapshot, updatePosition])

  const followFirstSend = useCallback((id: string) => { firstSendSession.current = id }, [])

  function scrollToBottom() {
    const scroll = scrollRef.current
    if (!scroll) return
    scroll.querySelector<HTMLElement>('.message-list')?.focus({ preventScroll: true })
    const bottom = bottomOf(scroll)
    scroll.scrollTop = bottom
    position.current = { top: scroll.scrollTop, bottom, following: true }
    setShowToBottom(false)
  }

  return { scrollRef, showToBottom, updatePosition, scrollToBottom, followFirstSend }
}
