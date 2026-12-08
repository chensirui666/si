import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, test } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, ready, saveKey, startBackend, stop } from './test-utils'

test('运行中恢复待办，结束后收起输入区并保留执行过程里的最后一次更新', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'si-todo-web-'))
  const secret = join(directory, 'browser-auth.json')
  const provider = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(secret, 0, provider.baseURL)
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    await addWorkspace(page)
    await saveKey(page, 'controlled-stage3-key')
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const abort = page.getByRole('button', { name: '中止', exact: true })
    const checklist = page.getByRole('region', { name: '待办', exact: true })
    const toggle = checklist.getByRole('button', { name: '待办 · 1/2' })
    await editor.fill('根据接口定义写发布说明')
    await send.click()
    await expect.poll(() => provider.exchanges.length).toBe(1)
    expect(provider.exchanges[0].body.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'todo_write' }) }),
    ]))
    const todos = [
      { content: '读取接口定义', status: 'completed' },
      { content: '逐条核对发布说明', status: 'pending' },
    ]
    const writeTodos = (exchange: number, id: string, items: typeof todos) => {
      provider.exchanges[exchange].delta({ tool_calls: [{
        index: 0, id, type: 'function', function: { name: 'todo_write', arguments: JSON.stringify({ todos: items }) },
      }] })
      provider.exchanges[exchange].finish('tool_calls')
    }
    writeTodos(0, 'todo-create', todos)
    await expect(checklist).toHaveCount(1)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.click()
    await expect(checklist.getByRole('listitem')).toHaveText(['读取接口定义', '逐条核对发布说明'])
    const before = observed.snapshots.length
    await page.reload()
    await ready(page, observed, before, false)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect.poll(() => provider.exchanges.length).toBe(2)
    writeTodos(1, 'todo-update', [
      { ...todos[0], content: '读取新版接口定义' },
      { ...todos[1], status: 'in_progress' },
    ])
    await expect.poll(() => provider.exchanges.length).toBe(3)
    provider.exchanges[2].delta({ content: '发布说明草稿已完成。' })
    provider.exchanges[2].finish()
    await expect.poll(() => provider.exchanges.length).toBe(4)
    expect(provider.exchanges[3].body.messages.at(-1)?.content).toContain('Current task checklist:')
    await expect(toggle).toBeVisible()
    await expect(abort).toBeEnabled()
    await expect(page.getByText('发布说明草稿已完成。', { exact: true })).toBeVisible()
    provider.exchanges[3].delta({ content: '缺少完整的接口定义，逐条核对仍未完成。' })
    provider.exchanges[3].finish()
    await expect(send).toBeVisible()
    await expect(checklist).toHaveCount(0)

    const process = page.locator('.process-group').filter({
      has: page.locator('details.tool-block > summary').filter({ hasText: 'todo_write' }),
    })
    async function expectLastSavedChecklist() {
      await expect(process).toHaveCount(1)
      await process.locator(':scope > summary').click()
      const writes = process.locator('details.tool-block').filter({ has: page.locator('summary').filter({ hasText: 'todo_write' }) })
      await expect(writes).toHaveCount(2)
      const lastWrite = writes.last()
      await lastWrite.locator(':scope > summary').click()
      await expect(lastWrite.locator('.tool-details')).toContainText('读取新版接口定义')
      await expect(lastWrite.locator('.tool-details')).toContainText('"status": "in_progress"')
    }
    await expectLastSavedChecklist()
    await expect(page.getByText('缺少完整的接口定义，逐条核对仍未完成。', { exact: true })).toBeVisible()
    await expect(page.getByText('Current task checklist:', { exact: false })).toHaveCount(0)

    const port = Number(new URL(backend.result.url).port)
    await stop(backend.child)
    backend = await startBackend(secret, port, provider.baseURL)
    const beforeRestart = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeRestart, false)
    await expect(checklist).toHaveCount(0)
    await expectLastSavedChecklist()

    const receipt = observed.snapshots.at(-1)?.snapshot.messages.filter(entry => entry.todoList).at(-1)
    expect(receipt).toBeDefined()
    await stop(backend.child)
    const database = new DatabaseSync(join(directory, 'sessions.sqlite'))
    try {
      database.prepare("UPDATE messages SET data = json_set(data, '$.todoList[0].status', 'unrecognized') WHERE id = ?")
        .run(receipt!.id)
    } finally { database.close() }
    backend = await startBackend(secret, port, provider.baseURL)
    const beforeRecovery = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeRecovery, false)
    await expect(checklist).toHaveCount(0)
    expect(observed.snapshots.at(-1)?.snapshot.messages.find(entry => entry.id === receipt!.id)).not.toHaveProperty('todoList')
    await expect(page.getByText('缺少完整的接口定义，逐条核对仍未完成。', { exact: true })).toBeVisible()

    await editor.fill('请打招呼')
    await send.click()
    await expect.poll(() => provider.exchanges.length).toBe(5)
    await expect(checklist).toHaveCount(0)
    provider.exchanges[4].delta({ content: '你好！' })
    provider.exchanges[4].finish()
    await expect(send).toBeVisible()
    expect(provider.exchanges).toHaveLength(5)
  } finally {
    await Promise.allSettled([stop(backend?.child), provider.close()])
    await rm(directory, { recursive: true, force: true })
  }
})
