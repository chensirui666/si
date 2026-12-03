import { act, fireEvent, render, screen } from '@testing-library/react'
import type { GoalView } from '@agent-learning/server/protocol'
import { afterEach, expect, it, vi } from 'vitest'
import { GoalBar } from './GoalBar'

const goal = {
  id: 'goal-a', revision: 2, objective: '核对搜索结果', status: 'active', phase: 'waiting', turnsUsed: 1,
} as const

afterEach(() => vi.unstubAllGlobals())

it('验收保存失败时可以重试，并等待会话状态更新', async () => {
  let respond!: (response: Response) => void
  const response = new Promise<Response>(resolve => { respond = resolve })
  const request = vi.fn(() => response)
  vi.stubGlobal('fetch', request)
  const onSync = vi.fn()
  const renderGoal = (value: GoalView) => <GoalBar goal={value} sessionId="session-a" disabled={false} onSync={onSync} />
  const { rerender } = render(renderGoal({ ...goal, judgeSaveFailure: 'write-failed' }))

  expect(screen.getByRole('alert')).toHaveTextContent(/验收.*保存|保存.*验收/)
  const retry = screen.getByRole('button', { name: '重试验收' })
  fireEvent.click(retry)
  expect(retry).toBeDisabled()
  expect(request).toHaveBeenCalledExactlyOnceWith('/api/sessions/session-a/goal/control', expect.objectContaining({
    method: 'POST', body: JSON.stringify({ action: 'retry-judgement', goalId: 'goal-a', expectedRevision: 2 }),
  }))

  const judging = { ...goal, phase: 'judging' } as const
  await act(async () => respond(Response.json({ goal: judging })))
  expect(onSync).toHaveBeenCalledOnce()
  rerender(renderGoal(judging))
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(screen.queryByRole('button', { name: '重试验收' })).not.toBeInTheDocument()
})

it('无法确认验收结果是否已保存时提示重启服务', () => {
  render(<GoalBar goal={{ ...goal, judgeSaveFailure: 'unconfirmed' }} sessionId="session-a" disabled={false} onSync={() => {}} />)

  expect(screen.getByRole('alert')).toHaveTextContent('重启')
  expect(screen.queryByRole('button', { name: '重试验收' })).not.toBeInTheDocument()
})
