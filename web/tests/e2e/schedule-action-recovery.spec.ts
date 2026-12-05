import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { ScheduleView } from '@agent-learning/server/protocol'
import { expect, test as chineseTest } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, saveKey, seedSession, startBackend, stop } from './test-utils'

const test = chineseTest.extend<{ schedule: ScheduleView }>({
  schedule: async ({ page }, use) => {
    const temporary = await mkdtemp(join(tmpdir(), 'si-schedule-action-e2e-'))
    const provider = await startModelServer()
    try {
      const backend = await startBackend(join(temporary, 'browser-auth.json'), 0, provider.baseURL)
      try {
        const observed = observe(page)
        await authorize(page, backend.result.authUrl)
        const workspaceId = await addWorkspace(page)
        await seedSession(page, observed, workspaceId)
        await saveKey(page, 'controlled-schedule-action-key')
        await page.getByRole('textbox', { name: '消息', exact: true }).fill('每天九点整理项目进展')
        await page.getByRole('button', { name: '发送', exact: true }).click()
        await expect.poll(() => provider.exchanges.length).toBe(1)
        provider.exchanges[0]!.delta({ tool_calls: [{
          index: 0, id: 'create-schedule', type: 'function', function: {
            name: 'cronjob_manage',
            arguments: JSON.stringify({ action: 'create', prompt: '整理项目进展', schedule: { kind: 'daily', time: '09:00' } }),
          },
        }] })
        provider.exchanges[0]!.finish('tool_calls')
        await expect.poll(() => provider.exchanges.length).toBe(2)
        provider.exchanges[1]!.delta({ content: '已创建定时任务。' })
        provider.exchanges[1]!.finish()
        await expect(page.getByRole('region', { name: '消息列表' })).toContainText('已创建定时任务。')
        const catalog = await page.request.get(new URL('/api/schedules', page.url()).href)
        const { schedules } = await catalog.json() as { schedules: ScheduleView[] }
        expect(schedules).toHaveLength(1)
        await page.getByRole('combobox', { name: '内容区', exact: true }).click()
        await page.getByRole('option', { name: '定时任务', exact: true }).click()
        await use(schedules[0]!)
      } finally {
        await stop(backend.child)
      }
    } finally {
      await provider.close()
      await rm(temporary, { force: true, recursive: true })
    }
  },
})

test('编辑响应丢失后，核对必须匹配所有变更字段', async ({ page, schedule }) => {
  const prompt = '整理项目进展并列出风险'
  let stale = true
  let writes = 0
  await page.getByRole('button', { name: /^管理定时任务/ }).click()
  await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
  await page.route('**/api/schedules', route => stale
    ? route.fulfill({ json: { schedules: [{ ...schedule, prompt }] } })
    : route.continue())
  await page.route(`**/api/schedules/${schedule.id}`, async route => {
    writes++
    expect((await route.fetch()).status()).toBe(200)
    await route.abort()
  })

  const edit = page.getByRole('dialog', { name: '编辑定时任务' })
  await edit.getByLabel('任务说明').fill(prompt)
  await edit.getByRole('button', { name: '高级设置' }).click()
  await edit.getByRole('switch', { name: '每次运行时都开启新会话' }).setChecked(true)
  const save = edit.getByRole('button', { name: '保存', exact: true })
  await save.click()

  const check = edit.getByRole('button', { name: '重新核对', exact: true })
  await expect(check).toBeEnabled()
  await expect(save).toBeDisabled()
  stale = false
  await check.click()
  await expect(edit).toHaveCount(0)
  expect(writes).toBe(1)

  await page.getByRole('button', { name: /^管理定时任务/ }).click()
  await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
  await expect(edit.getByLabel('任务说明')).toHaveValue(prompt)
  await edit.getByRole('button', { name: '高级设置' }).click()
  await expect(edit.getByRole('switch', { name: '每次运行时都开启新会话' })).toBeChecked()
})

test('删除响应丢失后，读取失败或旧列表都不能确认删除', async ({ page, schedule }) => {
  let lookup: 'unavailable' | 'stale' | 'current' = 'unavailable'
  let writes = 0
  const task = page.getByRole('button', { name: /^管理定时任务/ })
  await task.click()
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  await page.route('**/api/schedules', route => {
    if (lookup === 'unavailable') return route.abort()
    if (lookup === 'stale') return route.fulfill({ json: { schedules: [schedule] } })
    return route.continue()
  })
  await page.route(`**/api/schedules/${schedule.id}`, async route => {
    writes++
    expect((await route.fetch()).status()).toBe(204)
    await route.abort()
  })

  const remove = page.getByRole('dialog', { name: '删除定时任务' })
  const confirm = remove.getByRole('button', { name: '删除', exact: true })
  const check = remove.getByRole('button', { name: '重新核对', exact: true })
  await confirm.click()
  await expect(check).toBeEnabled()
  await expect(confirm).toBeDisabled()

  lookup = 'stale'
  const staleRead = page.waitForResponse(response => new URL(response.url()).pathname === '/api/schedules')
  await check.click()
  await staleRead
  await expect(check).toBeEnabled()
  await expect(confirm).toBeDisabled()

  lookup = 'current'
  await check.click()
  await expect(remove.getByRole('status')).toContainText('已删除定时任务')
  expect(writes).toBe(1)
  await remove.getByRole('button', { name: '关闭', exact: true }).last().click()
  await expect(task).toHaveCount(0)
})

test('编辑被服务端明确拒绝时仍可修正后保存', async ({ page, schedule }) => {
  await page.getByRole('button', { name: /^管理定时任务/ }).click()
  await page.getByRole('menuitem', { name: '编辑', exact: true }).click()
  await page.route(`**/api/schedules/${schedule.id}`, route => route.fulfill({
    status: 400, json: { error: '服务端拒绝这次修改' },
  }))

  const edit = page.getByRole('dialog', { name: '编辑定时任务' })
  await edit.getByLabel('任务说明').fill('修改任务说明')
  const save = edit.getByRole('button', { name: '保存', exact: true })
  await save.click()
  await expect(edit.getByRole('alert')).toContainText('服务端拒绝这次修改')
  await expect(save).toBeEnabled()
  await expect(edit.getByRole('button', { name: '重新核对', exact: true })).toHaveCount(0)
})
