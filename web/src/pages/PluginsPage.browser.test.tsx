import { test, expect } from '@playwright/experimental-ct-react'
import type { Locator, Page } from '@playwright/test'
import type { McpServerView, PluginView } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'

const catalogPath = '**/api/plugins'
const serverPath = '**/api/mcp/servers'
const source: PluginView['source'] = { kind: 'local', path: 'resources/plugins/vercel', revision: 'si-local-v1' }
const vercel: PluginView = {
  id: 'vercel', name: 'Vercel', description: '查看项目和部署。', source,
  available: true, installed: false, enabled: false, skills: [], mcp: [], connectors: [],
}
const vercelSkill = {
  id: 'vercel-skill', name: 'vercel-cli', description: 'Use the Vercel CLI', source: 'plugin' as const,
  pluginId: 'vercel', enabled: true, available: true,
}
const vercelComponent = { id: 'deployments', serverId: 'vercel-service', name: 'Vercel MCP' }

async function openPlugins(page: Page) {
  await page.getByRole('combobox', { name: '内容区', exact: true }).click()
  await page.getByRole('option', { name: '插件', exact: true }).click()
  return page.getByRole('region', { name: '插件', exact: true })
}

async function countAuthorizationPopups(page: Page) {
  await page.evaluate(() => {
    document.documentElement.dataset.popupAttempts = '0'
    window.open = () => {
      document.documentElement.dataset.popupAttempts = String(Number(document.documentElement.dataset.popupAttempts) + 1)
      return null
    }
  })
  return page.locator('html')
}

test('在个人 Skill 管理中查看同名文件和保存单项开关', async ({ page, mount }) => {
  const skills = [
    { id: 'one', name: 'review', description: 'Review one', source: 'user-si', enabled: true, available: true },
    { id: 'two', name: 'review', description: 'Review two', source: 'user-agents', enabled: true, available: true },
  ]
  const bodies: string[] = []
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [] } }))
  await page.route('**/api/skills/personal', route => route.fulfill({ json: { skills } }))
  await page.route('**/api/skills/two', route => {
    bodies.push('two')
    const examples = Array.from({ length: 36 }, (_, index) => `Review step ${index + 1}.`).join('\n\n')
    return route.fulfill({ json: { ...skills[1], body: `## Second review instructions\n\n${examples}\n\nReview end.` } })
  })
  await page.route('**/api/skills/two/enabled', route => {
    const { enabled } = route.request().postDataJSON()
    skills[1] = { ...skills[1], enabled, available: enabled }
    return route.fulfill({ json: skills[1] })
  })
  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: '插件设置', exact: true }).click()
  await plugins.getByRole('tab', { name: '个人 Skill', exact: true }).click()
  const list = plugins.getByRole('tabpanel', { name: '个人 Skill', exact: true })
  await expect(list.getByRole('button', { name: 'review', exact: true })).toHaveCount(2)
  const secondRow = list.getByRole('listitem').nth(1)
  const openSecond = secondRow.getByRole('button', { name: 'review', exact: true })
  await expect(openSecond).toHaveAccessibleDescription('~/.agents/skills · Review two')
  await expect(openSecond.getByRole('switch')).toHaveCount(0)
  await expect(secondRow.getByRole('switch')).toBeChecked()
  await openSecond.click()
  const detail = page.getByRole('dialog', { name: 'review', exact: true })
  await expect(detail.getByRole('heading', { name: 'Second review instructions' })).toBeVisible()
  await expect(detail.getByText('~/.agents/skills', { exact: true })).toBeVisible()
  await expect(detail.locator('svg.lucide-file-text')).toBeVisible()
  await expect(detail).toHaveCSS('width', '780px')
  const previewBody = detail.locator('.skill-preview-body')
  await expect.poll(() => previewBody.evaluate(body => body.scrollHeight > body.clientHeight)).toBe(true)
  await previewBody.evaluate(body => { body.scrollTop = body.scrollHeight })
  await expect(detail.getByText('Review end.', { exact: true })).toBeInViewport()
  await expect(detail.getByRole('heading', { name: 'review', exact: true })).toBeInViewport()
  await expect(detail.getByRole('switch')).toBeInViewport()

  const initialViewport = page.viewportSize()!
  await page.setViewportSize({ width: 390, height: 560 })
  await expect(detail).toHaveCSS('width', '358px')
  expect((await detail.boundingBox())?.height).toBeLessThanOrEqual(448)
  await expect(detail.getByRole('switch')).toBeInViewport()
  await page.setViewportSize(initialViewport)

  await detail.getByRole('switch').click()
  await expect(detail.getByRole('switch')).not.toBeChecked()
  await detail.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(openSecond).toBeFocused()
  await expect(list.getByRole('switch').first()).toBeChecked()
  await expect(list.getByRole('switch').nth(1)).not.toBeChecked()
  expect(bodies).toEqual(['two'])
})

test('Skill 使用已声明的图标，图标读取失效时使用所属插件图标', async ({ page, mount }) => {
  const originalId = 'a'.repeat(64)
  const missingId = 'b'.repeat(64)
  const version = '1'.repeat(64)
  const pluginPath = '/api/plugins/vercel/assets/logo'
  const pluginIcon = `${pluginPath}?v=${version}`
  const originalIcon = `/api/skills/${originalId}/icon?v=${version}`
  const missingIcon = `/api/skills/${missingId}/icon?v=${version}`
  const original = { ...vercelSkill, id: originalId, iconUrl: originalIcon }
  const missing = { ...vercelSkill, id: missingId, name: 'missing-artwork', iconUrl: missingIcon }
  const view = { ...vercel, installed: true, enabled: true, logoUrl: pluginIcon, skills: [original, missing] }
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC', 'base64')
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [] } }))
  await page.route(url => url.pathname === pluginPath
    || url.pathname === `/api/skills/${originalId}/icon`, route => route.fulfill({ contentType: 'image/png', body: png }))
  await page.route(url => url.pathname === `/api/skills/${missingId}/icon`, route => route.fulfill({ status: 404 }))
  await page.route(url => url.pathname === `/api/skills/${missingId}`, route => {
    return route.fulfill({ json: { ...missing, body: 'Preview of the Skill.' } })
  })
  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  const article = plugins.getByRole('article', { name: 'Vercel', exact: true })
  const originalRow = article.getByRole('button', { name: original.name, exact: true })
  const missingRow = article.getByRole('button', { name: missing.name, exact: true })
  await expect(originalRow).toHaveAccessibleDescription(original.description)
  await expect(originalRow.locator('img')).toHaveAttribute('src', originalIcon)
  await expect.poll(() => originalRow.locator('img').evaluate(img => (img as HTMLImageElement).naturalWidth)).toBe(1)
  await expect(missingRow.locator('img')).toHaveAttribute('src', pluginIcon)
  await missingRow.click()
  const preview = page.getByRole('dialog', { name: missing.name, exact: true })
  await expect(preview.getByText('Preview of the Skill.')).toBeVisible()
  await expect(preview.locator('img')).toHaveAttribute('src', pluginIcon)
})

test('安装回执丢失后在插件旁核对，只读取结果一次提交', async ({ page, mount }) => {
  let loseReadback = false
  let installed = false
  let installs = 0
  await page.route(catalogPath, route => loseReadback ? route.abort('connectionreset') : route.fulfill({
    json: { plugins: [{ ...vercel, installed, enabled: installed }] },
  }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [] } }))
  await page.route(catalogPath + '/vercel/install', route => {
    installs++
    installed = true
    loseReadback = true
    return route.abort('connectionreset')
  })
  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
  const install = detail.getByRole('button', { name: '安装', exact: true })
  await install.click()
  await expect(detail.getByText('暂时无法确认插件变更结果', { exact: true })).toBeVisible()
  await expect(detail.getByText('安装失败', { exact: true })).toHaveCount(0)
  await expect(install).toBeDisabled()
  const verify = detail.getByRole('button', { name: '重新核对', exact: true })
  await expect(verify).toBeEnabled()
  loseReadback = false
  await verify.click()
  await expect(detail.getByRole('switch', { name: '启用 Vercel', exact: true })).toBeChecked()
  await expect(verify).toHaveCount(0)
  expect(installs).toBe(1)
})

async function expectCompactDialog(dialog: Locator) {
  await expect(dialog).toHaveCSS('padding', '24px')
  await expect(dialog).toHaveCSS('border-radius', '24px')
  const close = dialog.getByRole('button', { name: '关闭', exact: true })
  await expect(close).toHaveAttribute('data-variant', 'ghost')
  await expect(close).toHaveCSS('position', 'absolute')
  await expect(close).toHaveCSS('top', '16px')
  await expect(close).toHaveCSS('right', '16px')
}

test('安装、更新、总开关和服务开关各自采用服务端状态', async ({ page, mount }) => {
  const server: McpServerView = {
    id: vercelComponent.serverId, pluginId: 'vercel', name: vercelComponent.name,
    url: 'https://mcp.vercel.com', authMode: 'oauth', hasCredential: true,
    transport: 'http', enabled: true, status: 'connected', tools: [{ name: 'list_deployments' }],
  }
  let view = vercel
  let installs = 0
  const pluginUpdates: boolean[] = []
  const serviceUpdates: boolean[] = []
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: view.installed ? [server] : [] } }))
  await page.route(catalogPath + '/vercel/install', route => {
    installs++
    view = installs === 1 ? { ...vercel, installation: { status: 'preparing' } }
      : { ...vercel, installed: true, enabled: true, package: { ...source, version: '1.0.0' },
          update: { status: 'failed', failure: 'install', error: 'Invalid replacement.' }, skills: [vercelSkill], mcp: [vercelComponent] }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(catalogPath + '/vercel/update', route => {
    view = { ...view, package: { ...source, version: '1.1.0' }, update: undefined }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(catalogPath + '/vercel/enabled', route => {
    expect(route.request().method()).toBe('PUT')
    const { enabled } = route.request().postDataJSON()
    pluginUpdates.push(enabled)
    view = { ...view, enabled, skills: [{ ...vercelSkill, available: enabled }] }
    return route.fulfill({ json: { plugin: view } })
  })
  await page.route(serverPath + '/vercel-service/enabled', route => {
    expect(route.request().method()).toBe('PUT')
    const { enabled } = route.request().postDataJSON()
    serviceUpdates.push(enabled)
    server.enabled = enabled
    server.status = enabled ? 'connected' : 'disabled'
    server.tools = enabled ? [{ name: 'list_deployments' }] : []
    return route.fulfill({ json: server })
  })
  await page.route(catalogPath + '/vercel', route => {
    expect(route.request().method()).toBe('DELETE')
    view = vercel
    return route.fulfill({ json: { removed: true } })
  })

  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  const entry = plugins.getByRole('button', { name: 'Vercel', exact: true })
  const catalogRow = plugins.getByRole('listitem').filter({
    has: page.getByRole('button', { name: 'Vercel', exact: true }),
  })
  const catalogToggle = catalogRow.getByRole('switch', { name: '启用 Vercel', exact: true })
  const plus = entry.locator('svg.lucide-plus')
  await expect(entry).toHaveCount(1)
  await expect(plus).toBeVisible()
  await expect(catalogToggle).toHaveCount(0)
  await entry.click()
  const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
  const install = detail.getByRole('button', { name: '安装', exact: true })
  const installed = page.getByRole('navigation', { name: '已安装' }).getByRole('button', { name: 'Vercel', exact: true })
  await install.click()
  await expect(install).toHaveAttribute('aria-busy', 'true')
  await expect(install.locator('.plugin-install-spinner')).toBeVisible()
  await expect(detail.getByText('正在安装…', { exact: true })).toHaveCount(0)
  view = { ...vercel, installation: { status: 'failed', failure: 'download', error: 'Fixture unavailable.' } }
  await expect(detail.getByRole('alert')).toContainText('下载失败')
  await plugins.getByRole('button', { name: '官方插件', exact: true }).click()
  await expect(catalogRow.getByRole('alert')).toContainText('下载失败')
  await entry.click()
  await expect(detail.getByRole('alert')).toContainText('下载失败')
  await expect(install).toBeEnabled()
  await expect(installed).toHaveCount(0)
  await install.click()
  await expect(installed).toBeVisible()
  await expect(detail.getByText('已安装', { exact: true })).toHaveCount(0)
  await plugins.getByRole('button', { name: '官方插件', exact: true }).click()
  await expect(plus).toHaveCount(0)
  await expect(catalogToggle).toBeChecked()
  await expect(entry.getByRole('switch')).toHaveCount(0)
  await catalogToggle.click()
  await expect(catalogToggle).not.toBeChecked()
  await expect(detail).toHaveCount(0)
  await catalogToggle.click()
  await expect(catalogToggle).toBeChecked()
  await expect(detail).toHaveCount(0)
  expect(pluginUpdates).toEqual([false, true])
  expect(serviceUpdates).toEqual([])
  await entry.click()
  await expect(detail.getByRole('heading', { level: 2 })).toHaveText(['MCP', 'Skill', '版本信息'])
  const skillToggle = detail.getByRole('switch', { name: '启用 vercel-cli', exact: true })
  await expect(skillToggle).toBeChecked()
  const pluginToggle = detail.getByRole('switch', { name: '启用 Vercel', exact: true })
  await pluginToggle.click()
  await expect(skillToggle).toBeDisabled()
  await expect(skillToggle).toBeChecked()
  await pluginToggle.click()
  await expect(skillToggle).toBeEnabled()
  await expect(detail.getByText('1.0.0', { exact: true })).toBeVisible()
  await detail.getByRole('button', { name: '更新', exact: true }).click()
  await expect(detail.getByText('1.1.0', { exact: true })).toBeVisible()

  await plugins.getByRole('button', { name: '官方插件', exact: true }).click()
  await plugins.getByRole('button', { name: '插件设置', exact: true }).click()
  const installedPanel = plugins.getByRole('tabpanel', { name: '插件', exact: true })
  const openInstalled = installedPanel.getByRole('button', { name: 'Vercel', exact: true })
  await expect(openInstalled).toHaveAccessibleDescription(vercel.description)
  await expect(openInstalled.getByRole('switch')).toHaveCount(0)
  await expect(installedPanel.getByRole('switch', { name: '启用 Vercel', exact: true })).toBeChecked()
  await openInstalled.click()
  const manage = detail.getByRole('button', { name: '管理 Vercel MCP', exact: true })
  const detailMcpToggle = detail.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
  const mcp = plugins.getByRole('tabpanel', { name: 'MCP', exact: true })
  await expect(manage.getByRole('switch')).toHaveCount(0)
  await expect(detailMcpToggle).toBeChecked()
  await detailMcpToggle.click()
  await expect(detailMcpToggle).not.toBeChecked()
  await expect(mcp).not.toBeVisible()
  expect(serviceUpdates).toEqual([false])
  await manage.click()
  const serviceLink = mcp.getByRole('list', { name: '来自插件' }).getByRole('button', { name: 'Vercel MCP', exact: true })
  const service = mcp.getByRole('article', { name: 'Vercel MCP', exact: true })
  await expect(serviceLink).toHaveCount(0)
  await expect(service.getByText('已连接', { exact: true })).toHaveCount(0)
  await expect(service.getByRole('switch')).not.toBeChecked()
  await expect(service.getByText('已停用', { exact: true })).toHaveCount(0)
  await mcp.getByRole('button', { name: '返回 MCP', exact: true }).click()
  await expect(service).toHaveCount(0)
  await expect(serviceLink).toHaveAccessibleDescription(/.+/)
  await expect(serviceLink.getByRole('switch')).toHaveCount(0)
  await expect(mcp.getByRole('list', { name: '来自插件' }).getByRole('switch', { name: '启用 Vercel MCP' })).not.toBeChecked()
  await installed.click()
  await expect(pluginToggle).toBeChecked()
  await expect(skillToggle).toBeChecked()
  await detail.getByRole('button', { name: '更多操作' }).click()
  await page.getByRole('menuitem', { name: '卸载' }).click()
  const uninstall = page.getByRole('dialog', { name: '卸载 Vercel？' }).getByRole('button', { name: '卸载' })
  await expect(uninstall).toHaveCSS('background-color', 'rgb(254, 226, 226)')
  await expect(uninstall).toHaveCSS('color', 'rgb(180, 35, 24)')
  await uninstall.click()
  await expect(installed).toHaveCount(0)
  await expect(install).toBeEnabled()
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
  await plugins.getByRole('button', { name: '插件设置', exact: true }).click()
  await plugins.getByRole('tab', { name: 'MCP', exact: true }).click()
  const add = plugins.getByRole('button', { name: '添加自定义 MCP 服务器' })
  await expect(add).toHaveCSS('background-color', 'rgb(26, 26, 26)')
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

test('安装后与开启服务共享连接卡片，授权失败后保留登录入口', async ({ mount, page }) => {
  const component = { ...vercelComponent }
  const server: McpServerView = {
    id: component.serverId, pluginId: 'vercel', name: component.name, url: 'https://mcp.vercel.com',
    transport: 'http', authMode: 'oauth', enabled: true, hasCredential: false, status: 'authorization_required', tools: [],
  }
  let view = vercel
  let attempts = 0
  let cancellations = 0
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: view.installed ? [server] : [] } }))
  await page.route(catalogPath + '/vercel/install', route => {
    view = { ...vercel, installed: true, enabled: true, skills: [vercelSkill], mcp: [component] }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await page.route(serverPath + '/vercel-service/oauth', route => {
    attempts++
    if (attempts === 1) return route.fulfill({ status: 502, json: { error: 'Fixture authorization failed.' } })
    server.status = 'authorizing'
    server.attemptId = 'a' + attempts
    return route.fulfill({ json: { attemptId: server.attemptId, authorizationUrl: 'https://example.test/authorize' } })
  })
  await page.route(/\/api\/mcp\/servers\/vercel-service\/oauth\/a[0-9]+$/, route => {
    expect(route.request().method()).toBe('DELETE')
    cancellations++
    server.status = 'authorization_required'
    delete server.attemptId
    return route.fulfill({ status: 204 })
  })
  await mount(<ChatPageHarness />)
  const popupCounter = await countAuthorizationPopups(page)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  await plugins.getByRole('button', { name: '安装', exact: true }).click()
  const connection = page.getByRole('dialog', { name: /连接 Vercel/i })
  const login = connection.getByRole('button', { name: '使用 Vercel 登录', exact: true })
  const link = connection.getByRole('link', { name: '打开授权页' })
  await expect(connection).toBeVisible()
  await expect(connection).toHaveAccessibleDescription('使用你的 Vercel 账户登录，即可连接此插件。')
  await expect(login).toBeEnabled()
  await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
  expect(attempts).toBe(0)

  await login.click()
  await expect(connection.getByRole('alert')).toBeVisible()
  await expect(login).toBeEnabled()
  expect(attempts).toBe(1)
  await login.click()
  await expect(link).toHaveAttribute('href', 'https://example.test/authorize')
  await expect(link).toHaveAttribute('rel', 'noopener noreferrer')
  await expect(connection.getByRole('status')).toHaveText('正在等待你完成授权…')
  await connection.getByRole('button', { name: '取消授权', exact: true }).click()
  await expect(link).toHaveCount(0)
  await expect(login).toBeEnabled()
  expect(cancellations).toBe(1)
  await page.keyboard.press('Escape')
  await expect(connection).toHaveCount(0)

  const installed = page.getByRole('navigation', { name: '已安装' }).getByRole('button', { name: 'Vercel', exact: true })
  await expect(installed).toBeVisible()
  await installed.click()
  const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
  await expect(detail.getByRole('button', { name: 'vercel-cli', exact: true })).toBeVisible()
  const detailMcpToggle = detail.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
  await expect(detailMcpToggle).not.toBeChecked()
  await detailMcpToggle.click()
  await expect(connection).toBeVisible()
  await expect(login).toBeEnabled()
  expect(attempts).toBe(2)
  await page.keyboard.press('Escape')
  await expect(connection).toHaveCount(0)
  await expect(detail).toBeVisible()
  await detail.getByRole('button', { name: '管理 Vercel MCP', exact: true }).click()
  const mcp = plugins.getByRole('tabpanel', { name: 'MCP', exact: true })
  const service = mcp.getByRole('article', { name: 'Vercel MCP', exact: true })
  await expect(service).toBeVisible()
  await mcp.getByRole('button', { name: '返回 MCP', exact: true }).click()
  const list = mcp.getByRole('list', { name: '来自插件', exact: true })
  const item = list.getByRole('listitem').filter({ has: page.getByRole('button', { name: 'Vercel MCP', exact: true }) })
  const openService = item.getByRole('button', { name: 'Vercel MCP', exact: true })
  const toggle = item.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
  await expect(openService).toHaveAccessibleDescription(/.+/)
  await expect(openService.getByRole('switch')).toHaveCount(0)
  await expect(item.getByText('需要登录', { exact: true })).toHaveCount(0)
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(connection).toBeVisible()
  await expect(login).toBeEnabled()
  expect(attempts).toBe(2)
  await login.click()
  await expect(link).toBeVisible()
  expect(attempts).toBe(3)
  await connection.getByRole('button', { name: '取消授权', exact: true }).click()
  await expect(login).toBeEnabled()
})

const checkedOAuthResults = [
  { status: 'connected', name: '沿用已有凭据并打开服务' },
  { status: 'authorization_required', name: '确认凭据失效后显示登录入口' },
  { status: 'connection_failed', name: '网络失败在服务页面提示' },
] as const

test('MCP 启用回执丢失，重读确认仍停用后在开关旁提示', async ({ mount, page }) => {
  const installed = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
  const server: McpServerView = {
    id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
    transport: 'http', authMode: 'oauth', enabled: false, hasCredential: true, status: 'disabled', tools: [],
  }
  let writes = 0
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [installed] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [server] } }))
  await page.route(serverPath + '/vercel-service/enabled', route => {
    writes++
    return route.abort('connectionreset')
  })

  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  const row = plugins.getByRole('listitem').filter({ has: page.getByRole('switch', { name: '启用 Vercel MCP', exact: true }) })
  const toggle = row.getByRole('switch')
  await toggle.click()
  await expect(row.getByRole('alert')).toHaveText('这个 MCP 服务仍处于停用状态')
  await expect(toggle).not.toBeChecked()
  await expect(toggle).toBeEnabled()
  expect(writes).toBe(1)
})

test('MCP 连接卡提交令牌的回执丢失时，仍采用重读确认的连接结果', async ({ mount, page }) => {
  const installed = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
  const server: McpServerView = {
    id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
    transport: 'http', authMode: 'token', enabled: true, hasCredential: false, status: 'authorization_required', tools: [],
  }
  let writes = 0
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [installed] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [server] } }))
  await page.route(serverPath + '/vercel-service/token', route => {
    writes++
    server.hasCredential = true
    server.status = 'connected'
    return route.abort('connectionreset')
  })
  await mount(<ChatPageHarness />)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  const toggle = plugins.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
  await toggle.click()
  const card = page.getByRole('dialog', { name: /连接 Vercel MCP/ })
  await card.getByLabel('访问令牌', { exact: true }).fill('fixture-token')
  await card.getByRole('button', { name: '连接', exact: true }).click()
  await card.getByRole('button', { name: '完成', exact: true }).click()
  await expect(toggle).toBeChecked()
  await expect(card).toHaveCount(0)
  expect(writes).toBe(1)
})

for (const result of checkedOAuthResults) {
  test(`从关闭开启 OAuth 服务时先检查连接，${result.name}`, async ({ mount, page }) => {
    const installed: PluginView = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
    const server: McpServerView = {
      id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
      transport: 'http', authMode: 'oauth', enabled: false, hasCredential: true, status: 'disabled', tools: [],
    }
    const updates: unknown[] = []
    let authorizations = 0
    const failure = 'Fixture service connection failed.'
    await page.route(catalogPath, route => route.fulfill({ json: { plugins: [installed] } }))
    await page.route(serverPath, route => route.fulfill({ json: { servers: [server] } }))
    await page.route(serverPath + '/vercel-service/enabled', route => {
      expect(route.request().method()).toBe('PUT')
      updates.push(route.request().postDataJSON())
      server.enabled = true
      server.status = 'connecting'
      return route.fulfill({ json: server })
    })
    await page.route(serverPath + '/vercel-service/oauth', route => {
      authorizations++
      server.status = 'authorizing'
      server.attemptId = 'authorize-retry'
      return route.fulfill({ json: { attemptId: server.attemptId, authorizationUrl: 'https://example.test/authorize' } })
    })

    await mount(<ChatPageHarness />)
    const popupCounter = await countAuthorizationPopups(page)
    const plugins = await openPlugins(page)
    await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
    const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
    const toggle = detail.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
    const connection = page.getByRole('dialog', { name: /连接 Vercel/i })
    await expect(toggle).not.toBeChecked()
    await toggle.click()
    await expect.poll(() => updates).toEqual([{ enabled: true }])
    await expect(toggle).toHaveAttribute('aria-busy', 'true')
    await expect(toggle).not.toBeChecked()
    await expect(connection).toHaveCount(0)
    await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
    expect(authorizations).toBe(0)

    server.status = result.status
    if (result.status === 'authorization_required') {
      await expect(connection).toBeVisible()
      await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
      expect(authorizations).toBe(0)
      await connection.getByRole('button', { name: '使用 Vercel 登录', exact: true }).click()
      await expect(connection.getByRole('link', { name: '打开授权页' })).toBeVisible()
      await expect(popupCounter).toHaveAttribute('data-popup-attempts', '1')
      expect(authorizations).toBe(1)
    } else if (result.status === 'connected') {
      await expect(toggle).toBeChecked()
      await expect(toggle).not.toHaveAttribute('aria-busy', 'true')
      await expect(connection).toHaveCount(0)
      await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
      expect(authorizations).toBe(0)
    } else {
      server.error = failure
      await expect(detail.getByRole('alert').filter({ hasText: failure })).toBeVisible()
      await expect(toggle).not.toBeChecked()
      await expect(toggle).not.toHaveAttribute('aria-busy', 'true')
      await expect(connection).toHaveCount(0)
      await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
      expect(authorizations).toBe(0)
    }
  })
}

test('插件已安装但服务网络连接失败时显示反馈，无需重新登录', async ({ mount, page }) => {
  let view = vercel
  const failure = 'Fixture service connection failed during setup.'
  const server: McpServerView = {
    id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
    transport: 'http', authMode: 'oauth', enabled: true, hasCredential: true, status: 'connection_failed', error: failure, tools: [],
  }
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [view] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: view.installed ? [server] : [] } }))
  await page.route(catalogPath + '/vercel/install', route => {
    view = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
    return route.fulfill({ status: 202, json: { plugin: view } })
  })
  await mount(<ChatPageHarness />)
  const popupCounter = await countAuthorizationPopups(page)
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  await plugins.getByRole('button', { name: '安装', exact: true }).click()
  const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
  await expect(detail.getByRole('alert').filter({ hasText: failure })).toBeVisible()
  await expect(page.getByRole('dialog', { name: /连接 Vercel/i })).toHaveCount(0)
  await expect(page.getByRole('navigation', { name: '已安装' }).getByRole('button', { name: 'Vercel', exact: true })).toBeVisible()
  await expect(popupCounter).toHaveAttribute('data-popup-attempts', '0')
})

async function refreshAfterReconnect(page: Page) {
  await page.evaluate(() => {
    for (const connection of ['disconnected', 'ready']) {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: { connection, snapshot: null, slow: false, error: null } }))
    }
  })
}

const authorizedConnectionResults = [
  { status: 'connected', name: '工具就绪后开启开关' },
  { status: 'connection_failed', name: '工具读取失败时在服务行提示' },
] as const

for (const result of authorizedConnectionResults) {
  test(`匹配的授权成功会关闭连接卡片，${result.name}`, async ({ mount, page }) => {
    const installed: PluginView = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
    const server: McpServerView = {
      id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
      transport: 'http', authMode: 'oauth', enabled: true, hasCredential: false, status: 'authorization_required', tools: [],
    }
    const previousResult = { attemptId: 'older-attempt', status: 'succeeded' as const }
    const currentResult = { attemptId: 'current-attempt', status: 'succeeded' as const }
    const authorizationResults: Array<typeof currentResult> = []
    const authorizationUrl = 'https://example.test/authorize'
    let cancellations = 0
    await page.route(catalogPath, route => route.fulfill({ json: { plugins: [installed] } }))
    await page.route(serverPath, route => route.fulfill({ json: { servers: [{ ...server, authorizationResults }] } }))
    await page.route(serverPath + '/vercel-service/oauth', route => {
      expect(route.request().method()).toBe('POST')
      server.status = 'authorizing'
      server.attemptId = currentResult.attemptId
      authorizationResults.push(previousResult)
      return route.fulfill({ json: { attemptId: currentResult.attemptId, authorizationUrl } })
    })
    await page.route(serverPath + '/vercel-service/oauth/current-attempt', route => {
      expect(route.request().method()).toBe('DELETE')
      cancellations++
      return route.fulfill({ status: 204 })
    })

    await mount(<ChatPageHarness />)
    const popupCounter = await countAuthorizationPopups(page)
    const plugins = await openPlugins(page)
    await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
    const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
    const toggle = detail.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
    const connection = page.getByRole('dialog', { name: /连接 Vercel/i })
    await toggle.click()
    await connection.getByRole('button', { name: '使用 Vercel 登录', exact: true }).click()
    await expect(connection.getByRole('link', { name: '打开授权页' })).toHaveAttribute('href', authorizationUrl)
    await expect(connection).toBeVisible()

    authorizationResults.push(currentResult)
    server.hasCredential = true
    server.status = 'connecting'
    delete server.attemptId
    await refreshAfterReconnect(page)
    await expect(connection).toHaveCount(0)
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-busy', 'true')
    await expect(toggle.locator('..').locator('.plugin-install-spinner')).toBeVisible()
    await expect(toggle).not.toBeChecked()
    await expect(page.getByText('正在连接…', { exact: true })).not.toBeVisible()

    server.status = result.status
    const toolError = 'Fixture MCP tool discovery failed after authorization.'
    if (result.status === 'connected') server.tools = [{ name: 'mcp__vercel__deployments' }]
    else server.error = toolError
    await refreshAfterReconnect(page)
    if (result.status === 'connected') await expect(toggle).toBeChecked()
    else {
      await expect(detail.getByRole('alert').filter({ hasText: toolError })).toBeVisible()
      await expect(toggle).not.toBeChecked()
    }
    await expect(toggle).not.toHaveAttribute('aria-busy', 'true')
    await expect(connection).toHaveCount(0)
    await expect(popupCounter).toHaveAttribute('data-popup-attempts', '1')
    expect(cancellations).toBe(0)
  })
}

test('静默刷新在登录响应之前授权成功时，不打开外部授权页', async ({ mount, page }) => {
  const installed: PluginView = { ...vercel, installed: true, enabled: true, mcp: [vercelComponent] }
  const server: McpServerView = {
    id: vercelComponent.serverId, pluginId: vercel.id, name: vercelComponent.name, url: 'https://mcp.vercel.com',
    transport: 'http', authMode: 'oauth', enabled: true, hasCredential: false, status: 'authorization_required', tools: [],
  }
  const result = { attemptId: 'quiet-attempt', status: 'succeeded' as const }
  const authorizationResults: Array<typeof result> = []
  let startRequested = false
  let finishStart!: () => void
  const pendingStart = new Promise<void>(resolve => { finishStart = resolve })
  await page.route(catalogPath, route => route.fulfill({ json: { plugins: [installed] } }))
  await page.route(serverPath, route => route.fulfill({ json: { servers: [{ ...server, authorizationResults }] } }))
  await page.route(serverPath + '/vercel-service/oauth', async route => {
    startRequested = true
    await pendingStart
    await route.fulfill({ json: { attemptId: result.attemptId } })
  })

  await mount(<ChatPageHarness />)
  await page.evaluate(() => {
    const markers = document.documentElement.dataset
    window.open = url => {
      markers.popupOpened = String(url)
      return {
        closed: false,
        close() { markers.popupClosed = 'true' },
        location: { replace(destination: string) { markers.popupNavigated = destination } },
      } as unknown as Window
    }
  })
  const plugins = await openPlugins(page)
  await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
  const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
  const toggle = detail.getByRole('switch', { name: '启用 Vercel MCP', exact: true })
  const connection = page.getByRole('dialog', { name: /连接 Vercel/i })
  await toggle.click()
  await connection.getByRole('button', { name: '使用 Vercel 登录', exact: true }).click()
  try {
    await expect.poll(() => startRequested).toBe(true)
    authorizationResults.push(result)
    server.hasCredential = true
    server.status = 'connecting'
    const [response] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname === '/api/mcp/servers'),
      refreshAfterReconnect(page),
    ])
    expect((await response.json()).servers[0].authorizationResults).toEqual([result])
  } finally {
    finishStart()
  }
  await expect(connection).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-popup-opened', 'about:blank')
  await expect(page.locator('html')).toHaveAttribute('data-popup-closed', 'true')
  await expect(page.locator('html')).not.toHaveAttribute('data-popup-navigated', /.+/)
  await expect(toggle).toHaveAttribute('aria-busy', 'true')
  await expect(toggle).not.toBeChecked()

  server.status = 'connected'
  await refreshAfterReconnect(page)
  await expect(toggle).toBeChecked()
  await expect(toggle).not.toHaveAttribute('aria-busy', 'true')
  await expect(connection).toHaveCount(0)
})
