import { expect, test } from '@playwright/experimental-ct-react'
import type { Page } from '@playwright/test'
import type { ConversationMessage, ConversationSnapshot, SessionFileMetadata } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'

const workspace = '/tmp/workspace'
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jPlsAAAAASUVORK5CYII=', 'base64')

function conversation(running = false, seq = 1): ConversationSnapshot {
  const paths = ['code.ts', 'unique.ts']
  const calls = [
    { type: 'toolCall' as const, id: 'present', name: 'present', arguments: {} },
    ...paths.map((path, index) => ({ type: 'toolCall' as const, id: path, name: index === 0 ? 'read' : 'write', arguments: { path } })),
  ]
  const tools = { id: 'tools', runId: 'run', message: {
    role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: 'toolUse', content: calls,
  } } satisfies ConversationMessage
  const results = calls.map((call, index): ConversationMessage => ({
    id: `result-${index}`, runId: 'run', toolCall: { assistantMessageId: tools.id, contentIndex: index },
    ...(call.name === 'present' ? { presentedFiles: [
      { path: `${workspace}/docs/report.md`, description: '本轮报告' }, { path: '/tmp/chart.png' },
      { path: '/tmp/a/index.ts' }, { path: '/tmp/b/index.ts' }, { path: '/tmp/handout.pdf' },
    ] } : call.name === 'write' ? { fileChange: {
      key: 'unique', displayPath: 'unique.ts', operation: 'create', added: 1, removed: 0, truncated: false,
      hunks: [{ oldStart: 1, newStart: 1, lines: ['+new'] }],
    } } : {}),
    message: { role: 'toolResult', toolName: call.name, toolCallId: call.id, isError: false, timestamp: 1, content: [] },
  }))
  const answer = [
    '[查看报告](docs/report.md) · `report.md` · `unique.ts` · `index.ts` · [`report.md`](https://example.test)',
    '[代码范围](code.ts#L10-L12) · [PDF](file:///tmp/handout.pdf) · [Excel](/tmp/book.xlsx) · [HTML](/tmp/index.html)',
    '[缺失](missing.txt) · [拦截](blocked.pdf) · [慢文件](slow.txt)',
    '![工作区小图](chart.png) ![临时小图](/tmp/chart.png)',
  ].join('\n\n')
  return { seq, running: running ? { kind: 'task', runId: 'run', assistantMessageId: 'answer', phase: 'tools', activeTools: [] } : null,
    activeContent: [], compactions: [], contextUsage: null, permissionMode: 'normal', messages: [
      { id: 'run', message: { role: 'user', content: '呈递文件', timestamp: 0 } },
      tools, ...results,
      { id: 'answer', runId: 'run', message: { ...tools.message, role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: answer }] } },
    ] }
}

async function publish(page: Page, snapshot: ConversationSnapshot) {
  await page.evaluate(data => window.dispatchEvent(new CustomEvent('chat-test-state', {
    detail: { connection: 'ready', slow: false, error: null, snapshot: JSON.parse(data) },
  })), JSON.stringify(snapshot))
}

async function mockFiles(page: Page) {
  const calls: { action: string; path: string }[] = []
  let reportVersion = 1
  let releaseSlow: () => void = () => {}
  const slow = new Promise<void>(resolve => { releaseSlow = resolve })
  await page.route('**/api/sessions/session-a/files/**', async route => {
    const url = new URL(route.request().url())
    const action = url.pathname.split('/').at(-1)!
    const path = url.searchParams.get('path') ?? route.request().postDataJSON().path
    const name = path.split('/').at(-1) as string
    calls.push({ path, action })
    if (name === 'missing.txt') return route.fulfill({ status: 404, json: { code: 'not_found' } })
    if (action === 'metadata') {
      const kind = name.endsWith('.md') ? 'markdown' : name.endsWith('.png') ? 'image' :
        /\.(pdf|xlsx|html)$/.test(name) ? 'external' : 'text'
      const metadata: SessionFileMetadata = {
        path: path.startsWith('/') ? path : `${workspace}/${path}`, name, kind,
        version: kind === 'markdown' ? String(reportVersion) : '1', size: 100, desktopAvailable: true, canOpen: name !== 'blocked.pdf',
      }
      return route.fulfill({ json: metadata })
    }
    if (action === 'content') {
      if (name.endsWith('.png')) return route.fulfill({ contentType: 'image/png', body: png })
      if (name === 'slow.txt') await slow
      const body = name === 'report.md' ? `# 报告第 ${reportVersion} 版\n\n![附图](assets/chart.png)`
        : Array.from({ length: 35 }, (_, i) => `line ${i + 1}`).join('\n')
      return route.fulfill({ contentType: 'text/plain; charset=utf-8', body }).catch(() => {})
    }
    if (action === 'open' && name === 'blocked.pdf') return route.fulfill({ status: 403, json: { code: 'open_blocked' } })
    return route.fulfill({ json: { status: action === 'open' ? 'opened' : 'revealed' } })
  })
  return { calls, updateReport: () => ++reportVersion, releaseSlow }
}

test('交付卡片、Markdown、反引号、工具和编辑汇总经同一入口查看文件', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const files = await mockFiles(page)
  await mount(<ChatPageHarness modelConfigured />)
  const partial = conversation(true)
  partial.activeContent = [{ messageId: 'answer', contentIndex: 0, type: 'text' }]
  await publish(page, partial)
  await expect(page.locator('.file-code-link')).toHaveCount(0)
  await expect(page.getByRole('link', { name: '慢文件' })).toHaveCount(0)
  await expect(page.getByRole('link', { name: '查看报告' })).toBeVisible()
  await publish(page, conversation())
  const cards = page.getByRole('region', { name: '交付文件' })
  await expect(cards.getByText('本轮报告')).toBeVisible()
  await expect(page.locator('.file-code-link')).toHaveCount(2)
  await expect(page.locator('.markdown-text code').filter({ hasText: /^index\.ts$/ })).toHaveCount(1)
  const outside = page.getByRole('link', { name: 'report.md' })
  await expect(outside).toHaveAttribute('href', 'https://example.test')
  await expect(outside).toHaveAttribute('target', '_blank')
  await expect(outside.getByRole('button')).toHaveCount(0)
  await context.route('https://example.test/', route => route.fulfill({ body: 'External test page' }))
  const popupPromise = page.waitForEvent('popup')
  await outside.click()
  const popup = await popupPromise
  await expect(popup).toHaveURL('https://example.test/')
  await popup.close()
  for (const name of ['工作区小图', '临时小图']) {
    await expect.poll(() => page.getByRole('img', { name }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
  }

  const preview = page.getByRole('complementary', { name: '文件预览' })
  const close = () => preview.getByRole('button', { name: '关闭' }).click()
  await cards.getByRole('button', { name: /report\.md/ }).click()
  await expect(preview.getByRole('heading', { name: '报告第 1 版' })).toBeVisible()
  await expect(preview.locator('.file-preview-directory')).toHaveText('docs ›')
  await expect(preview.locator('.file-preview-header')).toHaveCSS('flex-wrap', 'nowrap')
  await preview.getByRole('heading', { name: '报告第 1 版' }).evaluate(node => {
    const range = document.createRange()
    range.selectNodeContents(node)
    window.getSelection()?.addRange(range)
  })
  await preview.getByRole('button', { name: '引用追问' }).click()
  await expect(page.getByRole('group', { name: '引用内容' })).toContainText('报告第 1 版')
  await expect.poll(() => preview.getByRole('img', { name: '附图' }).evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1)
  expect(files.calls).toContainEqual({ action: 'content', path: `${workspace}/docs/assets/chart.png` })
  await preview.getByRole('button', { name: '源码' }).click()
  await expect(preview.locator('.file-preview-code')).toContainText('# 报告第 1 版')
  await preview.getByRole('button', { name: '复制文件文本' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toContain('# 报告第 1 版')
  await close()
  await page.getByRole('link', { name: '查看报告' }).click()
  await expect(preview.getByText('报告第 1 版')).toBeVisible()
  await close()
  await page.locator('.file-code-link').getByText('report.md').click()
  await expect(preview.getByText('报告第 1 版')).toBeVisible()
  await close()
  await page.getByRole('link', { name: '代码范围' }).click()
  await expect(preview.locator('.file-preview-code mark')).toHaveText('line 10\nline 11\nline 12')
  await expect(preview.locator('.file-preview-numbers mark')).toHaveText('10\n11\n12')
  expect(await preview.locator('.file-preview-code').textContent()).toContain('line 12\nline 13')
  await close()
  await cards.getByRole('button', { name: 'chart.png' }).click()
  const image = preview.getByRole('img', { name: 'chart.png' })
  await expect(image).toBeVisible()
  await expect(image).toHaveCSS('max-width', '100%')
  await expect(preview.getByRole('button', { name: /放大|缩小/ })).toHaveCount(0)
  await close()
  const row = page.getByRole('region', { name: '已编辑 1 个文件' }).locator('details')
  await row.getByRole('button', { name: 'unique.ts', exact: true }).click()
  await expect(preview.getByRole('heading', { name: 'unique.ts' })).toBeVisible()
  await expect(row.locator('summary')).toHaveAttribute('aria-expanded', 'false')
  await close()
  await page.locator('.process-group > summary').click()
  const process = page.locator('.process-group')
  await expect(process.getByRole('button', { name: 'code.ts', exact: true })).toHaveCount(0)
  await process.getByRole('button', { name: 'unique.ts', exact: true }).click()
  await expect(preview.getByRole('heading', { name: 'unique.ts' })).toBeVisible()
})

test('外部格式走本机打开，缺失和拦截保留定位及刷新操作', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const preview = page.getByRole('complementary', { name: '文件预览' })
  for (const [label, name] of [['PDF', 'handout.pdf'], ['Excel', 'book.xlsx'], ['HTML', 'index.html']]) {
    await page.getByRole('link', { name: label, exact: true }).click()
    await expect.poll(() => files.calls).toContainEqual({ action: 'open', path: `/tmp/${name}` })
    await expect(preview).toHaveCount(0)
  }
  await expect(page.getByText('已打开 handout.pdf')).toBeVisible()
  await page.getByRole('link', { name: '缺失' }).click()
  await expect(preview.getByRole('alert')).toHaveText('找不到此文件。')
  await expect(preview.getByRole('button', { name: '刷新文件' })).toBeEnabled()
  await page.getByRole('link', { name: '拦截' }).click()
  await expect(preview.getByRole('alert')).toContainText('此文件无法用默认软件打开')
  await preview.getByRole('button', { name: '在 Finder 中显示' }).click()
  await expect.poll(() => files.calls).toContainEqual({ action: 'reveal', path: 'blocked.pdf' })
})

test('切换文件取消旧请求，整批工具结算只检测一次版本，窄屏关闭恢复焦点', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await mount(<ChatPageHarness modelConfigured />)
  await page.evaluate(() => {
    const fetchOriginal = window.fetch
    window.fetch = (input, options) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
      if (url.includes('/content?path=slow.txt')) {
        options?.signal?.addEventListener('abort', () => document.body.setAttribute('data-preview-aborted', 'true'))
      }
      return fetchOriginal(input, options)
    }
  })
  await publish(page, conversation())
  const slow = page.getByRole('link', { name: '慢文件' })
  await slow.click()
  await expect.poll(() => files.calls).toContainEqual({ action: 'content', path: 'slow.txt' })
  const report = page.getByRole('link', { name: '查看报告' })
  await report.click()
  await expect(page.locator('body')).toHaveAttribute('data-preview-aborted', 'true')
  files.releaseSlow()
  await expect(page.getByRole('heading', { name: '报告第 1 版' })).toBeVisible()

  files.updateReport()
  await publish(page, conversation(true, 2))
  await expect(page.getByRole('heading', { name: '报告第 1 版' })).toBeVisible()
  await publish(page, conversation(false, 3))
  await expect(page.getByRole('heading', { name: '报告第 2 版' })).toBeVisible()
  await publish(page, conversation(false, 4))
  expect(files.calls.filter(call => call.action === 'metadata' && call.path === 'docs/report.md')).toHaveLength(2)
  const embeddedImage = page.getByRole('complementary', { name: '文件预览' }).getByRole('img', { name: '附图' })
  const previousUrl = await embeddedImage.getAttribute('src')
  await publish(page, conversation(true, 5))
  await publish(page, conversation(false, 6))
  await expect(embeddedImage).not.toHaveAttribute('src', previousUrl!)
  await expect(page.getByRole('heading', { name: '报告第 2 版' })).toBeVisible()

  await page.getByRole('complementary', { name: '文件预览' }).getByRole('button', { name: '关闭' }).click()
  await page.setViewportSize({ width: 420, height: 750 })
  await report.click()
  const dialog = page.getByRole('dialog', { name: 'report.md' })
  await expect(dialog.getByRole('heading', { name: '报告第 2 版' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(report).toBeFocused()
})
