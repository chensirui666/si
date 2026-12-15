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
    '[越界](/tmp/elsewhere.txt)',
    '```ts\nconst chatValue = 123\n```',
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
  await page.route('**/api/*/*/files/**', async route => {
    const url = new URL(route.request().url())
    const action = url.pathname.split('/').at(-1)!
    const path = url.searchParams.get('path') ?? route.request().postDataJSON().path
    const name = path.split('/').at(-1) as string
    calls.push({ path, action })
    if (name === 'elsewhere.txt') return route.fulfill({ status: 403, json: { code: 'outside_workspace' } })
    if (action === 'list') {
      const folders = path === '.' ? ['.cache', '.git', 'src'] : []
      const items = path === '.' ? ['.DS_Store', 'handout.pdf', 'index.html', 'icon.svg', 'raw.unknown', 'long.ts', 'guide.mdx', 'AGENTS.md'] : path === './.cache' ? [] : ['App.tsx']
      return route.fulfill({ json: { path: path === '.' ? workspace : workspace + path.slice(1), truncated: false,
        entries: [...folders.map(name => ({ name, kind: 'directory' })), ...items.map(name => ({ name, kind: 'file' }))] } })
    }
    if (name === 'missing.txt') return route.fulfill({ status: 404, json: { code: 'not_found' } })
    if (action === 'metadata') {
      const kind = name === '.DS_Store' ? 'unsupported' : /\.mdx?$/.test(name) ? 'markdown' : name.endsWith('.png') ? 'image' :
        /\.(pdf|xlsx)$/.test(name) ? 'external' : 'text'
      const metadata: SessionFileMetadata = {
        path: path.startsWith('/') ? path : `${workspace}/${path.replace(/^\.\//, '')}`, name, kind,
        version: kind === 'markdown' ? String(reportVersion) : '1', size: 100, desktopAvailable: true, canOpen: name !== 'blocked.pdf',
      }
      return route.fulfill({ json: metadata })
    }
    if (action === 'content') {
      if (name.endsWith('.png')) return route.fulfill({ contentType: 'image/png', body: png })
      if (name === 'slow.txt') await slow
      const sources: Record<string, string> = {
        'index.html': '<main>hello</main>', 'App.tsx': 'const App = <div />', 'icon.svg': '<svg width="12"/>',
        'long.ts': 'const x = ' + 'x'.repeat(1001), 'guide.mdx': '# Guide\n\n<Test />' + '\n\nParagraph'.repeat(80), 'raw.unknown': 'const x = 42',
      }
      if (sources[name]) return route.fulfill({ contentType: 'text/plain', body: sources[name] })
      const body = name === 'report.md' ? `# 报告第 ${reportVersion} 版\n\n![附图](assets/chart.png)` + '\n\n正文'.repeat(80)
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
  const close = () => preview.getByRole('button', { name: '右侧栏' }).click()
  await cards.getByRole('button', { name: /report\.md/ }).click()
  await expect(preview.getByRole('heading', { name: '报告第 1 版' })).toBeVisible()
  await expect(preview.locator('.file-preview-directory')).toHaveText('workspace › docs ›')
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
  await expect(preview.locator('.file-preview-code')).toContainText('# 报告第 1 版')
  await expect(preview.getByRole('tab')).toHaveCount(1)
  await close()
  await page.locator('.file-code-link').getByText('report.md').click()
  await expect(preview.locator('.file-preview-code')).toContainText('# 报告第 1 版')
  await expect(preview.getByRole('tab')).toHaveCount(1)
  await close()
  await page.getByRole('link', { name: '代码范围' }).click()
  await expect(preview.locator('.file-preview-code mark span').first()).toBeVisible()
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

test('外部格式走本机打开，失败保留原标签及定位操作', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const preview = page.getByRole('complementary', { name: '文件预览' })
  for (const [label, name] of [['PDF', 'handout.pdf'], ['Excel', 'book.xlsx']]) {
    await page.getByRole('link', { name: label, exact: true }).click()
    await expect.poll(() => files.calls).toContainEqual({ action: 'open', path: `/tmp/${name}` })
    await expect(preview).toHaveCount(0)
  }
  await expect(page.getByText('已打开 handout.pdf')).toBeVisible()
  await page.getByRole('link', { name: '越界' }).click()
  await expect(preview.getByText('此文件不在当前项目内')).toBeVisible()
  await expect(preview.getByRole('alert')).toHaveCount(0)
  await expect(preview.getByRole('button', { name: /Finder|默认软件/ })).toHaveCount(0)
  await expect(preview.getByRole('link', { name: '下载' })).toHaveCount(0)
  await page.getByRole('link', { name: '缺失' }).click()
  await expect(preview.getByText('找不到此文件。')).toBeVisible()
  await expect(preview.getByRole('button', { name: '刷新文件', exact: true })).toBeEnabled()
  await page.getByRole('link', { name: '拦截' }).click()
  await expect(preview.getByRole('alert')).toContainText('此文件无法用默认软件打开')
  await expect(preview.getByRole('tab', { selected: true })).toHaveText(/missing.txt/)
  await expect(preview.getByRole('tab')).toHaveCount(2)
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

  await page.getByRole('complementary', { name: '文件预览' }).getByRole('button', { name: '右侧栏' }).click()
  await page.setViewportSize({ width: 420, height: 750 })
  await report.click()
  const dialog = page.getByRole('dialog', { name: 'report.md' })
  await expect(dialog.getByRole('heading', { name: '报告第 2 版' })).toBeVisible()
  const dismiss = dialog.getByRole('button', { name: '关闭', exact: true })
  await expect(dismiss.locator('svg')).toHaveClass(/lucide-x/)
  await expect(dialog.getByRole('button', { name: '右侧栏' })).toHaveCount(0)
  await dismiss.click()
  await expect(dialog).toHaveCount(0)
  await expect(report).toBeFocused()
  await report.click()
  await expect(dialog).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(report).toBeFocused()
})

test('按需展开文件树，宽面板并排，窄面板和对话框切换，菜单优先响应 Escape', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await page.setViewportSize({ width: 1920, height: 960 })
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  await expect(page.locator('.markdown-code code span').first()).toBeVisible()
  const toggle = page.getByRole('button', { name: '右侧栏', exact: true })
  await toggle.click()
  const browse = page.getByRole('button', { name: '文件', exact: true })
  await expect(browse).toBeVisible()
  expect(files.calls.filter(call => call.action === 'list')).toHaveLength(0)
  await browse.click()
  await expect(page.getByText('从工作区目录树中选择文件')).toBeVisible()
  const tree = page.getByRole('navigation', { name: '项目文件' })
  await expect(tree.getByText('.git', { exact: true })).toBeVisible()
  await expect(tree.getByText('.DS_Store')).toBeVisible()
  expect(files.calls.filter(call => call.action === 'list')).toEqual([{ path: '.', action: 'list' }])
  await page.getByRole('button', { name: '收起文件树' }).click()
  await page.getByRole('button', { name: '新建标签页' }).click()
  await browse.press('Enter')
  const showTree = page.getByRole('button', { name: '展开文件树' })
  await expect(showTree).toBeFocused()
  await showTree.click()
  await tree.getByText('.cache').click()
  await expect(tree.locator('ul ul')).toBeEmpty()
  await tree.getByText('.DS_Store').click()
  await expect(page.getByText('暂不支持预览此文件')).toBeVisible()
  await page.getByRole('button', { name: '新建标签页' }).click()
  await expect(browse).toBeVisible()
  await browse.click()
  await expect(tree.getByRole('button', { name: '.cache' })).toHaveAttribute('aria-expanded', 'true')
  await tree.getByText('handout.pdf').click()
  await expect.poll(() => files.calls).toContainEqual({ path: './handout.pdf', action: 'open' })
  await expect(tree).toBeVisible()
  await tree.getByText('src').click()
  await tree.getByText('App.tsx').click()
  const preview = page.locator('.file-preview-surface')
  const code = preview.locator('.file-preview-code')
  await expect(code.locator('span').first()).toBeVisible()
  await expect(preview.locator('.file-preview-directory')).toHaveText('workspace › src ›')
  await expect(tree).toBeVisible()
  await expect(preview.locator('[data-response-text]')).toHaveCount(1)
  await preview.getByRole('button', { name: 'src' }).click()
  await page.getByRole('menuitem', { name: '返回上级' }).click()
  await page.getByRole('menuitem', { name: 'src' }).click()
  await expect(page.getByRole('menuitem', { name: 'App.tsx' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(preview).toBeVisible()
  for (const name of ['index.html', 'icon.svg']) {
    await tree.getByText(name).click()
    await expect(preview.getByRole('heading', { name, exact: true })).toBeVisible()
    await expect(code.locator('span').first()).toBeVisible()
    await preview.getByRole('button', { name: '预览', exact: true }).click()
    await expect.poll(() => files.calls).toContainEqual({ path: './' + name, action: 'open' })
  }
  await page.setViewportSize({ width: 1440, height: 900 })
  await tree.getByText('AGENTS.md').click()
  await expect(preview.getByRole('button', { name: '复制文件文本' })).toBeVisible()
  const filename = preview.locator('.file-preview-heading > span:last-child')
  await expect(filename).toHaveText('AGENTS.md')
  expect(await filename.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
  await expect(preview.getByRole('button', { name: 'workspace' })).toBeVisible()
  await tree.getByText('guide.mdx').click()
  await expect(preview.getByRole('heading', { name: 'Guide', exact: true })).toBeVisible()
  await expect(preview.locator('.file-preview-header')).toHaveCSS('height', '44px')
  await expect(tree.locator('header')).toHaveCSS('height', '44px')
  await preview.getByRole('button', { name: '源码' }).click()
  await expect(code.locator('span').first()).toBeVisible()
  for (const name of ['long.ts', 'raw.unknown']) {
    await tree.getByText(name).click()
    await expect(preview.locator('.file-preview-heading')).toContainText(name)
    await expect(code).toContainText('const x')
    await expect(code.locator('span')).toHaveCount(0)
  }
  await page.setViewportSize({ width: 1200, height: 780 })
  await expect(tree).toBeVisible()
  await page.setViewportSize({ width: 1024, height: 780 })
  await expect(tree).toBeHidden()
  await page.getByRole('button', { name: '展开文件树' }).click()
  await expect(preview).toBeHidden()
  await tree.getByText('App.tsx').click()
  await expect(code.locator('span').first()).toBeVisible()
  await page.setViewportSize({ width: 420, height: 750 })
  const dialog = page.getByRole('dialog')
  await expect(dialog).toHaveCount(1)
  await dialog.getByRole('button', { name: '新建标签页' }).click()
  await expect(dialog.getByRole('button', { name: '文件', exact: true })).toBeVisible()
  await dialog.getByRole('tab', { name: 'App.tsx' }).click()
  await dialog.getByRole('button', { name: '展开文件树' }).click()
  await tree.getByText('index.html', { exact: true }).click()
  await dialog.getByRole('button', { name: 'workspace' }).click()
  await expect(page.getByRole('menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(dialog).toBeVisible()
  await expect(page.getByRole('menu')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(toggle).toBeFocused()
})

test('草稿文件引用按项目清理，首发成功后沿用文件树并通过会话重新确认内容', async ({ mount, page }) => {
  await mockFiles(page)
  const projects = ['workspace', 'other'].map((name, i) => ({ name, id: 'workspace-' + i, path: '/tmp/' + name, available: true }))
  const sessions: { id: string; name: string; workspaceId: string; createdAt: string }[] = []
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: projects } }))
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions } }))
  await page.route('**/api/settings/permission', route => route.fulfill({ json: { defaultPermissionMode: 'normal' } }))
  let sent = ''
  await page.route('**/api/sessions/start', route => {
    const { clientMessageId, workspaceId, text } = route.request().postDataJSON()
    sent = text
    const session = { id: clientMessageId, name: '首发', workspaceId, createdAt: new Date().toISOString() }
    sessions.push(session)
    return route.fulfill({ status: 202, json: { session,
      accepted: { kind: 'message', sessionId: session.id, clientMessageId, userMessageId: 'user', acceptedSeq: 1 } } })
  })
  await mount(<ChatPageHarness modelConfigured useWorkspaceApi />)
  const select = async (name: string) => {
    await page.getByRole('combobox', { name: '工作区', exact: true }).click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  const quote = page.getByRole('group', { name: '引用内容' })
  const code = page.locator('.file-preview-code code')
  for (const change of [true, false]) {
    await select('workspace')
    const toggle = page.getByRole('button', { name: '右侧栏' })
    await expect(toggle).toBeVisible()
    const box = (await toggle.boundingBox())!
    expect(box.x + box.width).toBe(page.viewportSize()!.width - 12)
    await toggle.click()
    await page.getByRole('button', { name: '文件', exact: true }).click()
    const tree = page.getByRole('navigation', { name: '项目文件' })
    await tree.getByText('src').click()
    await tree.getByText('App.tsx').click()
    await expect(code.locator('span').nth(1)).toBeVisible()
    await code.evaluate(node => {
      const tokens = node.querySelectorAll('span')
      const range = document.createRange()
      range.setStart(tokens[0].firstChild!, 0)
      range.setEndAfter(tokens[tokens.length - 1])
      window.getSelection()!.removeAllRanges()
      window.getSelection()!.addRange(range)
    })
    await page.getByRole('button', { name: '引用追问' }).click()
    await expect(quote).toContainText('const App = <div />')
    if (change) {
      await select('other')
      await expect(quote).toHaveCount(0)
      await expect(code).toHaveCount(0)
    }
  }
  const recheck = page.waitForRequest('**/api/sessions/*/files/content?*')
  await page.getByRole('textbox', { name: '消息', exact: true }).fill('解释代码')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await recheck
  expect(sent).toBe('> const App = <div />\n\n解释代码')
  await expect(code).toHaveText('const App = <div />')
  await expect(quote).toHaveCount(0)
  expect(await page.evaluate(() => localStorage.getItem('agent-learning:draft:new-session'))).toBeNull()
})

test('三条分隔线各自调宽、复位并在窗口临时变窄后恢复偏好', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await page.setViewportSize({ width: 1600, height: 840 })
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const toggle = page.getByRole('button', { name: '右侧栏' })
  await toggle.click()
  await page.getByRole('button', { name: '文件', exact: true }).click()
  const left = page.getByRole('separator', { name: '调整左侧栏宽度' })
  const outer = page.getByRole('separator', { name: '调整文件预览宽度' })
  const inner = page.getByRole('separator', { name: '调整文件树宽度' })
  const panel = page.locator('.file-preview-panel')
  const tree = page.locator('.file-tree')
  const content = page.locator('.file-preview-surface')
  await expect(tree).toHaveCSS('width', '220px')
  await expect(panel).toHaveCSS('width', '720px')
  await expect(page.locator('.file-browser > *')).toHaveCount(3)
  expect(await page.locator('.file-browser > *').evaluateAll(nodes => nodes.map(node => node.className)))
    .toEqual(['file-preview-surface', 'resize-divider', 'file-tree'])
  const rect = (await content.boundingBox())!
  expect(rect.x + rect.width).toBe((await tree.boundingBox())!.x)
  async function drag(handle: typeof left, dx: number) {
    const box = (await handle.boundingBox())!
    const x = box.x + box.width / 2
    await page.mouse.move(x, box.y + 80)
    await page.mouse.down()
    await page.mouse.move(x + dx, box.y + 80, { steps: 5 })
    await page.mouse.up()
  }
  await drag(left, 200)
  await expect(left).toHaveAttribute('aria-valuenow', '400')
  await drag(outer, -200)
  await expect(panel).toHaveCSS('width', '840px')
  await drag(inner, -200)
  await expect(tree).toHaveCSS('width', '360px')
  await expect(panel).toHaveCSS('width', '840px')
  const preferences = () => page.evaluate(() => ['sidebar', 'file-preview', 'file-tree'].map(key =>
    localStorage.getItem('agent-learning:' + key + '-width')))
  expect(await preferences()).toEqual(['400', '840', '360'])
  await page.setViewportSize({ width: 1280, height: 840 })
  await expect(content).toHaveCSS('width', '340px')
  await expect(tree).toHaveCSS('width', '180px')
  await page.setViewportSize({ width: 1024, height: 840 })
  await expect(inner).toHaveCount(0)
  await expect(panel).toHaveCSS('width', '320px')
  await expect(page.locator('.chat-main-frame')).toHaveCSS('width', '360px')
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1024)
  expect(await preferences()).toEqual(['400', '840', '360'])
  await page.setViewportSize({ width: 1600, height: 840 })
  await expect(tree).toHaveCSS('width', '360px')
  await expect(panel).toHaveCSS('width', '840px')
  await left.press('ArrowLeft')
  await expect(left).toHaveAttribute('aria-valuenow', '376')
  await inner.press('ArrowRight')
  await expect(tree).toHaveCSS('width', '336px')
  await outer.press('ArrowRight')
  await expect(panel).toHaveCSS('width', '816px')
  await inner.dblclick()
  await outer.press('Home')
  await left.press('Home')
  expect(await preferences()).toEqual([null, null, null])
  await page.getByRole('button', { name: '收起文件树' }).click()
  await expect(inner).toHaveCount(0)
  await toggle.click()
  await expect(outer).toHaveCount(0)
  await page.getByRole('link', { name: '查看报告' }).click()
  await expect(content.getByText('报告第 1 版')).toBeVisible()
  await expect(tree).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  files.updateReport()
  await toggle.click()
  await expect(content.getByText('报告第 2 版')).toBeVisible()
  await expect(tree).toHaveCount(0)
  await page.getByRole('button', { name: '收起侧边栏' }).click()
  await expect(left).toHaveCount(0)
})

test('单击文件独立开页，按路径切回，保留各自的模式与位置，最后一页关闭时收起', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await page.setViewportSize({ width: 1600, height: 800 })
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const toggle = page.getByRole('button', { name: '右侧栏' })
  const panel = page.locator('.file-preview-panel')
  const tree = panel.locator('.file-tree')
  const tabs = panel.getByRole('tab')
  const body = panel.locator('.file-preview-body')
  const scroll = async (top: number) => {
    await body.evaluate((node, value) => { node.scrollTop = value }, top)
    await expect.poll(() => body.evaluate(node => node.scrollTop)).toBe(top)
  }
  const active = panel.getByRole('tab', { selected: true })
  await toggle.click()
  await panel.getByRole('button', { name: '文件', exact: true }).click()
  await tree.getByText('guide.mdx').click()
  await expect(tabs).toHaveCount(1)
  await expect(body.getByRole('heading', { name: 'Guide' })).toBeVisible()
  await scroll(210)
  await page.getByRole('link', { name: '查看报告' }).click()
  await expect(tabs).toHaveCount(2)
  await panel.getByRole('button', { name: '源码' }).click()
  await expect(body.locator('code')).toContainText('# 报告')
  await scroll(405)
  await tree.getByText('guide.mdx').click()
  await expect(active).toHaveAccessibleName('guide.mdx')
  const content = panel.getByRole('tabpanel', { name: 'guide.mdx' })
  await expect(content).toHaveAttribute('aria-labelledby', (await active.getAttribute('id'))!)
  await expect(active).toHaveAttribute('aria-controls', (await content.getAttribute('id'))!)
  await expect(panel.getByRole('button', { name: '预览', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(body).toHaveJSProperty('scrollTop', 210)
  await page.locator('.file-code-link').getByText('report.md').click()
  await expect(active).toHaveAccessibleName('report.md')
  await expect(tabs).toHaveCount(2)
  await expect(body).toHaveJSProperty('scrollTop', 405)
  await toggle.click()
  await toggle.click()
  await expect(body).toHaveJSProperty('scrollTop', 405)
  await expect(panel.getByRole('button', { name: '源码' })).toHaveAttribute('aria-pressed', 'true')
  expect(files.calls.filter(call => call.action === 'content' && /\.mdx?$/.test(call.path))).toHaveLength(2)
  await panel.getByRole('button', { name: '新建标签页' }).click()
  await expect(tabs).toHaveCount(3)
  await expect(active).toHaveAccessibleName('新标签页')
  await panel.getByRole('button', { name: '关闭标签页 新标签页' }).click()
  await expect(active).toHaveAccessibleName('report.md')
  await panel.getByRole('button', { name: '关闭标签页 report.md' }).click()
  await expect(active).toHaveAccessibleName('guide.mdx')
  await expect(body).toHaveJSProperty('scrollTop', 210)
  await panel.getByRole('button', { name: '关闭标签页 guide.mdx' }).click()
  await expect(panel).toHaveCount(0)
  await toggle.click()
  await expect(tabs).toHaveCount(1)
  await expect(active).toHaveAccessibleName('新标签页')
})

test('元信息逆序返回时按点击顺序建页，路径别名不激活已关闭的标签', async ({ mount, page }) => {
  await mockFiles(page)
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const panel = page.locator('.file-preview-panel')
  const tabs = panel.getByRole('tab')
  const report = page.getByRole('link', { name: '查看报告' })
  const cards = page.getByRole('region', { name: '交付文件' })
  for (const alias of [false, true]) {
    let resume!: () => void
    const pending = new Promise<void>(resolve => { resume = resolve })
    await page.route('**/files/metadata?*', async route => {
      await pending
      await route.fallback()
    }, { times: 1 })
    const started = page.waitForRequest('**/files/metadata?*')
    await report.click()
    await started
    if (alias) {
      await panel.getByRole('button', { name: '关闭标签页 report.md' }).click()
    } else {
      await page.getByRole('link', { name: '代码范围' }).click()
      await expect(panel.getByRole('tab', { selected: true })).toHaveAccessibleName('code.ts')
    }
    resume()
    await expect(tabs).toHaveCount(2)
    if (!alias) {
      await expect(tabs.first()).toHaveAccessibleName('report.md')
      await expect(tabs.last()).toHaveAttribute('aria-selected', 'true')
      await panel.getByRole('button', { name: '关闭标签页 report.md' }).click()
      await cards.getByRole('button', { name: /report\.md/ }).click()
      await expect(panel.getByRole('heading', { name: '报告第 1 版' })).toBeVisible()
      await panel.getByRole('tab', { name: 'code.ts' }).click()
      await expect(panel.locator('.file-preview-code')).toBeVisible()
    }
  }
  await expect(panel.getByRole('tabpanel', { name: 'report.md' })).toBeVisible()
})

test('PDF 首次识别失败后主动重试调用默认软件并移除错误页', async ({ mount, page }) => {
  const files = await mockFiles(page)
  await page.route('**/files/metadata?*', route => route.fulfill({ status: 503 }), { times: 1 })
  await mount(<ChatPageHarness modelConfigured />)
  await publish(page, conversation())
  const pdf = page.getByRole('link', { name: 'PDF', exact: true })
  await pdf.click()
  await expect(page.getByRole('tab', { name: 'handout.pdf' })).toBeVisible()
  await pdf.click()
  await expect.poll(() => files.calls.filter(call => call.action === 'open')).toEqual([{ action: 'open', path: '/tmp/handout.pdf' }])
  await expect(page.locator('.file-preview-panel')).toHaveCount(0)
})

test('源码增长后跳转到新行，长图切回后恢复阅读位置', async ({ mount, page }) => {
  await mockFiles(page)
  const picture = await page.evaluate(() => {
    const canvas = document.createElement('canvas')
    canvas.width = 160
    canvas.height = 2400
    return canvas.toDataURL().split(',')[1]
  })
  let version = 1
  await page.route('**/files/**', route => {
    const url = new URL(route.request().url())
    const path = url.searchParams.get('path')
    if (path === '/tmp/chart.png' && url.pathname.endsWith('/content')) {
      return route.fulfill({ contentType: 'image/png', body: Buffer.from(picture, 'base64') })
    }
    if (path !== 'code.ts') return route.fallback()
    if (url.pathname.endsWith('/metadata')) return route.fulfill({ json: {
      name: path, path: workspace + '/' + path, version: String(version), size: 1024,
      kind: 'text', desktopAvailable: false, canOpen: false,
    } })
    return route.fulfill({ body: version === 1 ? 'short' : Array.from({ length: 160 }, (_, i) => 'line ' + (i + 1)).join('\n') })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const snapshot = conversation()
  const answer = snapshot.messages.at(-1)!.message
  if (answer.role === 'assistant') answer.content = [{ type: 'text', text: '[源码](code.ts) [跳转](code.ts#L100)' }]
  await publish(page, snapshot)
  const panel = page.locator('.file-preview-panel')
  const body = panel.locator('.file-preview-body')
  await page.getByRole('link', { name: '源码' }).click()
  await expect(body).toContainText('short')
  version++
  await page.getByRole('link', { name: '跳转' }).click()
  await expect(body.locator('.file-preview-code mark')).toHaveText('line 100')
  await expect(body.locator('.file-preview-code mark')).toBeInViewport()
  await page.getByRole('region', { name: '交付文件' }).getByRole('button', { name: 'chart.png' }).click()
  // The previous source also exceeds 2000px while the image request is pending.
  const imageBody = panel.getByRole('tabpanel', { name: 'chart.png', exact: true }).locator('.file-preview-body')
  await expect(imageBody.getByRole('img', { name: 'chart.png' })).toHaveJSProperty('naturalHeight', 2400)
  await expect.poll(() => imageBody.evaluate(node => node.scrollHeight)).toBeGreaterThan(2000)
  await imageBody.evaluate(node => { node.scrollTop = 710 })
  await expect(imageBody).toHaveJSProperty('scrollTop', 710)
  await panel.getByRole('tab', { name: 'code.ts' }).click()
  await expect(body.locator('.file-preview-code mark')).toHaveText('line 100')
  await panel.getByRole('tab', { name: 'chart.png' }).click()
  await expect(imageBody).toHaveJSProperty('scrollTop', 710)
})
