import type { ConversationSnapshot } from '@agent-learning/server/protocol'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { MessageQueue } from './MessageQueue'
import { PlanReview } from './PlanReview'

afterEach(() => vi.restoreAllMocks())

const initial: ConversationSnapshot = {
  seq: 1, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [],
  permissionMode: 'normal',
  interaction: { queue: { items: [{ clientMessageId: 'original', text: '原始正文' }], paused: null }, steering: [], questions: [] },
}

it('计划评审丢失回执后先核对，只允许重做同一决策', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
    .mockResolvedValueOnce(Response.json({}, { status: 202 }))
  const onSync = vi.fn()
  const props = { sessionId: 's', planId: 'review', steps: ['核对计划'], disabled: false, onSync, onAction: vi.fn() }
  const view = render(<PlanReview {...props} snapshot={initial} />)
  const approve = screen.getByRole('button', { name: '确认执行' })
  fireEvent.click(approve)
  expect(await screen.findByText('评审结果未确认，正在核对会话')).toBeVisible()
  expect(onSync).toHaveBeenCalledTimes(1)
  expect(approve).toBeDisabled()
  fireEvent.click(approve)
  expect(request).toHaveBeenCalledTimes(1)
  view.rerender(<PlanReview {...props} snapshot={{ ...initial }} />)
  expect(screen.getByText('计划仍待确认，可以重试刚才的操作')).toBeVisible()
  expect(screen.getByRole('button', { name: '去聊天里说' })).toBeDisabled()
  fireEvent.click(approve)
  await waitFor(() => expect(onSync).toHaveBeenCalledTimes(2))
  expect(request).toHaveBeenCalledTimes(2)
  expect(request.mock.calls[1]?.[1]?.body).toBe(request.mock.calls[0]?.[1]?.body)
})

it('计划评审明确被拒绝时显示原因，保留计划和可用操作', async () => {
  vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(Response.json({ error: '请先选择模型' }, { status: 400 }))
  render(<PlanReview sessionId="s" planId="review" steps={['核对计划']} disabled={false} snapshot={initial}
    onSync={vi.fn()} onAction={vi.fn()} />)
  fireEvent.click(screen.getByRole('button', { name: '确认执行' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('评审未提交 · 请先选择模型')
  expect(screen.getByText('核对计划')).toBeVisible()
  expect(screen.getByRole('button', { name: '去聊天里说' })).toBeEnabled()
})

it('队列编辑丢失回执时保留编辑，收到相同文本的服务端状态后收起提示', async () => {
  const request = vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('offline'))
  const onSync = vi.fn()
  const props = { sessionId: 's', disabled: false, canSteer: false, onSync }
  const view = render(<MessageQueue {...props} value={initial.interaction!.queue} snapshot={initial} />)
  fireEvent.click(screen.getByRole('button', { name: '编辑待发消息' }))
  fireEvent.change(screen.getByRole('textbox'), { target: { value: '修改后的正文' } })
  fireEvent.click(screen.getByRole('button', { name: '保存' }))
  expect(await screen.findByText('待发消息的变更尚未确认，正在核对队列')).toBeVisible()
  expect(screen.getByRole('textbox')).toHaveValue('修改后的正文')
  expect(screen.getByRole('button', { name: '保存' })).toBeDisabled()
  expect(onSync).toHaveBeenCalledTimes(1)
  const queue = { items: [{ clientMessageId: 'original', text: '修改后的正文' }], paused: null }
  view.rerender(<MessageQueue {...props} value={queue} snapshot={{ ...initial, interaction: { ...initial.interaction!, queue } }} />)
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  expect(screen.queryByText(/变更尚未确认/)).not.toBeInTheDocument()
  expect(screen.getByText('修改后的正文')).toBeVisible()
  expect(request).toHaveBeenCalledTimes(1)
})
