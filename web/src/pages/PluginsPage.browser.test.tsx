import { test, expect } from '@playwright/experimental-ct-react'
import type { Locator, Page } from '@playwright/test'
import type { McpServerView, OfficialPluginView } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'

const catalogPath = '**/api/plugins'
const serverPath = '**/api/mcp/servers'
const browserCopy = {
  name: '浏览器操控', description: '在独立浏览器中打开和验证网页。',
  examples: ['点按保存按钮并查看反馈。'], capabilities: ['打开网页和查看标签页'],
}
const browser: OfficialPluginView = {
  ...browserCopy, english: browserCopy, id: 'browser', publisher: 'Microsoft', homepage: 'https://playwright.dev/', transport: 'stdio',
}
const notionCopy = {
  name: 'Notion', description: '读取获准工作区的页面。',
  examples: ['打开测试工作区中的产品规范。'], capabilities: ['搜索工作区'],
}
const notion: OfficialPluginView = {
  ...notionCopy, english: notionCopy, id: 'notion', publisher: 'Notion', homepage: 'https://notion.com/',
  transport: 'http', url: 'https://mcp.notion.com/mcp',
}

async function openPlugins(page: Page) {
  await page.getByRole('combobox', { name: '内容区', exact: true }).click()
  await page.getByRole('option', { name: '插件', exact: true }).click()
  return page.getByRole('region', { name: '插件', exact: true })
}

async function expectType(text: Locator, size: string, lineHeight: string, weight: string) {
  await expect(text).toHaveCSS('font-size', size)
  await expect(text).toHaveCSS('line-height', lineHeight)
  await expect(text).toHaveCSS('font-weight', weight)
}

async function expectCompactDialog(dialog: Locator) {
  await expect(dialog).toHaveCSS('padding', '24px')
  await expect(dialog).toHaveCSS('border-radius', '24px')
  const close = dialog.getByRole('button', { name: '关闭', exact: true })
  await expect(close).toHaveAttribute('data-variant', 'ghost')
  await expect(close).toHaveCSS('position', 'absolute')
  await expect(close).toHaveCSS('top', '16px')
  await expect(close).toHaveCSS('right', '16px')
}

test('插件详情在安装、暂停、恢复和删除后保留介绍，并显示真实工具', async ({ page, mount }) => {
  const browserServer: McpServerView = {
    id: 'browser-fixture', pluginId: 'browser', name: 'browser', enabled: true, hasCredential: false,
    status: 'connected', transport: 'stdio', args: [], command: 'runner', cwd: '/tmp',
    tools: [{ name: 'browser_fixture', description: 'Run a real fixture browser check.' }],
  }
  let view = browser
  let servers: McpServerView[] = []
  let calls = 0
  let downloads = 0
  const updates: boolean[] = []
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view, notion] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers } }))
  let finishCheck!: () => void
  const preparing = new Promise<void>(resolve => { finishCheck = resolve })
  await page.route(catalogPath + '/browser/install', async route => {
    calls++
    await preparing
    view = { ...browser, installation: { status: 'dependency_required', attemptId: 'a' } }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(catalogPath + '/browser/install/a', route => {
    expect(route.request().method()).toBe('POST')
    downloads++
    view = { ...browser, installedServerId: browserServer.id }
    servers = [browserServer]
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(serverPath + '/browser-fixture/enabled', route => {
    const { enabled } = route.request().postDataJSON()
    updates.push(enabled)
    servers = [{ ...browserServer, enabled, status: enabled ? 'connected' : 'disabled' }]
    return route.fulfill({ json: servers[0] })
  })
  await page.route(catalogPath + '/browser', route => {
    expect(route.request().method()).toBe('DELETE')
    servers = []
    view = browser
    return route.fulfill({ json: { removed: true } })
  })
  await mount(<ChatPageHarness />)

  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(settings.getByRole('button', { name: 'MCP', exact: true })).toHaveCount(0)
  await settings.getByRole('button', { name: '关闭设置' }).click()
  const plugins = await openPlugins(page)
  const installed = page.getByRole('navigation', { name: '已安装' })
  const recommended = plugins.getByRole('list', { name: '推荐', exact: true })
  const browserCategory = plugins.getByRole('list', { name: '网页验证与排错', exact: true })
  const browserButton = page.getByRole('button', { name: '浏览器操控', exact: true })
  const notionButton = page.getByRole('button', { name: 'Notion', exact: true })
  const row = recommended.locator('.plugin-row').filter({ has: browserButton })
  const neighboringRow = recommended.locator('.plugin-row').filter({ has: notionButton })
  const card = row.getByRole('button', { name: '浏览器操控', exact: true })
  await expectType(plugins.getByRole('heading', { level: 1, name: '官方插件' }), '20px', '28px', '600')
  await expectType(plugins.getByRole('heading', { level: 2, name: '推荐' }), '16px', '24px', '600')
  await expect(card.locator('svg.lucide-plus')).toBeVisible()
  await expect(row).toHaveCSS('border-top-width', '0px')
  await expect(row).toHaveCSS('border-left-width', '0px')
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await card.hover()
  await expect(row).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await expect(neighboringRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(recommended.getByText('可安装', { exact: true })).toHaveCount(0)
  await expectType(card.getByText(browserCopy.name, { exact: true }), '14px', '20px', '500')
  const catalogDescription = '在 Chromium 中验证网页'
  const description = card.getByText(catalogDescription, { exact: true })
  await expectType(description, '13px', '20px', '400')
  await expect(description).toHaveCSS('white-space', 'nowrap')
  await expect(description).toHaveCSS('text-overflow', 'ellipsis')
  await expect(card).toHaveAccessibleDescription(catalogDescription)
  await expect.poll(() => plugins.locator('.plugin-row').evaluateAll(rows =>
    [...new Set(rows.map(row => row.getBoundingClientRect().height))])).toEqual([60])
  const logo = await card.locator('img').getAttribute('src')
  expect(logo).toBe('/plugins/browser.svg')
  await neighboringRow.getByRole('button', { name: 'Notion', exact: true }).click()
  await expect(plugins.getByText(notionCopy.examples[0])).toBeVisible()
  await expect(plugins.getByText(notionCopy.capabilities[0])).toBeVisible()
  await page.getByRole('button', { name: '官方插件', exact: true }).click()
  await card.click()

  const detail = plugins.getByRole('article', { name: '浏览器操控' })
  await expectType(detail.getByRole('heading', { level: 1, name: browserCopy.name }), '20px', '28px', '600')
  for (const title of ['使用示例', '能力预览']) {
    await expectType(detail.getByRole('heading', { level: 2, name: title }), '16px', '24px', '600')
  }
  for (const copy of [browserCopy.description, browserCopy.examples[0], browserCopy.capabilities[0]]) {
    await expectType(detail.getByText(copy), '14px', '24px', '400')
  }
  await expect(detail.locator('img')).toHaveAttribute('src', logo!)
  expect(calls).toBe(0)
  const install = detail.getByRole('button', { name: '安装', exact: true })
  await install.click()
  await expect(install).toHaveAttribute('aria-busy', 'true')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  finishCheck()
  const dependencies = page.getByRole('dialog', { name: '安装 浏览器操控', exact: true })
  const download = dependencies.getByRole('button', { name: '下载并安装', exact: true })
  await expect(download).toBeEnabled()
  expect(downloads).toBe(0)
  await download.click()

  const toggle = detail.getByRole('switch', { name: '启用 浏览器操控' })
  const installedButton = installed.getByRole('button', { name: '浏览器操控' })
  await expect(toggle).toBeChecked()
  expect(downloads).toBe(1)
  await expect(installedButton.locator('img')).toHaveAttribute('src', logo!)
  await detail.getByRole('button', { name: '工具（1）' }).click()
  await expectType(detail.getByText('browser_fixture'), '14px', '20px', '500')
  await expectType(detail.getByText('Run a real fixture browser check.'), '13px', '20px', '400')

  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(toggle).toHaveText('')
  await expect(installedButton).toBeVisible()
  await expect(detail.getByText(browserCopy.examples[0])).toBeVisible()
  await toggle.click()
  await expect(toggle).toBeChecked()

  await page.getByRole('button', { name: '官方插件', exact: true }).click()
  const catalogToggle = row.getByRole('switch', { name: '启用 浏览器操控', exact: true })
  const categoryToggle = browserCategory.getByRole('switch', { name: '启用 浏览器操控', exact: true })
  await expect(catalogToggle).toBeChecked()
  await expect(categoryToggle).toBeChecked()
  await expect(card.locator('svg.lucide-plus')).toHaveCount(0)
  await expect(recommended.getByText('已安装', { exact: true })).toHaveCount(0)
  await catalogToggle.click()
  await expect(catalogToggle).not.toBeChecked()
  await expect(categoryToggle).not.toBeChecked()
  await expect(detail).toHaveCount(0)
  await categoryToggle.click()
  await expect(catalogToggle).toBeChecked()
  await expect(categoryToggle).toBeChecked()
  await expect(detail).toHaveCount(0)
  expect(updates).toEqual([false, true, false, true])
  await card.click()

  await detail.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: '删除' }).click()
  const confirmation = page.getByRole('dialog')
  await expectCompactDialog(confirmation)
  const remove = confirmation.getByRole('button', { name: '删除', exact: true })
  await expect(remove).toHaveAttribute('data-variant', 'outline')
  await remove.click()
  await expect(installedButton).toHaveCount(0)
  await expect(install).toBeEnabled()
  await expect(detail.getByText(browserCopy.examples[0])).toBeVisible()
})

test('自定义 HTTP 保存即启用，回复丢失后仍能编辑已登记服务', async ({ mount, page }) => {
  const server: McpServerView = {
    id: 'test', name: 'github', url: 'https://example.test/mcp', authMode: 'token', hasCredential: true,
    transport: 'http', enabled: true, status: 'connected', tools: [{ name: 'mcp__github__issue_read' }],
  }
  let saved = false
  const updates: boolean[] = []
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [] } }))
  await page.route(serverPath, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { servers: saved ? [server] : [] } })
    expect(route.request().postDataJSON()).toEqual({
      transport: 'http', name: server.name, url: server.url, authMode: 'token', token: 'fake-mcp-token',
    })
    saved = true
    return route.abort()
  })
  await page.route(serverPath + '/test/enabled', route => {
    expect(route.request().method()).toBe('PUT')
    const { enabled } = route.request().postDataJSON()
    updates.push(enabled)
    server.enabled = enabled
    server.status = enabled ? 'connected' : 'disabled'
    server.tools = enabled ? [{ name: 'mcp__github__issue_read' }] : []
    return route.fulfill({ json: server })
  })
  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  const add = plugins.getByRole('button', { name: '添加自定义 MCP 服务器' })
  await expect(add).toHaveCSS('background-color', 'rgb(0, 0, 0)')
  await expect(add).toHaveCSS('color', 'rgb(255, 255, 255)')
  await expect(add.locator('svg.lucide-plus')).toBeVisible()
  await add.click()
  const dialog = page.getByRole('dialog', { name: '添加自定义 MCP 服务器' })
  await expectCompactDialog(dialog)
  await expect(dialog.getByRole('combobox', { name: '连接类型' })).toHaveAttribute('data-slot', 'select-trigger')
  const nameField = dialog.getByLabel('服务名称')
  await expect(nameField).toHaveAttribute('data-slot', 'input')
  await expect(dialog.getByRole('button', { name: '取消', exact: true })).toHaveAttribute('data-variant', 'secondary')
  const save = dialog.getByRole('button', { name: '保存', exact: true })
  await expect(save).toHaveAttribute('data-variant', 'default')

  const viewport = page.viewportSize()!
  await page.setViewportSize({ width: 390, height: 720 })
  await expect(dialog).toHaveCSS('padding', '16px')
  await page.setViewportSize(viewport)

  await nameField.fill(server.name)
  await dialog.getByLabel('服务地址').fill(server.url)
  await dialog.getByLabel('访问令牌', { exact: true }).fill('fake-mcp-token')
  await expect(dialog.getByLabel('访问令牌', { exact: true })).toHaveAttribute('type', 'password')
  await save.click()
  const detail = plugins.getByRole('article', { name: 'github' })
  const toggle = detail.getByRole('switch', { name: '启用 github' })
  await expect(toggle).toBeChecked()
  expect(updates).toEqual([])
  const more = detail.getByRole('button', { name: '更多操作' })
  await more.click()
  await expect(page.getByRole('menuitem')).toHaveText(['编辑', '删除'])
  await page.getByRole('menuitem', { name: '编辑' }).click()
  const editor = page.getByRole('dialog', { name: '编辑自定义 MCP 服务器' })
  await expectCompactDialog(editor)
  await expect(editor.getByLabel('访问令牌', { exact: true })).toHaveValue('')
  await editor.getByRole('button', { name: '取消' }).click()
  await expect(more).toBeFocused()
  const tools = detail.getByRole('button', { name: '工具（1）' })
  await tools.click()
  await expect(detail.getByText('mcp__github__issue_read')).toBeVisible()
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(tools).toHaveCount(0)
  expect(updates).toEqual([false])
})

test('官方插件先检查，授权失败后继续使用同一个登录按钮', async ({ mount, page }) => {
  let view = notion
  let authorizationAttempts = 0
  let cancelled = 0
  let finishCheck!: () => void
  const checking = new Promise<void>(resolve => { finishCheck = resolve })
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [] } }))
  await page.route(catalogPath + '/notion/install', async route => {
    await checking
    view = { ...notion, installation: { status: 'authorization_required', attemptId: 'a' } }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(catalogPath + '/notion/oauth', route => {
    authorizationAttempts++
    if (authorizationAttempts === 1) {
      view = { ...notion, installation: { status: 'failed', attemptId: 'a', failure: 'authorization', error: 'Authorization failed.' } }
      return route.fulfill({ status: 502, json: { error: 'Authorization failed.' } })
    }
    view = { ...notion, installation: { status: 'authorizing', attemptId: 'a' } }
    return route.fulfill({ json: { attemptId: 'a', authorizationUrl: 'https://example.test/authorize' } })
  })
  await page.route(catalogPath + '/notion/install/a', route => {
    expect(route.request().method()).toBe('DELETE')
    cancelled++
    view = notion
    return route.fulfill({ status: 204 })
  })
  await mount(<ChatPageHarness />)
  await page.evaluate(() => {
    document.documentElement.dataset.popupAttempts = '0'
    window.open = () => {
      document.documentElement.dataset.popupAttempts = String(Number(document.documentElement.dataset.popupAttempts) + 1)
      return null
    }
  })
  const plugins = await openPlugins(page)
  await plugins.getByRole('list', { name: '推荐', exact: true })
    .getByRole('button', { name: 'Notion', exact: true }).click()
  const install = plugins.getByRole('button', { name: '安装', exact: true })
  await install.click()
  await expect(install).toHaveAttribute('aria-busy', 'true')
  await expect(install).toBeDisabled()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-popup-attempts', '0')
  finishCheck()

  const dialog = page.getByRole('dialog', { name: '安装 Notion' })
  await expectCompactDialog(dialog)
  const login = dialog.getByRole('button', { name: '使用 Notion 登录', exact: true })
  await expect(login).toBeEnabled()
  expect(authorizationAttempts).toBe(0)
  await expect(page.locator('html')).toHaveAttribute('data-popup-attempts', '0')
  await login.click()
  await expect(dialog.getByRole('alert')).toBeVisible()
  await expect(plugins.getByRole('alert')).toHaveCount(0)
  await expect(login).toBeEnabled()
  await expect(dialog.getByRole('button', { name: '重新登录', exact: true })).toHaveCount(0)
  expect(authorizationAttempts).toBe(1)

  await login.click()
  const link = dialog.getByRole('link', { name: '打开授权页' })
  await expect(link).toHaveAttribute('href', 'https://example.test/authorize')
  await expect(link).toHaveAttribute('target', '_blank')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await dialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(link).toHaveCount(0)
  await expect(install).toBeEnabled()
  expect([authorizationAttempts, cancelled]).toEqual([2, 1])
})
