import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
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
    await mkdir(join(directory, 'docs'))
    const notePath = 'docs/notes.txt'
    const contextLines = Array.from({ length: 12 }, (_, index) => `context ${index + 1}`)
    const original = ['header', 'old line', ...contextLines, 'old tail', 'footer', ''].join('\n')
    const finalNote = ['header', 'new line', ...contextLines, 'new tail', 'updated footer', ''].join('\n')
    await writeFile(join(directory, notePath), original)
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
      { index: 0, id: 'read-note', type: 'function', function: { name: 'read', arguments: JSON.stringify({ path: notePath, limit: 1 }) } },
      { index: 1, id: 'edit-note', type: 'function', function: { name: 'edit', arguments: JSON.stringify({
        path: notePath, edits: [{ oldText: 'old line', newText: 'new line' }, { oldText: 'old tail', newText: 'new tail' }],
      }) } },
      { index: 2, id: 'overwrite-note', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: notePath, content: finalNote }) } },
      { index: 3, id: 'write-report', type: 'function', function: { name: 'write', arguments: JSON.stringify({ path: 'report.txt', content: 'created line\n' }) } },
    ] })
    first.finish('tool_calls')
    const second = await request(2)
    expect(await readFile(join(directory, notePath), 'utf8')).toBe(finalNote)
    expect(await readFile(join(directory, 'report.txt'), 'utf8')).toBe('created line\n')
    await expect.poll(() => observed.updates.flatMap(({ update }) =>
      update.change.type === 'task' && update.change.message?.fileChange ? [update.change.message.fileChange.operation] : []))
      .toEqual(['edit', 'overwrite', 'create'])
    await expect(summary).toHaveCount(0)
    second.delta({ role: 'assistant', content: '两个文件已处理。' })
    second.finish()
    await expect(summary).toBeVisible()
    await expect(summary.locator('.file-changes-heading .file-change-stats')).toHaveText('+4 -3')
    const edited = summary.locator('.file-change-entry').filter({ hasText: 'notes.txt' })
    await expect(edited.locator('summary .file-change-name')).toHaveText('notes.txt')
    await expect(edited.locator('summary .file-change-directory')).toHaveText('docs')
    await expect(edited.locator('summary .file-change-icon')).toHaveAttribute('class', /lucide-file-pen-line/)
    const preview = page.getByRole('complementary', { name: '文件预览' })
    await edited.getByRole('button', { name: 'notes.txt', exact: true }).press('Enter')
    await expect(preview.getByRole('heading', { name: 'notes.txt', exact: true })).toBeVisible()
    await expect(edited.locator('summary')).toHaveAttribute('aria-expanded', 'false')
    await preview.getByRole('button', { name: '关闭', exact: true }).click()
    await edited.locator('summary').press('Enter')
    await expect(edited.locator('summary')).toHaveAttribute('aria-expanded', 'true')
    await expect(edited.locator('.file-diff-header .file-change-path')).toHaveCount(0)
    await expect(edited.getByText('new line', { exact: true })).toBeVisible()
    const editSections = edited.locator('.file-diff-section-title')
    await expect(editSections).toHaveText(['第 1 次修改 · 编辑', '第 2 次修改 · 写入'])
    await expect(editSections.last().locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
    await expect(edited.locator('.file-diff-omission')).toHaveText('已省略 6 行未改动代码')
    await expect(edited.locator('.file-diff-row[data-kind="+"]')).toHaveText(['2+new line', '15+new tail', '16+updated footer'])

    const process = list.locator('.process-group').filter({ hasText: 'notes.txt' })
    await process.locator(':scope > summary').click()
    const noteTools = process.locator('.file-change-tool').filter({ has: page.locator('summary .file-change-name', { hasText: 'notes.txt' }) })
    const tool = noteTools.filter({ has: page.getByText('编辑', { exact: true }) })
    await expect(tool.locator('summary .file-change-stats')).toHaveText('+2 -2')
    await tool.getByRole('button', { name: 'notes.txt', exact: true }).click()
    await expect(preview).toBeVisible()
    await expect(tool.locator('summary')).toHaveAttribute('aria-expanded', 'false')
    await preview.getByRole('button', { name: '关闭', exact: true }).click()
    await tool.locator('summary').click()
    await expect(tool.getByText('old line', { exact: true })).toBeVisible()
    await expect(tool.locator('.file-diff-omission')).toHaveText('已省略 6 行未改动代码')
    await expect(tool.locator('.file-diff-section-title')).toHaveCount(0)
    const overwriteTool = noteTools.filter({ has: page.getByText('写入', { exact: true }) })
    await expect(overwriteTool.locator('summary .file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
    await overwriteTool.locator('summary').click()
    await expect(overwriteTool.locator('.file-diff-header .file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
    const createdTool = process.locator('.file-change-tool').filter({ has: page.locator('summary .file-change-name', { hasText: 'report.txt' }) })
    await expect(createdTool.locator('summary .file-change-stats')).toHaveText('+1')
    await expect(createdTool.locator('summary .file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
    await createdTool.locator('summary').click()
    await expect(createdTool.getByText('新建', { exact: true })).toBeVisible()
    await expect(process.locator('.tool-block:not(.file-change-tool)').filter({ hasText: '读取' }).getByRole('button', { name: 'notes.txt', exact: true })).toHaveCount(0)

    const snapshots = observed.snapshots.length
    await page.reload()
    await ready(page, observed, snapshots, false)
    await expect(summary).toBeVisible()
    const createdRow = summary.locator('summary').filter({ hasText: 'report.txt' })
    await expect(createdRow.locator('.file-change-stats')).toHaveText('+1')
    await expect(createdRow.locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
    await createdRow.click()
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
