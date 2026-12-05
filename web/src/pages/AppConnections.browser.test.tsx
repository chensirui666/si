import { expect, test } from '@playwright/experimental-ct-react'
import type { Page } from '@playwright/test'
import type { AppConnectionView } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'

const appsPath = '**/api/app-connections'
const keyPath = '**/api/settings/composio'
const disconnected: AppConnectionView = { id: 'gmail', name: 'Gmail', status: 'disconnected', hasAccount: false, cleanupPending: false }

function authorizing(attemptId: string, expiresAt = Date.now() + 120_000): AppConnectionView {
  return { ...disconnected, status: 'connecting', attemptId, progress: { phase: 'authorizing', expiresAt } }
}

const applicationList = (page: Page) => page.getByRole('list', { name: '第三方应用连接', exact: true })

async function openAppDetail(page: Page, name: string) {
  await applicationList(page).getByRole('button', { name, exact: true }).click()
  return page.getByRole('article', { name, exact: true })
}

async function openCatalog(page: Page) {
  await page.getByRole('combobox', { name: '内容区', exact: true }).click()
  await page.getByRole('option', { name: '插件', exact: true }).click()
}

async function openGmail(page: Page) {
  await openCatalog(page)
  return openAppDetail(page, 'Gmail')
}

test.beforeEach(async ({ page }) => {
  await page.route('**/api/plugins', route => route.fulfill({ json: { plugins: [] } }))
  await page.route('**/api/mcp/servers', route => route.fulfill({ json: { servers: [] } }))
})

test('应用目录用加号打开详情，并在服务端确认后同步已绑定应用的开关', async ({ page, mount }) => {
  const slack: AppConnectionView = { ...disconnected, id: 'slack', name: 'Slack', status: 'enabled', hasAccount: true }
  let view = slack
  const writes: string[] = []
  let confirmDisable!: () => void
  let confirmEnable!: () => void
  const disabling = new Promise<void>(resolve => { confirmDisable = resolve })
  const enabling = new Promise<void>(resolve => { confirmEnable = resolve })
  page.on('request', request => {
    const path = new URL(request.url()).pathname
    if (request.method() !== 'GET' && path.startsWith('/api/app-connections/')) writes.push(path)
  })
  await page.route(appsPath, route => route.fulfill({ json: { apps: [disconnected, view] } }))
  await page.route(appsPath + '/slack/disable', async route => {
    await disabling
    view = { ...slack, status: 'disabled' }
    await route.fulfill({ json: { app: view } })
  })
  await page.route(appsPath + '/slack/connect', async route => {
    expect(route.request().postDataJSON()).toEqual({ attemptId: expect.any(String) })
    await enabling
    view = slack
    await route.fulfill({ json: { app: view } })
  })

  try {
    await mount(<ChatPageHarness />)
    await openCatalog(page)
    const list = applicationList(page)
    const gmailEntry = list.getByRole('button', { name: 'Gmail', exact: true })
    const add = gmailEntry.locator('svg.lucide-plus')
    await expect(add).toBeVisible()
    await expect(add).toHaveAttribute('aria-hidden', 'true')
    await expect(list.getByRole('switch', { name: '启用 Gmail', exact: true })).toHaveCount(0)
    await gmailEntry.click()
    const gmail = page.getByRole('article', { name: 'Gmail', exact: true })
    await expect(gmail.getByRole('button', { name: '连接', exact: true })).toBeEnabled()
    expect(writes).toEqual([])
    await gmail.getByRole('button', { name: '官方插件', exact: true }).click()

    const toggleName = { name: '启用 Slack', exact: true }
    const listToggle = list.getByRole('switch', toggleName)
    await expect(list.getByRole('button', { name: 'Slack', exact: true }).locator('svg.lucide-plus')).toHaveCount(0)
    await expect(listToggle).toBeChecked()
    await listToggle.click()
    await expect.poll(() => writes).toEqual(['/api/app-connections/slack/disable'])
    await expect(listToggle).toBeChecked()
    const detail = await openAppDetail(page, 'Slack')
    const detailToggle = detail.getByRole('switch', toggleName)
    await expect(detailToggle).toBeChecked()
    confirmDisable()
    await expect(detailToggle).not.toBeChecked()
    await detail.getByRole('button', { name: '官方插件', exact: true }).click()
    await expect(listToggle).not.toBeChecked()

    await listToggle.click()
    await expect.poll(() => writes).toEqual(['/api/app-connections/slack/disable', '/api/app-connections/slack/connect'])
    await expect(listToggle).not.toBeChecked()
    confirmEnable()
    await expect(listToggle).toBeChecked()
    await openAppDetail(page, 'Slack')
    await expect(detailToggle).toBeChecked()
  } finally {
    confirmDisable()
    confirmEnable()
  }
})

test('从列表重新启用需要授权时在详情提供原授权链接', async ({ page, mount }) => {
  let view: AppConnectionView = { ...disconnected, status: 'disabled', hasAccount: true }
  let attempts = 0
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/connect', route => {
    attempts++
    const { attemptId } = route.request().postDataJSON()
    view = { ...authorizing(attemptId), hasAccount: true }
    return route.fulfill({ json: { app: view, authorization: { attemptId, url: 'https://authorization.example/renew' } } })
  })

  await mount(<ChatPageHarness />)
  await page.getByRole('combobox', { name: '内容区', exact: true }).click()
  await page.getByRole('option', { name: '插件', exact: true }).click()
  const list = applicationList(page)
  const toggle = list.getByRole('switch', { name: '启用 Gmail', exact: true })
  await expect(toggle).not.toBeChecked()
  await toggle.click()

  const detail = page.getByRole('article', { name: 'Gmail', exact: true })
  await expect(detail.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', 'https://authorization.example/renew')
  await detail.getByRole('button', { name: '官方插件', exact: true }).click()
  await expect(list.getByRole('button', { name: 'Gmail', exact: true })).toBeFocused()
  await expect(toggle).toBeDisabled()
  await expect(toggle).not.toBeChecked()
  expect(attempts).toBe(1)
})

test('应用详情之间返回目录时保留 Gmail 正在等待的授权', async ({ page, mount }) => {
  const slack: AppConnectionView = { ...disconnected, id: 'slack', name: 'Slack', status: 'enabled', hasAccount: true }
  let view = disconnected
  const attempts: string[] = []
  const cancelled: string[] = []
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view, slack] } }))
  await page.route(appsPath + '/gmail/connect', route => {
    const { attemptId } = route.request().postDataJSON()
    attempts.push(attemptId)
    view = authorizing(attemptId)
    return route.fulfill({ json: { app: view, authorization: { attemptId, url: 'https://authorization.example/gmail' } } })
  })
  await page.route(appsPath + '/gmail/cancel', route => {
    cancelled.push(route.request().postDataJSON().attemptId)
    view = disconnected
    return route.fulfill({ json: { app: view } })
  })

  await mount(<ChatPageHarness />)
  await page.evaluate(() => { window.open = () => null })
  const gmail = await openGmail(page)
  expect(attempts).toEqual([])
  await gmail.getByRole('button', { name: '连接', exact: true }).click()
  const link = gmail.getByRole('link', { name: '打开授权页面' })
  await expect(link).toHaveAttribute('href', 'https://authorization.example/gmail')

  await gmail.getByRole('button', { name: '官方插件', exact: true }).click()
  const list = applicationList(page)
  await expect(list.getByRole('button', { name: 'Gmail', exact: true })).toBeFocused()
  await expect(list.getByRole('button')).toHaveCount(2)
  await expect(list.getByRole('switch', { name: '启用 Slack', exact: true })).toBeChecked()
  await expect(list.getByRole('button', { name: '连接', exact: true })).toHaveCount(0)
  await expect(list.getByRole('button', { name: '断开账号', exact: true })).toHaveCount(0)
  const slackDetail = await openAppDetail(page, 'Slack')
  await expect(slackDetail.getByRole('switch', { name: '启用 Slack', exact: true })).toBeChecked()
  await expect(slackDetail.getByRole('button', { name: '断开账号', exact: true })).toBeEnabled()
  await slackDetail.getByRole('button', { name: '官方插件', exact: true }).click()
  await openAppDetail(page, 'Gmail')

  await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
  await expect(link).toHaveAttribute('href', 'https://authorization.example/gmail')
  expect(attempts).toHaveLength(1)
  expect(cancelled).toEqual([])
  await gmail.getByRole('button', { name: '取消', exact: true }).click()
  await expect(gmail.getByRole('button', { name: '连接', exact: true })).toBeEnabled()
  expect(cancelled).toEqual(attempts)
})

test('Gmail 需要项目密钥时可直达配置，网页工具读取失败仍可保存', async ({ page, mount }) => {
  let stored = false
  let connections = 0
  await page.route(appsPath, route => route.fulfill({ json: { apps: [disconnected] } }))
  await page.route(appsPath + '/gmail/connect', route => {
    connections++
    return route.fulfill({ json: { app: { ...disconnected, error: 'configuration_required' } } })
  })
  await page.route('**/api/web/settings', route => route.fulfill({ status: 500, json: { error: 'fixture unavailable' } }))
  await page.route(keyPath, route => {
    if (route.request().method() === 'PUT') {
      expect(route.request().postDataJSON()).toEqual({ apiKey: 'placeholder-project-key' })
      stored = true
    }
    return route.fulfill({ json: { configured: stored } })
  })

  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  await gmail.getByRole('button', { name: '连接', exact: true }).click()
  await gmail.getByRole('button', { name: '配置 Composio', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(dialog.getByRole('button', { name: '配置', exact: true })).toHaveAttribute('aria-current', 'true')
  const card = dialog.getByRole('article', { name: 'Composio', exact: true })
  const key = card.getByLabel('项目 API Key', { exact: true })
  await expect(key).toHaveAttribute('type', 'password')
  await expect(key).toBeFocused()
  await key.fill('placeholder-project-key')
  await card.getByRole('button', { name: '保存', exact: true }).click()
  await expect(card.getByText('已配置', { exact: true })).toBeVisible()
  await expect(key).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(gmail.getByRole('button', { name: '连接', exact: true })).toBeEnabled()
  await expect(gmail.getByRole('button', { name: '配置 Composio', exact: true })).toBeFocused()
  expect(connections).toBe(1)
})

test('弹窗被拦截时提供授权链接，服务端工具就绪前保持连接按钮', async ({ page, mount }) => {
  let view = disconnected
  let checks = 0
  await page.route(appsPath, route => {
    checks++
    return route.fulfill({ json: { apps: [view] } })
  })
  await page.route(appsPath + '/gmail/connect', route => {
    const { attemptId } = route.request().postDataJSON()
    view = authorizing(attemptId)
    return route.fulfill({ json: { app: view, authorization: { attemptId, url: 'https://authorization.example/gmail' } } })
  })
  await page.route(appsPath + '/gmail/disable', route => {
    view = { ...disconnected, status: 'disabled', hasAccount: true }
    return route.fulfill({ json: { app: view } })
  })

  await mount(<ChatPageHarness />)
  await page.evaluate(() => { window.open = () => null })
  const gmail = await openGmail(page)
  const connect = gmail.getByRole('button', { name: '连接', exact: true })
  await connect.click()
  await expect(gmail.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', 'https://authorization.example/gmail')
  await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
  view = { ...view, hasAccount: true, progress: { phase: 'preparing' } }
  await expect.poll(() => checks).toBeGreaterThan(1)
  await expect(gmail.getByRole('button', { name: '正在准备工具…', exact: true })).toBeDisabled()
  const toggle = gmail.getByRole('switch', { name: '启用 Gmail', exact: true })
  await expect(toggle).toHaveCount(0)
  view = { ...disconnected, hasAccount: true, status: 'enabled' }
  await expect(toggle).toBeChecked()
  await expect(gmail.getByRole('link')).toHaveCount(0)
  await toggle.click()
  await expect(toggle).not.toBeChecked()
})

test('连接响应晚于取消时，旧授权链接不会再打开', async ({ page, mount }) => {
  let attempt = ''
  let cancelledAttempt = ''
  let finish!: () => void
  const hold = new Promise<void>(resolve => { finish = resolve })
  await page.route(appsPath, route => route.fulfill({ json: { apps: [disconnected] } }))
  await page.route(appsPath + '/gmail/connect', async route => {
    attempt = route.request().postDataJSON().attemptId
    await hold
    return route.fulfill({ json: {
      app: authorizing(attempt),
      authorization: { attemptId: attempt, url: 'https://authorization.example/late' },
    } })
  })
  await page.route(appsPath + '/gmail/cancel', route => {
    cancelledAttempt = route.request().postDataJSON().attemptId
    return route.fulfill({ json: { app: disconnected } })
  })

  try {
    await mount(<ChatPageHarness />)
    await page.evaluate(() => { window.open = () => null })
    const gmail = await openGmail(page)
    const connect = gmail.getByRole('button', { name: '连接', exact: true })
    await connect.click()
    await expect.poll(() => attempt).not.toBe('')
    await gmail.getByRole('button', { name: '取消', exact: true }).click()
    await expect.poll(() => cancelledAttempt).toBe(attempt)
    const late = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/gmail/connect'))
    finish()
    await late
    await expect(connect).toBeEnabled()
    await expect(gmail.getByRole('link')).toHaveCount(0)
  } finally { finish() }
})

test('换账号准备工具期间保留原有列表开关，取消后仍启用', async ({ page, mount }) => {
  const enabled: AppConnectionView & { enabled: boolean } = { ...disconnected, status: 'enabled', hasAccount: true, enabled: true }
  let view: AppConnectionView & { enabled: boolean } = enabled
  let attempt = ''
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/connect', route => {
    const input = route.request().postDataJSON()
    expect(input.replaceAccount).toBe(true)
    attempt = input.attemptId
    view = { ...authorizing(attempt), hasAccount: true, enabled: true }
    return route.fulfill({ json: { app: view, authorization: { attemptId: attempt, url: 'https://authorization.example/switch' } } })
  })
  await page.route(appsPath + '/gmail/cancel', route => {
    expect(route.request().postDataJSON()).toEqual({ attemptId: attempt })
    view = enabled
    return route.fulfill({ json: { app: view } })
  })

  await mount(<ChatPageHarness />)
  await page.evaluate(() => { window.open = () => null })
  const gmail = await openGmail(page)
  const toggle = gmail.getByRole('switch', { name: '启用 Gmail' })
  await expect(toggle).toBeChecked()
  await gmail.getByRole('button', { name: '换账号', exact: true }).click()
  await expect(gmail.getByRole('link', { name: '打开授权页面' })).toBeVisible()
  view = { ...view, progress: { phase: 'preparing' } }
  await expect(gmail.getByRole('button', { name: '正在准备工具…', exact: true })).toBeDisabled()
  const back = gmail.getByRole('button', { name: '官方插件', exact: true })
  const listToggle = applicationList(page).getByRole('switch', { name: '启用 Gmail', exact: true })
  await back.click()
  await expect(listToggle).toBeDisabled()
  await expect(listToggle).toBeChecked()

  await openAppDetail(page, 'Gmail')
  await gmail.getByRole('button', { name: '取消', exact: true }).click()
  await expect(toggle).toBeChecked()
  await expect(gmail.getByRole('link')).toHaveCount(0)
  await back.click()
  await expect(listToggle).toBeEnabled()
  await expect(listToggle).toBeChecked()
})

test('取消时服务端确认账号已切换，离开详情后仍能看到浮层', async ({ page, mount }) => {
  await page.clock.install()
  const attemptId = crypto.randomUUID()
  const enabled = { ...disconnected, status: 'enabled', hasAccount: true, enabled: true } as const
  let view: AppConnectionView = { ...enabled, status: 'connecting', attemptId, progress: { phase: 'preparing' } }
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/cancel', route => {
    expect(route.request().postDataJSON()).toEqual({ attemptId })
    view = enabled
    return route.fulfill({ json: { app: view, outcome: 'already_switched' } })
  })
  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  await gmail.getByRole('button', { name: '取消', exact: true }).click()
  const receipt = page.getByRole('status').filter({ hasText: '账号切换已完成。' })
  const toggle = gmail.getByRole('switch', { name: '启用 Gmail', exact: true })
  await expect(receipt).toBeVisible()
  await expect(gmail.getByRole('alert')).toHaveCount(0)
  await expect(toggle).toBeChecked()
  await gmail.getByRole('button', { name: '官方插件', exact: true }).click()
  await expect(receipt).toBeVisible()
  await page.clock.runFor(4100)
  await expect(receipt).toHaveCount(0)
})

test('停用应用回执丢失时只核对目录，服务端确认后更新开关', async ({ page, mount }) => {
  let view: AppConnectionView = { ...disconnected, status: 'enabled', hasAccount: true, enabled: true }
  let unreadable = false
  let writes = 0
  await page.route(appsPath, route => unreadable ? route.abort() : route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/disable', route => {
    writes++
    unreadable = true
    view = { ...view, status: 'disabled', enabled: false }
    return route.abort()
  })

  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  const toggle = gmail.getByRole('switch', { name: '启用 Gmail', exact: true })
  await toggle.click()
  const recheck = gmail.getByRole('button', { name: '重新核对', exact: true })
  await expect(recheck).toBeEnabled()
  await expect(toggle).toBeChecked()
  await expect(toggle).toBeDisabled()
  unreadable = false
  await recheck.click()
  await expect(toggle).not.toBeChecked()
  await expect(toggle).toBeEnabled()
  await expect(recheck).toHaveCount(0)
  expect(writes).toBe(1)
})

test('进入插件页时服务端已有授权进度，工具就绪后仍会同步应用开关', async ({ page, mount }) => {
  let view = authorizing(crypto.randomUUID())
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))

  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
  view = { ...disconnected, hasAccount: true, status: 'enabled' }
  await expect(gmail.getByRole('switch', { name: '启用 Gmail' })).toBeChecked()
})

test('授权倒计时按服务端的 120 秒截止时间计算，超时后可以重新连接', async ({ page, mount }) => {
  await page.clock.install()
  let view = disconnected
  let expiresAt = 0
  await page.route(appsPath, async route => {
    if (expiresAt && await page.evaluate(() => Date.now()) >= expiresAt) {
      view = { ...disconnected, error: 'authorization_expired' }
    }
    await route.fulfill({ json: { apps: [view] } })
  })
  await page.route(appsPath + '/gmail/connect', async route => {
    const { attemptId } = route.request().postDataJSON()
    expiresAt = await page.evaluate(() => Date.now()) + 120_000
    view = authorizing(attemptId, expiresAt)
    await route.fulfill({ json: { app: view, authorization: { attemptId, url: 'https://authorization.example/gmail' } } })
  })

  await mount(<ChatPageHarness />)
  await page.evaluate(() => { window.open = () => null })
  const gmail = await openGmail(page)
  const connect = gmail.getByRole('button', { name: '连接', exact: true })
  await connect.click()
  await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
  await expect(gmail.getByText(/^剩余 (119|120) 秒$/)).toBeVisible()
  await page.clock.fastForward(30_000)
  await expect(gmail.getByText(/^剩余 (89|90) 秒$/)).toBeVisible()
  await page.clock.fastForward(90_000)
  await expect(gmail.getByRole('alert')).toHaveText('授权已超时，请重新连接。')
  await expect(connect).toBeEnabled()
  await expect(gmail.getByRole('link', { name: '打开授权页面' })).toHaveCount(0)
})

test('从已在等待授权的详情页可以使用服务端尝试编号取消', async ({ page, mount }) => {
  const attemptId = crypto.randomUUID()
  let view = authorizing(attemptId)
  let cancelled: unknown
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/cancel', route => {
    cancelled = route.request().postDataJSON()
    view = disconnected
    return route.fulfill({ json: { app: view } })
  })
  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
  await gmail.getByRole('button', { name: '取消', exact: true }).click()
  await expect(gmail.getByRole('button', { name: '连接', exact: true })).toBeEnabled()
  expect(cancelled).toEqual({ attemptId })
})

test('停用先关闭开关，远端清理失败后才出现重试入口', async ({ page, mount }) => {
  const disabled: AppConnectionView = { ...disconnected, status: 'disabled', hasAccount: true }
  let view: AppConnectionView = { ...disabled, status: 'enabled' }
  let retries = 0
  await page.route(appsPath, route => route.fulfill({ json: { apps: [view] } }))
  await page.route(appsPath + '/gmail/disable', route => {
    view = { ...disabled, cleanupPending: true }
    return route.fulfill({ json: { app: view } })
  })
  await page.route(appsPath + '/gmail/connect', route => {
    view = { ...disabled, cleanupPending: true, error: 'cleanup_failed' }
    return route.fulfill({ json: { app: view } })
  })
  await page.route(appsPath + '/gmail/retry-cleanup', route => {
    retries++
    view = disabled
    return route.fulfill({ json: { app: view } })
  })

  await mount(<ChatPageHarness />)
  const gmail = await openGmail(page)
  const toggle = gmail.getByRole('switch', { name: '启用 Gmail' })
  await toggle.click()
  await expect(toggle).not.toBeChecked()
  await expect(gmail.getByRole('status')).toHaveText('正在清理远端会话…')
  await expect(gmail.getByRole('button', { name: '重试清理会话' })).toHaveCount(0)
  view = { ...view, error: 'cleanup_failed' }
  const cleanupError = gmail.getByRole('alert')
  const retry = gmail.getByRole('button', { name: '重试清理会话' })
  await expect(cleanupError).toHaveText('未确认远端会话已清理。')
  const reenable = page.waitForResponse(response => new URL(response.url()).pathname === '/api/app-connections/gmail/connect')
  await toggle.click()
  await reenable
  await expect(toggle).not.toBeChecked()
  await expect(cleanupError).toHaveText('未确认远端会话已清理。')
  await expect(retry).toBeEnabled()
  await retry.click()
  await expect(gmail.getByRole('alert')).toHaveCount(0)
  await expect(toggle).not.toBeChecked()
  expect(retries).toBe(1)
})
