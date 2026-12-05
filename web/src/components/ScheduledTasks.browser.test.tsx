import { test, expect } from '@playwright/experimental-ct-react'
import type { ScheduleView } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'

test('切走再返回仍能核对定时任务暂停结果，只提交一次', async ({ page, mount }) => {
  const schedule: ScheduleView = {
    id: 'schedule-1', sessionId: 'session-a', workspaceId: 'workspace-1', prompt: '发送每日提醒',
    status: 'enabled', sessionMode: 'reuse', schedule: { kind: 'daily', time: '09:00' },
    timezone: 'Asia/Shanghai', nextRunAt: null,
  }
  let unavailable = false
  let writes = 0
  await page.route('**/api/schedules', route => unavailable
    ? route.abort('connectionreset') : route.fulfill({ json: { schedules: [schedule] } }))
  await page.route('**/api/schedules/schedule-1', route => {
    expect(route.request().postDataJSON()).toEqual({ action: 'pause' })
    writes++
    schedule.status = 'paused'
    unavailable = true
    return route.abort('connectionreset')
  })
  await mount(<ChatPageHarness />)
  async function openSection(name: string) {
    await page.getByRole('combobox', { name: '内容区', exact: true }).click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  await openSection('定时任务')
  const task = page.locator('.schedule-row[data-task-session-id="session-a"]')
  await task.getByRole('button', { name: '管理定时任务：会话 1', exact: true }).click()
  await page.getByRole('menuitem', { name: '暂停', exact: true }).click()
  const check = task.getByRole('button', { name: '重新核对', exact: true })
  await expect(check).toBeVisible()
  await openSection('首页')
  await openSection('定时任务')
  await expect(check).toBeEnabled()
  unavailable = false
  await check.click()
  await expect(page.getByRole('region', { name: '已暂停', exact: true }).locator(task)).toBeVisible()
  await expect(check).toHaveCount(0)
  expect(writes).toBe(1)
})
