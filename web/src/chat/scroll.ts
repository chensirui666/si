import { useCallback, useLayoutEffect, useRef, useState } from 'react'

const BOTTOM_TOLERANCE = 2

function bottomOf(scroll: HTMLElement) {
  return Math.max(0, scroll.scrollHeight - scroll.clientHeight)
}

export function useChatScroll(sessionId: string | null, hasSnapshot: boolean, startAtBottom: boolean) {
  const scrollRef = useRef<HTMLElement>(null)
  const position = useRef<{ top: number; bottom: number; following: boolean; viewportTop: number } | null>(null)
  const [showToBottom, setShowToBottom] = useState(false)

  const updatePosition = useCallback(() => {
    const scroll = scrollRef.current
    if (!scroll?.clientHeight) return
    const viewportTop = scroll.getBoundingClientRect().top
    const bottom = bottomOf(scroll)
    const previous = position.current
    if (previous) {
      // When a notice changes the top of the scroll area, keep the reader's message in place.
      const offset = !previous.following && previous.top > 0 ? viewportTop - previous.viewportTop : 0
      if (offset) scroll.scrollTop += offset
      const top = scroll.scrollTop
      // A reader may move before the scroll event arrives. Ignore clamping caused by layout shrinkage.
      const moved = Math.abs(top - Math.max(0, Math.min(previous.top + offset, bottom))) > 0.5
      const reachedBottom = bottom - top <= BOTTOM_TOLERANCE
        || (top > previous.top && previous.bottom - top <= BOTTOM_TOLERANCE)
      const following = bottom === 0 || (moved ? reachedBottom : previous.following)
      if (following && bottom - top > 1) scroll.scrollTop = bottom
      position.current = { top: scroll.scrollTop, bottom, following, viewportTop }
    }
    setShowToBottom(bottom - scroll.scrollTop > BOTTOM_TOLERANCE)
  }, [])

  useLayoutEffect(() => {
    position.current = null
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
    const scroll = scrollRef.current
    // A session can mount empty before its history arrives. Use the first snapshot for initial placement.
    if (!scroll || !hasSnapshot || position.current) return
    const top = scroll.scrollTop
    const bottom = bottomOf(scroll)
    position.current = { top, bottom, following: startAtBottom || bottom - top <= BOTTOM_TOLERANCE, viewportTop: scroll.getBoundingClientRect().top }
    updatePosition()
  }, [sessionId, hasSnapshot, startAtBottom, updatePosition])

  function scrollToBottom() {
    const scroll = scrollRef.current
    if (!scroll) return
    scroll.querySelector<HTMLElement>('.message-list')?.focus({ preventScroll: true })
    const bottom = bottomOf(scroll)
    scroll.scrollTop = bottom
    position.current = { top: scroll.scrollTop, bottom, following: true, viewportTop: scroll.getBoundingClientRect().top }
    setShowToBottom(false)
  }

  return { scrollRef, showToBottom, updatePosition, scrollToBottom }
}
