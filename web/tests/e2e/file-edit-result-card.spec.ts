import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from './chinese-fixture'
import { addWorkspace, authorize, observe, ready, saveKey, seedSession, startBackend, stop } from './test-utils'
import { startModelServer } from './model-server'

test('文件改动在本轮汇总和执行过程中可展开，刷新恢复，新任务开始后退场', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'file-edit-card-e2e-'))
  const secretPath = join(directory, 'browser-auth.json')
  const provider = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    await writeFile(join(directory, 'notes.txt'), 'header\nold line\nfooter\n')
    backend = await startBackend(secretPath, 0, provider.baseURL)
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-stage3-key')

    const send = async (text: string) => {
      await page.getByRole('textbox', { name: '消息', exact: true }).fill(text)
      await page.getByRole('button', { name: '发送', exact: true }).click()
    }
    const request = async (count: number) => {
      await expect.poll(() => provider.exchanges.length).toBe(count)
      return provider.exchanges[count - 1]!
    }
    const list = page.getByRole('region', { name: '消息列表' })
    const summary = page.getByRole('region', { name: '已编辑 2 个文件' })
    await send('编辑 notes.txt 并新建 report.txt')
    const first = await request(1)
    first.delta({ role: 'assistant', tool_calls: [
      { index: 0, id: 'read-note', type: 'function', function: { name: 'read', arguments: '{"path":"notes.txt","limit":1}' } },
      { index: 1, id: 'edit-note', type: 'function', function: { name: 'edit', arguments: '{"path":"notes.txt","edits":[{"oldText":"old line","newText":"new line"}]}' } },
      { index: 2, id: 'write-report', type: 'function', function: { name: 'write', arguments: '{"path":"report.txt","content":"created line\\n"}' } },
    ] })
    first.finish('tool_calls')
    const second = await request(2)
    expect(await readFile(join(directory, 'notes.txt'), 'utf8')).toBe('header\nnew line\nfooter\n')
    expect(await readFile(join(directory, 'report.txt'), 'utf8')).toBe('created line\n')
    await expect.poll(() => observed.updates.flatMap(({ update }) =>
      update.change.type === 'task' && update.change.message?.fileChange ? [update.change.message.fileChange.operation] : []))
      .toEqual(['edit', 'create'])
    await expect(summary).toHaveCount(0)
    second.delta({ role: 'assistant', content: '两个文件已处理。' })
    second.finish()
    await expect(summary).toBeVisible()
    const edited = summary.locator('.file-change-entry').filter({ hasText: 'notes.txt' })
    await edited.locator('summary').click()
    await expect(edited.getByText('new line', { exact: true })).toBeVisible()
    await expect(edited.locator('.file-diff-row[data-kind="+"]')).toHaveText('2+new line')

    const process = list.locator('.process-group').filter({ hasText: 'notes.txt' })
    await process.locator(':scope > summary').click()
    const tool = process.locator('.tool-block').filter({ hasText: '编辑 · notes.txt' })
    await expect(tool.locator('.file-change-stats')).toHaveText('+1 -1')
    await tool.locator('summary').click()
    await expect(tool.getByText('old line', { exact: true })).toBeVisible()

    const snapshots = observed.snapshots.length
    await page.reload()
    await ready(page, observed, snapshots, false)
    await expect(summary).toBeVisible()
    await summary.locator('summary').filter({ hasText: 'report.txt' }).click()
    await expect(summary.getByText('created line', { exact: true })).toBeVisible()

    const port = Number(new URL(backend.result.url).port)
    await stop(backend.child)
    backend = await startBackend(secretPath, port, provider.baseURL)
    const beforeRestart = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeRestart, false)
    await expect(summary).toBeVisible()

    await send('只回复，不要修改文件')
    const next = await request(3)
    await expect(summary).toHaveCount(0)
    next.delta({ role: 'assistant', content: '这轮没有修改文件。' })
    next.finish()
    await expect(list.getByText('这轮没有修改文件。')).toBeVisible()
    await expect(summary).toHaveCount(0)
  } finally {
    if (backend) await stop(backend.child)
    await provider.close()
    await rm(directory, { recursive: true, force: true })
  }
})
