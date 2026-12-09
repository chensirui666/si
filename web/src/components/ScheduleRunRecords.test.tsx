import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { ScheduleRunRecords } from './ScheduleRunRecords'
import { i18n } from '../i18n/copy'

afterEach(() => vi.restoreAllMocks())

const schedule = { id: 'schedule-1', timezone: 'Asia/Shanghai', sessionId: 'original' }
const stored = { scheduleId: schedule.id, scheduledAt: 1, claimedAt: 2 }

it('shows the model failure code in English instead of the server detail', async () => {
  try {
    await act(() => i18n.changeLanguage('en'))
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ runs: [
      { ...stored, id: 'failed', status: 'failed', errorCode: 'schedule_model_invalid', reason: '定时任务的模型不可用' },
    ] }))
    render(<ScheduleRunRecords schedule={schedule} revision={0} onOpenSession={vi.fn()} />)
    fireEvent.click(screen.getByText('Run history'))
    expect(await screen.findByText(/scheduled task has no usable model/)).toBeVisible()
    expect(screen.queryByText('定时任务的模型不可用')).not.toBeInTheDocument()
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})
const runs = [
  { ...stored, id: 'skipped', status: 'skipped', reason: '上一轮尚未结束' },
  { ...stored, id: 'unknown', status: 'unknown', reason: '服务重启时未能确认' },
  { ...stored, id: 'failed', status: 'failed', reason: '没有可用模型，请先配置模型' },
  { ...stored, id: 'completed', status: 'accepted', sessionId: 'delivery', runId: 'run-1', runStatus: 'completed' },
]

it('展开才读取定时运行记录，区分结果并保留记录直到重新读取成功', async () => {
  const fetch = vi.spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(Response.json({ runs }))
    .mockResolvedValueOnce(Response.json({ error: '读取失败' }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ runs: runs.slice(3) }))
  const onOpenSession = vi.fn()
  const { rerender } = render(<ScheduleRunRecords schedule={schedule} revision={0} onOpenSession={onOpenSession} />)
  expect(fetch).not.toHaveBeenCalled()
  fireEvent.click(screen.getByText('运行记录'))
  const failed = await screen.findByText('定时运行失败')
  expect(failed.closest('.task-failure')).toHaveTextContent('没有可用模型，请先配置模型')
  expect(screen.getByText('上一轮尚未结束')).toBeVisible()
  expect(screen.getByText('服务重启时未能确认')).toBeVisible()
  expect(screen.getByText('已完成')).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '打开运行会话' }))
  expect(onOpenSession).toHaveBeenCalledWith('delivery')

  rerender(<ScheduleRunRecords schedule={schedule} revision={1} onOpenSession={onOpenSession} />)
  expect(await screen.findByRole('alert')).toHaveTextContent('读取失败')
  expect(failed).toBeVisible()
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
  expect(await screen.findByText('已完成')).toBeVisible()
  await vi.waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument())
  expect(screen.queryByText('定时运行失败')).not.toBeInTheDocument()
})
