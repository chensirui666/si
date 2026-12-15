import { mkdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { test, expect } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, ready, saveKey, seedSession, startBackend, stop } from './test-utils'

function pdfFixture() {
  let pdf = '%PDF-1.4\n'
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 100] >>',
  ]
  const offsets = objects.map((object, index) => {
    const offset = pdf.length
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`
    return String(offset).padStart(10, '0') + ' 00000 n \n'
  })
  return pdf + `xref\n0 4\n0000000000 65535 f \n${offsets.join('')}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${pdf.length}\n%%EOF\n`
}

test('从聊天交付 Markdown 和 PDF，卡片、链接与文件名在刷新后仍可查看', async ({ page, request }, testInfo) => {
  const directory = testInfo.outputPath('workspace')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  const desktopLog = join(directory, 'desktop-calls.jsonl')
  const reportPath = 'notes/report.md'
  const model = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(join(directory, 'browser-auth.json'), 0, model.baseURL, false, desktopLog)
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    const sessionId = await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-deliverables-key')
    const raster = await page.evaluate(() => {
      const canvas = document.createElement('canvas')
      canvas.width = 960
      canvas.height = 480
      const context = canvas.getContext('2d')!
      context.fillStyle = '#7865a0'
      context.fillRect(0, 0, canvas.width, canvas.height)
      return canvas.toDataURL('image/png').split(',')[1]!
    })
    await writeFile(join(directory, 'chart.png'), Buffer.from(raster, 'base64'))
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('生成 Markdown 和 PDF 报告并交付')
    await page.getByRole('button', { name: '发送', exact: true }).click()

    await expect.poll(() => model.exchanges.length).toBe(1)
    const initial = model.exchanges[0]!
    expect(initial.body.tools).toEqual(expect.arrayContaining([
      expect.objectContaining({ function: expect.objectContaining({ name: 'present' }) }),
    ]))
    initial.delta({ role: 'assistant', tool_calls: [
      { index: 0, id: 'write-report', type: 'function', function: { name: 'write',
        arguments: JSON.stringify({ path: reportPath, content: '# 项目进展\n\n交付内容已生成。\n' }) } },
      { index: 1, id: 'build-pdf', type: 'function', function: { name: 'bash',
        arguments: JSON.stringify({ command: `cat > report.pdf <<'PDF'\n${pdfFixture()}PDF` }) } },
    ] })
    initial.finish('tool_calls')

    await expect.poll(() => model.exchanges.length).toBe(2)
    const presentation = model.exchanges[1]!
    presentation.delta({ role: 'assistant', tool_calls: [
      { index: 0, id: 'present-reports', type: 'function', function: { name: 'present',
        arguments: JSON.stringify({ files: [
          { path: reportPath, description: '项目进展报告' }, { path: 'report.pdf' }, { path: 'chart.png' },
        ] }) } },
    ] })
    presentation.finish('tool_calls')

    await expect.poll(() => model.exchanges.length).toBe(3)
    const reply = model.exchanges[2]!
    expect(reply.body.messages.find(message => message.tool_call_id === 'present-reports')?.content).toMatch(/presented/i)
    reply.delta({ role: 'assistant', content: `可以[查看报告](${reportPath})，也可以点 \`report.md\`。` })
    reply.finish()

    const cards = page.locator('.presented-files')
    const panel = page.locator('.file-preview-panel')
    const openFromCard = cards.getByRole('button', { name: /report\.md/ })
    const openFromLink = page.getByRole('link', { name: '查看报告', exact: true })
    const openFromCode = page.locator('.file-code-link').filter({ hasText: 'report.md' })
    const pdf = cards.getByRole('button', { name: /report\.pdf/ })
    await expect(cards).toBeVisible()
    const files = backend.result.url + '/api/sessions/' + sessionId + '/files/'
    expect((await request.get(files + 'metadata?path=' + encodeURIComponent(reportPath))).status()).toBe(401)
    expect((await page.request.post(files + 'open', { data: { path: 'report.pdf' } })).status()).toBe(403)
    const download = await page.request.get(files + 'download?path=' + encodeURIComponent(reportPath))
    expect(download.status()).toBe(200)
    expect(download.headers()['content-disposition']).toContain('attachment; filename="report.md"')
    expect(await download.text()).toContain('# 项目进展')
    await openFromCode.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('Shift+Tab')
    await expect(openFromCode).toBeFocused()
    await expect.poll(() => openFromCode.evaluate(button => getComputedStyle(button, '::after').opacity)).toBe('1')
    await expect(cards.getByRole('group', { name: 'report.pdf' }).locator('[data-file-type="pdf"]')).toHaveText('PDF')
    await expect(cards.getByRole('group', { name: 'report.pdf' }).locator('.presented-file-copy')).toContainText('PDF')

    await openFromCard.click()
    await expect(panel.locator('.file-preview-directory')).toHaveText('workspace › notes ›')
    await expect(panel.locator('.file-preview-header')).toHaveCSS('flex-wrap', 'nowrap')
    const divider = panel.getByRole('separator', { name: '调整文件预览宽度' })
    const panelWidth = () => panel.evaluate(node => (node as HTMLElement).offsetWidth)
    const initialWidth = await panelWidth()
    const drag = (await divider.boundingBox())!
    await page.mouse.move(drag.x + drag.width / 2, drag.y + 40)
    await page.mouse.down()
    await page.mouse.move(drag.x + drag.width / 2 - 85, drag.y + 40, { steps: 8 })
    await page.mouse.up()
    await expect.poll(panelWidth).toBeGreaterThan(initialWidth + 40)
    const resizedWidth = await panelWidth()
    const close = () => panel.getByRole('button', { name: '右侧栏', exact: true }).click()
    await panel.getByRole('heading', { name: '项目进展' }).evaluate(node => {
      const range = document.createRange()
      range.selectNodeContents(node)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
    })
    await panel.getByRole('button', { name: '引用追问' }).click()
    await expect(page.getByRole('group', { name: '引用内容' })).toContainText('项目进展')
    await page.getByRole('button', { name: '移除引用' }).click()
    await close()
    await cards.getByRole('button', { name: /chart\.png/ }).click()
    const image = panel.getByRole('img', { name: 'chart.png' })
    await expect.poll(() => image.evaluate(node => {
      const { width } = node.getBoundingClientRect()
      return width > 0 && width < (node as HTMLImageElement).naturalWidth
    })).toBe(true)
    await expect(panel.getByRole('button', { name: /放大|缩小/ })).toHaveCount(0)
    await close()
    for (const afterReload of [false, true]) {
      if (afterReload) {
        const before = observed.snapshots.length
        await page.reload()
        await ready(page, observed, before, false)
      }
      await expect(cards).toBeVisible()
      for (const entry of [openFromCard, openFromLink, openFromCode]) {
        await entry.click()
        await expect(panel.getByRole('tab', { name: 'report.md' })).toHaveCount(1)
        await expect(panel.getByRole('tab', { selected: true })).toHaveAccessibleName('report.md')
        if (entry === openFromCard) await expect(panel.getByRole('heading', { name: '项目进展' })).toBeVisible()
        else await expect(panel.getByRole('button', { name: '源码', exact: true })).toHaveAttribute('aria-pressed', 'true')
        await expect.poll(panelWidth).toBe(resizedWidth)
        await panel.getByRole('button', { name: '源码', exact: true }).click()
        await expect(panel.locator('.file-preview-code')).toContainText('# 项目进展')
        await close()
        await expect(panel).toHaveCount(0)
      }
      await pdf.click()
      await expect(page.getByText('已打开 report.pdf', { exact: true })).toBeVisible()
    }
    const path = await realpath(join(directory, 'report.pdf'))
    const pdfCard = cards.getByRole('group', { name: 'report.pdf', exact: true })
    await pdfCard.getByRole('button', { name: '用默认软件打开', exact: true }).click()
    const desktopCallCount = async () => (await readFile(desktopLog, 'utf-8')).trim().split('\n').length
    await expect.poll(desktopCallCount).toBe(3)
    await expect(panel).toHaveCount(0)
    await pdfCard.getByRole('button', { name: '在 Finder 中显示', exact: true }).click()
    await expect.poll(desktopCallCount).toBe(4)
    await expect(panel).toHaveCount(0)
    const calls = (await readFile(desktopLog, 'utf-8')).trim().split('\n').map(line => JSON.parse(line))
    expect(calls).toEqual([
      ...Array.from({ length: 3 }, () => ({ command: '/usr/bin/open', args: [path] })),
      { command: '/usr/bin/open', args: ['-R', path] },
    ])

    await openFromCard.click()
    await divider.dblclick()
    await expect.poll(panelWidth).toBe(initialWidth)
    await close()
    await page.setViewportSize({ width: 420, height: 750 })
    await openFromCard.click()
    const dialog = page.getByRole('dialog', { name: 'report.md', exact: true })
    await dialog.getByRole('button', { name: '源码', exact: true }).click()
    await expect(dialog.locator('.file-preview-code code span').first()).toBeVisible()
    await dialog.locator('.file-preview-code code').evaluate(node => {
      const range = document.createRange()
      const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
      let remaining = '# 项目进展'.length
      let part = walker.nextNode()!
      range.setStart(part, 0)
      while (remaining > part.textContent!.length) {
        remaining -= part.textContent!.length
        part = walker.nextNode()!
      }
      range.setEnd(part, remaining)
      window.getSelection()?.removeAllRanges()
      window.getSelection()?.addRange(range)
    })
    await dialog.getByRole('button', { name: '引用追问' }).click()
    await expect(dialog).toHaveCount(0)
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    await expect(editor).toBeFocused()
    await expect(page.getByRole('group', { name: '引用内容' })).toContainText('# 项目进展')
    await editor.fill('解释标题')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await expect.poll(() => model.exchanges[3]?.body.messages.at(-1)?.content).toBe('> # 项目进展\n\n解释标题')
    model.exchanges[3]!.delta({ role: 'assistant', content: '已收到引用。' })
    model.exchanges[3]!.finish()
  } finally {
    await stop(backend?.child)
    await model.close()
    await rm(directory, { recursive: true, force: true })
  }
})

test('从新会话浏览源码，跨 token 引用首发后继续切换文件和预览 HTML，拦截项目外链接', async ({ page }, testInfo) => {
  const directory = testInfo.outputPath('workspace')
  await mkdir(directory, { recursive: true, mode: 0o700 })
  await mkdir(join(directory, 'src'))
  const source = 'const answer: number = 42'
  await writeFile(join(directory, 'src', 'answer.ts'), source + '\n')
  await writeFile(join(directory, 'src', 'other.ts'), 'export const other = 1')
  await writeFile(join(directory, 'page.html'), '<main>preview</main><script>document.title="wrong"</script>')
  await writeFile(testInfo.outputPath('outside.md'), 'protected by the workspace boundary')
  const desktopLog = join(directory, 'desktop-calls.jsonl')
  const model = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(join(directory, 'browser-auth.json'), 0, model.baseURL, false, desktopLog)
    await authorize(page, backend.result.authUrl)
    await addWorkspace(page)
    await saveKey(page, 'controlled-project-files-key')
    const project = page.getByRole('button', { name: '右侧栏', exact: true })
    await project.click()
    await page.getByRole('button', { name: '文件', exact: true }).click()
    await expect(page.getByText('从工作区目录树中选择文件')).toBeVisible()
    const tree = page.getByRole('navigation', { name: '项目文件' })
    await tree.getByText('src', { exact: true }).click()
    await tree.getByText('answer.ts').click()
    const panel = page.locator('.file-preview-panel')
    await expect(panel.locator('.file-preview-directory')).toHaveText('workspace › src ›')
    const code = panel.locator('.file-preview-code code')
    await expect(code.locator('span').nth(1)).toBeVisible()
    const selection = await code.evaluate(node => {
      const tokens = node.querySelectorAll('span')
      const first = tokens[0].firstChild!
      const last = tokens[tokens.length - 1].firstChild!
      if (first === last) throw new Error('Expected multiple syntax tokens')
      const range = document.createRange()
      range.setStart(first, 0)
      range.setEnd(last, last.textContent!.length)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
      return selection.toString()
    })
    expect(selection).toBe(source)
    await panel.getByRole('button', { name: '引用追问' }).click()
    await expect(page.getByRole('group', { name: '引用内容' })).toContainText(source)
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    await editor.fill('解释这段代码')
    const confirmed = page.waitForResponse(response => /\/api\/sessions\/[^/]+\/files\/content\?/.test(response.url()) && response.ok())
    await page.getByRole('button', { name: '发送', exact: true }).click()
    await confirmed
    await expect.poll(() => model.exchanges[0]?.body.messages.at(-1)?.content).toBe('> ' + source + '\n\n解释这段代码')
    model.exchanges[0]!.delta({ role: 'assistant', content: '请查看[项目外文件](../outside.md)。' })
    model.exchanges[0]!.finish()
    await expect(editor).toHaveText('')
    expect(await page.evaluate(() => localStorage.getItem('agent-learning:draft:new-session'))).toBeNull()
    await expect(code).toHaveText(source)
    await expect(tree.getByText('answer.ts')).toBeVisible()
    await project.click()
    await expect(panel).toHaveCount(0)
    await project.click()
    await expect(code).toHaveText(source)
    await expect(tree.getByText('answer.ts')).toBeVisible()
    await tree.getByText('page.html').click()
    await expect(code).toContainText('<main>preview</main>')
    await expect(code.locator('span').first()).toBeVisible()
    await panel.getByRole('button', { name: '预览', exact: true }).click()
    const html = await realpath(join(directory, 'page.html'))
    await expect.poll(() => readFile(desktopLog, 'utf8').catch(() => '')).toContain(JSON.stringify({ command: '/usr/bin/open', args: [html] }))
    await panel.getByRole('button', { name: 'workspace', exact: true }).click()
    await page.getByRole('menuitem', { name: 'src', exact: true }).click()
    await page.getByRole('menuitem', { name: 'other.ts' }).click()
    await expect(code).toHaveText('export const other = 1')
    const active = panel.getByRole('tab', { selected: true })
    await expect(panel.getByRole('tab')).toHaveCount(3)
    await tree.getByText('answer.ts').click()
    await expect(active).toHaveAccessibleName('answer.ts')
    await expect(panel.getByRole('tab')).toHaveCount(3)
    await panel.getByRole('button', { name: '新建标签页' }).click()
    await expect(active).toHaveAccessibleName('新标签页')
    for (const name of ['新标签页', 'other.ts', 'page.html', 'answer.ts']) {
      await expect(active).toHaveAccessibleName(name)
      await panel.getByRole('button', { name: '关闭标签页 ' + name, exact: true }).click()
    }
    await expect(panel).toHaveCount(0)
    await page.getByRole('link', { name: '项目外文件' }).click()
    await expect(panel.getByText('此文件不在当前项目内')).toBeVisible()
    await expect(panel.getByRole('alert')).toHaveCount(0)
    await expect(panel.getByRole('button', { name: /Finder|默认软件|预览/ })).toHaveCount(0)
    await expect(panel.getByRole('link', { name: '下载' })).toHaveCount(0)
  } finally {
    await stop(backend?.child)
    await model.close()
    await rm(directory, { recursive: true, force: true })
  }
})
