import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { Download, Page } from '@playwright/test'
import { expect, test as base } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, openSession, saveKey, seedSession, startBackend, stop } from './test-utils'

const test = base.extend<{
  chat: { provider: Awaited<ReturnType<typeof startModelServer>>; observed: ReturnType<typeof observe>; workspaceId: string }
}>({
  chat: async ({ page }, use) => {
    const temporary = await mkdtemp(join(tmpdir(), 'agent-session-export-'))
    const provider = await startModelServer()
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined
    try {
      backend = await startBackend(join(temporary, 'browser-auth.json'), 0, provider.baseURL)
      const observed = observe(page)
      await authorize(page, backend.result.authUrl)
      const workspaceId = await addWorkspace(page)
      await saveKey(page, 'controlled-stage3-key')
      await use({ provider, observed, workspaceId })
    } finally {
      await Promise.allSettled([stop(backend?.child), provider.close()])
      await rm(temporary, { recursive: true, force: true })
    }
  },
})

function exportButton(page: Page) {
  return page.getByRole('button', { name: '导出对话', exact: true })
}

async function selectExport(page: Page, name: 'Markdown' | 'HTML' | 'JSON') {
  await exportButton(page).click()
  await expect(page.getByRole('menuitem')).toHaveText(['Markdown', 'HTML', 'JSON'])
  await page.getByRole('menuitem', { name, exact: true }).click()
}

async function clickDownload(page: Page, format: 'Markdown' | 'HTML') {
  const [download] = await Promise.all([page.waitForEvent('download'), selectExport(page, format)])
  return download
}

async function downloadedText(download: Download) {
  return readFile(await download.path(), 'utf8')
}

async function sendMessage(page: Page, text: string) {
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(text)
  await page.getByRole('button', { name: '发送', exact: true }).click()
}

test('从原会话下载 Markdown、离线 HTML 和切换会话前选择的 JSON', async ({ page, browser, chat }, testInfo) => {
  const { provider, observed, workspaceId } = chat
  await expect(exportButton(page)).toHaveCount(0)

  const sessionA = await seedSession(page, observed, workspaceId)
  await expect(exportButton(page)).toBeVisible()
  await sendMessage(page, '甲会话的提问')
  await expect.poll(() => provider.exchanges.length).toBe(1)
  const replyA = '**甲会话的答复**\n第二行答复'
  provider.exchanges[0]!.delta({ role: 'assistant', content: replyA })
  provider.exchanges[0]!.finish()
  await expect(page.getByRole('region', { name: '消息列表' })).toContainText('第二行答复')
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible()

  const header = page.locator('.chat-main-frame > .chat-header')
  const panel = page.locator('.file-preview-panel')
  await header.getByRole('button', { name: '右侧栏' }).click()
  await expect(header.getByRole('button', { name: '右侧栏' })).toHaveCount(0)
  await expect(header.getByRole('button', { name: '任务', exact: true })).toBeVisible()
  await expect(header.getByRole('button', { name: '导出对话' })).toBeVisible()
  await expect(panel.getByRole('tab', { name: '新标签页' })).toBeVisible()
  const markdown = await clickDownload(page, 'Markdown')
  await panel.getByRole('button', { name: '右侧栏' }).click()
  await expect(panel).toHaveCount(0)
  expect(markdown.suggestedFilename()).toBe('甲会话的提问.md')
  const markdownText = await downloadedText(markdown)
  expect(markdownText).toContain('甲会话的提问')
  expect(markdownText).toContain(replyA)

  const html = await clickDownload(page, 'HTML')
  expect(html.suggestedFilename()).toBe('甲会话的提问.html')
  const htmlPath = testInfo.outputPath('offline.html')
  await html.saveAs(htmlPath)
  const offlineContext = await browser.newContext({ offline: true })
  try {
    const offlinePage = await offlineContext.newPage()
    await offlinePage.goto(pathToFileURL(htmlPath).href)
    await expect(offlinePage.getByText('甲会话的提问', { exact: true }).last()).toBeVisible()
    expect(await offlinePage.locator('body').innerText()).toMatch(/甲会话的答复[^\n]*\n+第二行答复/)
  } finally {
    await offlineContext.close()
  }

  const sessionB = await seedSession(page, observed, workspaceId)
  await sendMessage(page, '乙会话的提问')
  await expect.poll(() => provider.exchanges.length).toBe(2)
  provider.exchanges[1]!.delta({ role: 'assistant', content: '乙会话的答复' })
  provider.exchanges[1]!.finish()
  await expect(page.getByRole('region', { name: '消息列表' })).toContainText('乙会话的答复')
  await expect(page.getByRole('button', { name: '发送', exact: true })).toBeVisible()
  await openSession(page, observed, sessionA)

  const exportA = '**/api/sessions/' + sessionA + '/export?format=json'
  let release!: () => void
  let responseHeld = false
  const held = new Promise<void>(resolve => { release = resolve })
  await page.route(exportA, async route => {
    const response = await route.fetch()
    responseHeld = true
    await held
    await route.fulfill({ response })
  })
  try {
    const [json] = await Promise.all([page.waitForEvent('download'), (async () => {
      await selectExport(page, 'JSON')
      await expect.poll(() => responseHeld).toBe(true)
      expect((await openSession(page, observed, sessionB)).sessionId).toBe(sessionB)
      release()
    })()])

    expect(json.suggestedFilename()).toBe('甲会话的提问.json')
    expect(JSON.parse(await downloadedText(json))).toMatchObject({
      sessionId: sessionA,
      title: '甲会话的提问',
      messages: [
        { role: 'user', text: '甲会话的提问' },
        { role: 'assistant', text: replyA },
      ],
    })
  } finally {
    release()
  }

  const bMarkdown = await downloadedText(await clickDownload(page, 'Markdown'))
  expect(bMarkdown).toContain('乙会话的提问')
  expect(bMarkdown).toContain('乙会话的答复')
  expect(bMarkdown).not.toContain('甲会话的提问')
})

test('生成中只下载已保存的内容，下载失败后可以重试', async ({ page, chat }) => {
  const { provider, observed, workspaceId } = chat
  const sessionId = await seedSession(page, observed, workspaceId)
  await expect(exportButton(page)).toBeVisible()
  const downloads: Download[] = []
  page.on('download', download => downloads.push(download))

  await sendMessage(page, '已经保存的提问')
  await expect.poll(() => provider.exchanges.length).toBe(1)
  const active = provider.exchanges[0]!
  active.delta({ role: 'assistant', reasoning_content: '内部思考' })
  active.delta({ content: '尚未保存的生成片段' })
  await expect(page.getByRole('region', { name: '消息列表' })).toContainText('尚未保存的生成片段')
  await expect(page.getByRole('button', { name: '中止', exact: true })).toBeEnabled()
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('还没发送的草稿')

  const original = await downloadedText(await clickDownload(page, 'Markdown'))
  expect(original).toContain('已经保存的提问')
  expect(original).not.toMatch(/内部思考|尚未保存的生成片段|还没发送的草稿/)

  await page.clock.install()
  await page.route('**/api/sessions/' + sessionId + '/export?format=markdown', route => route.fulfill({
    status: 500,
    json: { error: '受控导出失败' },
  }), { times: 1 })
  await selectExport(page, 'Markdown')
  const failed = page.getByRole('status').filter({ hasText: '导出对话失败' })
  await expect(failed).toBeVisible()
  await expect(failed).toHaveText('导出对话失败')
  await expect(failed).toHaveCount(1)
  expect(downloads).toHaveLength(1)

  const section = page.getByRole('combobox', { name: '内容区', exact: true })
  await section.click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  await expect(exportButton(page)).toBeHidden()
  await expect(failed).toBeVisible()
  await page.clock.runFor(4100)
  await expect(failed).toHaveCount(0)
  await section.click()
  await page.getByRole('option', { name: '首页', exact: true }).click()
  await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveText('还没发送的草稿')
  const retry = await clickDownload(page, 'Markdown')
  expect(await downloadedText(retry)).toBe(original)
  expect(downloads).toHaveLength(2)
  active.finish()
})
