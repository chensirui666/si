import { fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ResizeDivider, useResizableWidth } from './ResizeDivider'

const key = 'test:width'
afterEach(() => localStorage.removeItem(key))

function Panel({ max = 400, side = 'left', visible = true }: { max?: number; side?: 'left' | 'right'; visible?: boolean }) {
  const size = useResizableWidth(key, 260, 200, max)
  return visible && <ResizeDivider size={size} side={side} label="Width" />
}

function handle() {
  const divider = screen.getByRole('separator', { name: 'Width' })
  divider.setPointerCapture = vi.fn()
  divider.hasPointerCapture = () => true
  divider.releasePointerCapture = vi.fn()
  return divider
}

const pointer = { pointerId: 3, isPrimary: true, button: 0, clientX: 200 }

it.each(['left', 'right'] as const)('resizes the %s side from the rendered width and persists only on release', side => {
  const { rerender } = render(<Panel side={side} />)
  const divider = handle()
  const sign = side === 'left' ? 1 : -1
  expect(divider).toHaveAttribute('aria-valuemin', '200')
  expect(divider).toHaveAttribute('aria-valuemax', '400')
  fireEvent.pointerDown(divider, pointer)
  expect(divider.setPointerCapture).toHaveBeenCalledWith(3)
  fireEvent.pointerMove(divider, { ...pointer, clientX: 200 + sign * 200 })
  expect(divider).toHaveAttribute('aria-valuenow', '400')
  expect(localStorage.getItem(key)).toBeNull()
  fireEvent.pointerUp(divider, { ...pointer, clientX: 200 + sign * 100 })
  expect(divider.releasePointerCapture).toHaveBeenCalledWith(3)
  expect(localStorage.getItem(key)).toBe('360')
  rerender(<Panel side={side} max={290} />)
  expect(divider).toHaveAttribute('aria-valuenow', '290')
  fireEvent.pointerDown(divider, pointer)
  fireEvent.pointerUp(divider, { ...pointer, clientX: 200 + sign * 50 })
  fireEvent.keyDown(divider, { key: side === 'left' ? 'ArrowRight' : 'ArrowLeft' })
  expect(localStorage.getItem(key)).toBe('360')
  rerender(<Panel side={side} />)
  expect(divider).toHaveAttribute('aria-valuenow', '360')
  fireEvent.keyDown(divider, { key: 'ArrowLeft' })
  expect(divider).toHaveAttribute('aria-valuenow', String(360 - sign * 24))
  fireEvent.keyDown(divider, { key: 'Home' })
  expect(divider).toHaveAttribute('aria-valuenow', '260')
  fireEvent.keyDown(divider, { key: 'ArrowRight' })
  expect(divider).toHaveAttribute('aria-valuenow', String(260 + sign * 24))
  fireEvent.doubleClick(divider)
  expect(localStorage.getItem(key)).toBeNull()
  expect(divider).toHaveAttribute('aria-valuenow', '260')
})

it('clears a canceled or unmounted drag without keeping its temporary width', () => {
  const { rerender } = render(<Panel />)
  const divider = handle()
  for (const cancel of [true, false]) {
    fireEvent.pointerDown(divider, pointer)
    fireEvent.pointerMove(divider, { ...pointer, clientX: 0 })
    expect(divider).toHaveAttribute('aria-valuenow', '200')
    if (cancel) {
      fireEvent.pointerCancel(divider, pointer)
      expect(divider).not.toHaveAttribute('data-dragging')
      expect(divider).toHaveAttribute('aria-valuenow', '260')
    } else {
      rerender(<Panel visible={false} />)
      expect(screen.queryByRole('separator')).toBeNull()
      rerender(<Panel />)
      expect(handle()).toHaveAttribute('aria-valuenow', '260')
    }
  }
  expect(localStorage.getItem(key)).toBeNull()
})

it('commits a quick release outside the divider and stops listening after release', () => {
  render(<Panel />)
  const divider = handle()
  fireEvent.pointerDown(divider, pointer)
  fireEvent.pointerMove(document.body, { ...pointer, clientX: 230 })
  expect(divider).toHaveAttribute('aria-valuenow', '290')
  fireEvent.pointerUp(document.body, { ...pointer, clientX: 250 })
  fireEvent.pointerMove(document.body, { ...pointer, clientX: 350 })
  expect(divider).not.toHaveAttribute('data-dragging')
  expect(divider).toHaveAttribute('aria-valuenow', '310')
  expect(localStorage.getItem(key)).toBe('310')
})
