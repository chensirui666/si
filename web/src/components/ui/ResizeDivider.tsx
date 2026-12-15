import { useEffectEvent, useLayoutEffect, useState, useSyncExternalStore } from 'react'

function subscribe(resize: () => void) {
  window.addEventListener('resize', resize)
  return () => window.removeEventListener('resize', resize)
}

export function useViewportWidth() {
  return useSyncExternalStore(subscribe, () => window.innerWidth)
}

function readWidth(key: string) {
  try {
    const value = Number(localStorage.getItem(key))
    if (Number.isFinite(value) && value > 0) return value
  } catch { /* Storage is optional. */ }
}

export function useResizableWidth(key: string, initial: number, min: number, max: number) {
  const [preferred, setPreferred] = useState(() => readWidth(key))
  const [pending, setPending] = useState<number>()
  const clamp = (width: number) => Math.min(max, Math.max(min, Math.round(width)))
  const width = clamp(pending ?? preferred ?? initial)
  function save(value?: number, origin = width) {
    setPending(undefined)
    const next = value === undefined ? undefined : clamp(value)
    if (next === origin) return
    setPreferred(next)
    try {
      if (next === undefined) localStorage.removeItem(key)
      else localStorage.setItem(key, String(next))
    } catch { /* Keep the in-memory preference. */ }
  }
  return { width, min, max, save, setPending }
}

export function ResizeDivider({ label, side, size }: {
  label: string
  side: 'left' | 'right'
  size: ReturnType<typeof useResizableWidth>
}) {
  const { width, min, max, save, setPending } = size
  const [drag, setDrag] = useState<{ id: number; x: number; width: number; handle: HTMLDivElement }>()
  const direction = side === 'left' ? 1 : -1
  const commit = useEffectEvent(save)
  useLayoutEffect(() => {
    if (!drag) return
    const { id, x, width: origin, handle } = drag
    const next = (event: PointerEvent) => origin + direction * (event.clientX - x)
    const move = (event: PointerEvent) => {
      if (event.pointerId === id) setPending(next(event))
    }
    const finish = (event: PointerEvent) => {
      if (event.pointerId !== id) return
      if (event.type === 'pointerup' && event.clientX !== x) commit(next(event), origin)
      setDrag(undefined)
    }
    // A quick release can land on a sibling before capture takes effect.
    window.addEventListener('pointermove', move, true)
    window.addEventListener('pointerup', finish, true)
    window.addEventListener('pointercancel', finish, true)
    handle.addEventListener('lostpointercapture', finish)
    return () => {
      window.removeEventListener('pointermove', move, true)
      window.removeEventListener('pointerup', finish, true)
      window.removeEventListener('pointercancel', finish, true)
      handle.removeEventListener('lostpointercapture', finish)
      if (handle.hasPointerCapture(id)) handle.releasePointerCapture(id)
      setPending(undefined)
    }
  }, [drag, direction, setPending])
  return <div className="resize-divider" role="separator" aria-label={label} aria-orientation="vertical"
    aria-valuemin={min} aria-valuemax={max} aria-valuenow={width} tabIndex={0} data-dragging={drag ? true : undefined}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || drag) return
      event.preventDefault()
      event.currentTarget.setPointerCapture(event.pointerId)
      setDrag({ id: event.pointerId, x: event.clientX, width, handle: event.currentTarget })
    }}
    onDoubleClick={() => save()}
    onKeyDown={event => {
      if (!['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return
      event.preventDefault()
      if (event.key === 'Home') save()
      else save(width + direction * (event.key === 'ArrowRight' ? 24 : -24))
    }} />
}
