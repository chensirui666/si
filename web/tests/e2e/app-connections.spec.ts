import { randomUUID } from 'node:crypto'
import type { Locator } from '@playwright/test'
import { composioFixture, gate } from '../../../packages/server/test/composio-fixture'
import { expect, test, type Page } from './chinese-fixture'
import { declaredToolNames, mcpTestServer, observeMcpModelRequests, openMcpSettings, openPluginCatalog,
  returnToChat, runMcpTask, setupMcpChat, type McpModelRequest } from './mcp-test-utils'
import { authorize, openSession } from './test-utils'

const gmailRead = 'mcp__Gmail__GMAIL_FETCH_EMAILS'
const gmailSend = 'mcp__Gmail__GMAIL_SEND_EMAIL'
const slackRead = 'mcp__Slack__SLACK_FETCH_HISTORY'
const builtIns = [
  ['gmail', 'Gmail'], ['slack', 'Slack'], ['discord', 'Discord'], ['googlephotos', 'Google Photos'],
  ['youtube', 'YouTube'], ['googlesheets', 'Google Sheets'], ['googledrive', 'Google Drive'],
  ['googlecalendar', 'Google Calendar'], ['linkedin', 'LinkedIn'], ['elevenlabs', 'ElevenLabs'], ['reddit', 'Reddit'],
] as const
const appsPath = '/api/app-connections'
const keyPath = '/api/settings/composio'

function mockModel() {
  return observeMcpModelRequests(async (_url, init) => {
    if (String(init?.body).includes('你是会话标题生成器。')) return new Response('', { status: 400 })
    const request = JSON.parse(String(init?.body)) as McpModelRequest
    const messages = request.messages
    const last = messages.at(-1)
    const prompt = messages.slice().reverse().find(message => message.role === 'user')?.content ?? ''
    const label = prompt.match(/fixture-(\w+-\d+)/)?.[1] ?? 'read-0'
    const name = label.startsWith('send') ? gmailSend : label.startsWith('slack') ? slackRead : gmailRead
    const tool = (id: string, name: string, args: object) => ({
      tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    })
    const delta = last?.role === 'user' && !declaredToolNames(request).includes(name)
      ? tool('search-' + label, 'tool_search', { query: name === slackRead ? 'Slack' : 'Gmail' })
      : last?.role === 'user' || last?.tool_call_id === 'search-' + label
        ? tool('call-' + label, name, { subject: label })
        : { content: '工具回执 ' + last?.content }
    const chunk = { id: 'fixture', model: 'deepseek-flash', created: 1,
      choices: [{ index: 0, delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n',
      { headers: { 'content-type': 'text/event-stream' } })
  })
}

async function expectLogoFits(image: Locator, tileSelector: string) {
  await expect.poll(() => image.evaluate((element: HTMLImageElement) => element.naturalWidth)).toBeGreaterThan(0)
  const layout = await image.evaluate((element: HTMLImageElement, selector) => {
    const tile = element.closest(selector)!.getBoundingClientRect()
    const logo = element.getBoundingClientRect()
    return {
      source: element.getAttribute('src'),
      size: [logo.width, logo.height],
      tile: [tile.width, tile.height],
      fits: logo.width > 0 && logo.height > 0 &&
        logo.top >= tile.top - 0.5 && logo.right <= tile.right + 0.5 &&
        logo.bottom <= tile.bottom + 0.5 && logo.left >= tile.left - 0.5,
      objectFit: getComputedStyle(element).objectFit,
    }
  }, tileSelector)
  expect(layout, `${layout.source}: ${layout.size.join('×')}px inside ${layout.tile.join('×')}px`).toMatchObject({ fits: true, objectFit: 'contain' })
}

async function post(page: Page, path: string, data: object, method = 'POST') {
  const url = new URL(path, page.url())
  const response = await page.request.fetch(url.href, { method, data, headers: { origin: url.origin } })
  expect(response.ok()).toBe(true)
  return response.json()
}

async function status(page: Page, id: string) {
  const response = await page.request.get(new URL(appsPath, page.url()).href)
  expect(response.ok()).toBe(true)
  return (await response.json()).apps.find((app: { id: string }) => app.id === id)
}

async function authorizeFixture(page: Page, fixture: ReturnType<typeof composioFixture>, id: string, replaceAccount = false) {
  const response = await post(page, appsPath + '/' + id + '/connect',
    { attemptId: randomUUID(), ...(replaceAccount && { replaceAccount: true }) })
  expect(response.authorization?.url).toBeTruthy()
  const account = fixture.links.at(-1)!
  account.active = true
  await expect.poll(() => status(page, id)).toMatchObject({ status: 'enabled', hasAccount: true })
  return account
}

test('01–04, 07–08, 10, 16: real browser settings, authorization, discovery and chat result pairing', async ({ page, context }) => {
  const fixture = composioFixture()
  const model = mockModel()
  const listing = gate()
  fixture.toolLists.set('gmail', listing)
  const backend = await mcpTestServer({ appConnections: fixture.options, modelOptions: { fetch: model.fetch } })
  try {
    const observed = await setupMcpChat(page, backend.authUrl, 'fixture-model-key')
    const catalogWrites: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() !== 'GET' && (path.startsWith(appsPath) || path.startsWith('/api/plugins'))) {
        catalogWrites.push(request.method() + ' ' + path)
      }
    })
    const plugins = await openPluginCatalog(page)
    const apps = plugins.getByRole('list', { name: '第三方应用连接', exact: true })
    await expect(apps.getByRole('button')).toHaveCount(builtIns.length)
    await expect(apps.getByRole('switch')).toHaveCount(0)
    const desktop = { width: 1280, height: 800 }
    for (const viewport of [desktop, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport)
      for (const [id, name] of builtIns) {
        const icon = apps.getByRole('button', { name, exact: true }).locator('img')
        await expect(icon).toHaveAttribute('src', '/app-icons/' + id + '.svg')
        await expectLogoFits(icon, '.plugin-row-icon')
      }
      for (const [id, name] of [['gmail', 'Gmail'], ['elevenlabs', 'ElevenLabs']]) {
        const entry = apps.getByRole('button', { name, exact: true })
        await entry.click()
        const detail = plugins.getByRole('article', { name, exact: true })
        await expect(detail.getByRole('heading', { name, exact: true })).toBeVisible()
        const icon = detail.locator('img')
        await expect(icon).toHaveAttribute('src', '/app-icons/' + id + '.svg')
        await expectLogoFits(icon, '.plugin-icon')
        await expect(apps).toBeHidden()
        await detail.getByRole('button', { name: '官方插件', exact: true }).click()
        await expect(entry).toBeFocused()
      }
    }
    await page.setViewportSize(desktop)
    await apps.getByRole('button', { name: 'Gmail', exact: true }).click()
    const gmail = plugins.getByRole('article', { name: 'Gmail', exact: true })
    expect(catalogWrites).toEqual([])
    expect(fixture.keys).toEqual([])
    const connect = gmail.getByRole('button', { name: '连接', exact: true })
    await connect.click()
    expect(fixture.links).toHaveLength(0)
    await gmail.getByRole('button', { name: '配置 Composio', exact: true }).click()
    const card = page.getByRole('article', { name: 'Composio', exact: true })
    const key = card.getByLabel('项目 API Key', { exact: true })
    await key.fill('fixture-key')
    await card.getByRole('button', { name: '保存', exact: true }).click()
    await expect(key).toHaveValue('')
    await expect(card.getByText('已配置', { exact: true })).toBeVisible()
    expect(fixture.keys).toEqual([])
    expect(await (await page.request.get(new URL(keyPath, backend.url).href)).json()).toEqual({ configured: true })
    await page.keyboard.press('Escape')

    await context.route(url => url.origin === 'https://connect.composio.dev' && url.pathname.startsWith('/fixture-'), route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><button onclick="window.close()">模拟完成后返回 SI</button>',
    }))
    const popupArrival = context.waitForEvent('page')
    const connected = page.waitForResponse(response => new URL(response.url()).pathname === appsPath + '/gmail/connect')
    await connect.click()
    const popup = await popupArrival
    const response = await (await connected).json()
    expect(response.authorization?.url).toContain('https://connect.composio.dev/')
    await expect(popup).toHaveURL(response.authorization.url)
    await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
    await expect(gmail.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', response.authorization.url)
    await popup.getByRole('button', { name: '模拟完成后返回 SI' }).click({ timeout: 5_000 })
    fixture.links[0]!.active = true
    await expect.poll(() => status(page, 'gmail')).toMatchObject({ status: 'connecting', hasAccount: true, progress: { phase: 'preparing' } })
    await expect.poll(() => fixture.requests.some(request => request.method === 'tools/list')).toBe(true)
    await expect(gmail.getByRole('button', { name: '正在准备工具…', exact: true })).toBeDisabled()
    await expect(gmail.getByText(/剩余 \d+ 秒/)).toHaveCount(0)
    listing.release()
    await expect(gmail.getByRole('switch', { name: '启用 Gmail', exact: true })).toBeChecked()

    const mcp = await openMcpSettings(page)
    await expect(mcp.getByRole('tabpanel', { name: 'MCP', exact: true }).getByText('Gmail', { exact: true })).toHaveCount(0)
    const hidden = await page.request.put(new URL('/api/mcp/servers/app-gmail/enabled', backend.url).href,
      { data: { enabled: false }, headers: { origin: backend.url } })
    expect(hidden.status()).toBe(404)
    await returnToChat(page)

    const read = await runMcpTask(page, observed, 'fixture-read-1 查询合成邮件', gmailRead)
    expect(read.call.id).toBe('call-read-1')
    expect(read.resultText).toContain(fixture.links[0]!.id)
    expect(read.answerText).toContain(fixture.links[0]!.id)
    const discovered = new Set(model.requests.flatMap(declaredToolNames))
    for (const tool of [gmailRead, gmailSend, 'mcp__Gmail__GMAIL_ARCHIVE_EMAIL', 'mcp__Gmail__GMAIL_NEW_ACTION']) expect(discovered.has(tool)).toBe(true)
    const sent = await runMcpTask(page, observed, 'fixture-send-2 发送合成邮件', gmailSend)
    expect(sent.resultText).toContain(fixture.links[0]!.id)

    const explicitFailure = gate<object | 'lost'>()
    explicitFailure.release({ isError: true, content: [{ type: 'text', text: 'private upstream failure' }] })
    fixture.replies.set('GMAIL_SEND_EMAIL', explicitFailure)
    const failed = await runMcpTask(page, observed, 'fixture-send-3 受控拒绝', gmailSend, 'error')
    expect(failed.resultText).toContain('工具调用失败')
    expect(failed.resultText).not.toContain('private upstream')
    expect(await status(page, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
    await runMcpTask(page, observed, 'fixture-read-4 读取仍可用', gmailRead)

    await post(page, keyPath, { apiKey: 'invalid-fixture-key' }, 'PUT')
    const requestCount = fixture.requests.length
    const rejected = await runMcpTask(page, observed, 'fixture-read-5 密钥已换代', gmailRead, 'error')
    expect(rejected.resultText).toContain('工具调用失败')
    expect(fixture.requests).toHaveLength(requestCount)
    expect(await status(page, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
    await post(page, keyPath, { apiKey: 'rotated-fixture-key' }, 'PUT')
    await runMcpTask(page, observed, 'fixture-read-6 同项目密钥恢复', gmailRead)
    expect(fixture.links).toHaveLength(1)
    expect(fixture.created).toHaveLength(1)
    expect(fixture.requests.at(-1)?.key).toBe('rotated-fixture-key')

    const lost = gate<object | 'lost'>()
    lost.release('lost')
    fixture.replies.set('GMAIL_SEND_EMAIL', lost)
    const unknown = await runMcpTask(page, observed, 'fixture-send-7 发送主题未知回执', gmailSend, 'error')
    expect(unknown.call.id).toBe('call-send-7')
    expect(unknown.resultText).toContain('工具调用结果未知')
    expect(await status(page, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
    await runMcpTask(page, observed, 'fixture-read-8 恢复读信', gmailRead)
    expect(fixture.requests.filter(request => request.tool === 'GMAIL_SEND_EMAIL'
      && (request.arguments as { subject: string }).subject === 'send-7')).toHaveLength(1)
  } finally {
    listing.release()
    await backend.close()
  }
})

test('跨站隔离误报授权弹窗关闭时立即核对，并保留原期限及授权入口', async ({ page, context }) => {
  const fixture = composioFixture()
  const confirmation = gate()
  const backend = await mcpTestServer({ appConnections: { ...fixture.options, pollMs: 15_000 } })
  try {
    await authorize(page, backend.authUrl)
    await post(page, keyPath, { apiKey: 'fixture-key' }, 'PUT')
    const plugins = await openPluginCatalog(page)
    await plugins.getByRole('list', { name: '第三方应用连接', exact: true }).getByRole('button', { name: 'Gmail', exact: true }).click()
    const gmail = plugins.getByRole('article', { name: 'Gmail', exact: true })
    await context.route(url => url.origin === 'https://connect.composio.dev' && url.pathname.startsWith('/fixture-'), route => {
      return route.fulfill({
        contentType: 'text/html; charset=utf-8', headers: { 'cross-origin-opener-policy': 'same-origin' },
        body: '<!doctype html><title>模拟授权仍打开</title>',
      })
    })
    fixture.heldChecks.set('ca_gmail_1', confirmation)
    const closePath = appsPath + '/gmail/authorization-closed'
    const closed = page.waitForResponse(response => new URL(response.url()).pathname === closePath && response.request().method() === 'POST')
    const popupArrival = context.waitForEvent('page')
    const started = page.waitForResponse(response => new URL(response.url()).pathname === appsPath + '/gmail/connect')
    await gmail.getByRole('button', { name: '连接', exact: true }).click()
    const popup = await popupArrival
    const result = await (await started).json()
    await expect(popup).toHaveURL(result.authorization.url)
    await page.bringToFront()

    expect((await closed).request().postDataJSON()).toEqual({ attemptId: result.authorization.attemptId })
    expect(popup.isClosed()).toBe(false)
    await expect.poll(() => fixture.activeChecks).toEqual(['ca_gmail_1'])
    expect(await status(page, 'gmail')).toEqual(result.app)
    await expect(gmail.getByRole('button', { name: '等待授权', exact: true })).toBeDisabled()
    await expect(gmail.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', result.authorization.url)
    await expect(gmail.getByText(/^剩余 11[0-5] 秒$/)).toBeVisible({ timeout: 8_000 })
    expect(await status(page, 'gmail')).toEqual(result.app)
    expect(popup.isClosed()).toBe(false)
    fixture.links[0]!.active = true
    confirmation.release()
    await expect(gmail.getByRole('switch', { name: '启用 Gmail', exact: true })).toBeChecked()
  } finally {
    confirmation.release()
    await backend.close()
  }
})

for (const failure of [false, true]) {
  test(`刷新后继续同步 Gmail 撤权${failure ? '失败和重试' : '成功'}`, async ({ page }) => {
    const fixture = composioFixture()
    const deletion = gate()
    const backend = await mcpTestServer({ appConnections: fixture.options })
    try {
      await authorize(page, backend.authUrl)
      await post(page, keyPath, { apiKey: 'fixture-key' }, 'PUT')
      const account = await authorizeFixture(page, fixture, 'gmail')
      const session = fixture.created.at(-1)!
      fixture.deletionGates.set(session.id, deletion)
      fixture.failRevoke(failure)
      const openGmail = async () => {
        const plugins = await openPluginCatalog(page)
        await plugins.getByRole('list', { name: '第三方应用连接', exact: true }).getByRole('button', { name: 'Gmail', exact: true }).click()
        return plugins.getByRole('article', { name: 'Gmail', exact: true })
      }
      const gmail = await openGmail()
      await gmail.getByRole('button', { name: '断开账号', exact: true }).click()
      await expect.poll(() => status(page, 'gmail')).toMatchObject({ status: 'disconnect_pending', enabled: false })
      await page.reload()
      await openGmail()
      await expect(gmail.getByRole('status')).toHaveText('正在断开账号…')
      const retry = gmail.getByRole('button', { name: '重试断开', exact: true })
      await expect(retry).toHaveCount(0)
      deletion.release()

      if (failure) {
        await expect(gmail.getByRole('alert')).toHaveText('远端撤权未确认。')
        await expect(gmail.getByRole('status')).toHaveCount(0)
        expect(fixture.revoked).toEqual([account.id])
        fixture.failRevoke(false)
        await retry.click()
      }
      await expect(gmail.getByRole('button', { name: '连接', exact: true })).toBeEnabled()
      expect(fixture.revoked).toEqual(failure ? [account.id, account.id] : [account.id])
    } finally {
      deletion.release()
      await backend.close()
    }
  })
}

test('准备新邮箱的工具时取消换号，列表和详情保留原开关，聊天与重启后均读取原邮箱', async ({ page, context }) => {
  const fixture = composioFixture()
  const model = mockModel()
  const listing = gate()
  const backend = await mcpTestServer({ appConnections: fixture.options, modelOptions: { fetch: model.fetch } })
  try {
    const observed = await setupMcpChat(page, backend.authUrl, 'fixture-model-key')
    const sessionId = observed.snapshots.at(-1)!.sessionId
    await post(page, keyPath, { apiKey: 'fixture-key' }, 'PUT')
    const original = await authorizeFixture(page, fixture, 'gmail')
    const originalSession = fixture.created[0]!
    const plugins = await openPluginCatalog(page)
    const apps = plugins.getByRole('list', { name: '第三方应用连接', exact: true })
    await apps.getByRole('button', { name: 'Gmail', exact: true }).click()
    const gmail = plugins.getByRole('article', { name: 'Gmail', exact: true })
    const gmailSwitch = { name: '启用 Gmail', exact: true }
    await expect(gmail.getByRole('switch', gmailSwitch)).toBeChecked()

    fixture.toolLists.set('gmail', listing)
    await context.route(url => url.origin === 'https://connect.composio.dev' && url.pathname.startsWith('/fixture-'), route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><title>换号授权</title>',
    }))
    const popupOpened = context.waitForEvent('page')
    const connect = page.waitForResponse(response => new URL(response.url()).pathname === appsPath + '/gmail/connect')
    await gmail.getByRole('button', { name: '换账号', exact: true }).click()
    const popup = await popupOpened
    const { authorization } = await (await connect).json()
    await expect(popup).toHaveURL(authorization.url)
    const replacement = fixture.links.at(-1)!
    expect(replacement.id).not.toBe(original.id)
    replacement.active = true
    await expect(gmail.getByRole('button', { name: '正在准备工具…', exact: true })).toBeDisabled()
    await expect.poll(() => {
      const session = fixture.created.find(item => item.account === replacement.id)
      return fixture.requests.some(request => request.id === session?.id && request.method === 'tools/list')
    }).toBe(true)

    const cancel = page.waitForResponse(response => new URL(response.url()).pathname === appsPath + '/gmail/cancel')
    await gmail.getByRole('button', { name: '取消', exact: true }).click()
    const receipt = await cancel
    expect(receipt.status()).toBe(200)
    expect((await receipt.json()).app).toMatchObject({ status: 'enabled', hasAccount: true })
    await expect(gmail.getByRole('switch', gmailSwitch)).toBeChecked()
    await gmail.getByRole('button', { name: '官方插件', exact: true }).click()
    await expect(apps.getByRole('switch', gmailSwitch)).toBeChecked()

    listing.release()
    fixture.toolLists.delete('gmail')
    await returnToChat(page)
    const afterCancel = await runMcpTask(page, observed, 'fixture-read-51 取消换号后读取', gmailRead)
    expect(afterCancel.resultText).toContain(original.id)

    const restarted = await backend.restart()
    await authorize(page, restarted.authUrl)
    expect(await status(page, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
    await openSession(page, observed, sessionId)
    const afterRestart = await runMcpTask(page, observed, 'fixture-read-52 重启后读取', gmailRead)
    expect(afterRestart.resultText).toContain(original.id)
    expect(fixture.requests.filter(request => request.tool === 'GMAIL_FETCH_EMAILS').map(request => request.id))
      .toEqual([originalSession.id, originalSession.id])
    expect(fixture.deleted).not.toContain(originalSession.id)
  } finally {
    listing.release()
    await backend.close()
  }
})

test('11 and 29: Gmail switches account while an old request drains, Slack stays on its original session', async ({ page }) => {
  const fixture = composioFixture()
  const model = mockModel()
  const backend = await mcpTestServer({ appConnections: fixture.options, modelOptions: { fetch: model.fetch } })
  const delayed = gate<object | 'lost'>()
  const heldDeletion = gate()
  try {
    const observed = await setupMcpChat(page, backend.authUrl, 'fixture-model-key')
    await post(page, keyPath, { apiKey: 'fixture-key' }, 'PUT')
    const old = await authorizeFixture(page, fixture, 'gmail')
    const slack = await authorizeFixture(page, fixture, 'slack')
    const [oldSession, slackSession] = fixture.created
    await runMcpTask(page, observed, 'fixture-slack-1 加载 Slack', slackRead)

    fixture.replies.set('GMAIL_FETCH_EMAILS', delayed)
    const pending = runMcpTask(page, observed, 'fixture-read-2 邮箱 A 的在途调用', gmailRead)
    void pending.catch(() => {})
    await expect.poll(() => fixture.requests.some(request => request.id === oldSession!.id && request.tool === 'GMAIL_FETCH_EMAILS')).toBe(true)
    const next = await authorizeFixture(page, fixture, 'gmail', true)
    expect(next.id).not.toBe(old.id)
    expect(fixture.created[2]?.account).toBe(next.id)
    expect(fixture.deleted).not.toContain(oldSession!.id)

    fixture.replies.delete('GMAIL_FETCH_EMAILS')
    delayed.release({ content: [{ type: 'text', text: 'legacy reply from ' + old.id }] })
    const originalResult = await pending
    expect(originalResult.call.id).toBe('call-read-2')
    expect(originalResult.resultText).toContain(old.id)
    await expect.poll(() => fixture.deleted).toContain(oldSession!.id)
    const newResult = await runMcpTask(page, observed, 'fixture-read-3 邮箱 B 重新查询', gmailRead)
    expect(newResult.resultText).toContain(next.id)
    expect(newResult.calls.some(call => call.name === 'tool_search')).toBe(true)
    expect(fixture.requests.filter(request => request.tool === 'GMAIL_FETCH_EMAILS').map(request => request.id))
      .toEqual([oldSession!.id, fixture.created[2]!.id])

    const newSession = fixture.created[2]!.id
    fixture.deletionGates.set(newSession, heldDeletion)
    await post(page, appsPath + '/gmail/disable', {})
    await expect.poll(() => fixture.deleted).toContain(newSession)
    expect(fixture.sessions.has(newSession)).toBe(true)
    const slackResult = await runMcpTask(page, observed, 'fixture-slack-4 Slack 仍可用', slackRead)
    expect(slackResult.resultText).toContain(slack.id)
    expect(fixture.requests.at(-1)?.id).toBe(slackSession!.id)
    expect(fixture.sessions.has(slackSession!.id)).toBe(true)
    heldDeletion.release()
    await expect.poll(() => status(page, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: false })
    expect(fixture.deleted).toEqual([oldSession!.id, newSession])
  } finally {
    heldDeletion.release()
    delayed.release({})
    await backend.close()
  }
})
