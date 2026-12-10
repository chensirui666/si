import type { ChildProcess } from 'node:child_process'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserContext, Page, WebSocketRoute } from '@playwright/test'
import { test, expect } from './chinese-fixture'
import { addWorkspace, authorize, expectBrowserStorage, freeVitePort, emptySnapshot, httpStatus, observe, ready, saveKey, seedSession, startBackend, startVite, stop, wsStatus } from './test-utils'
import { startModelServer } from './model-server'

const offlineNotice = '已离线，联网后自动恢复'

function mockReportedNetwork(context: BrowserContext) {
  return context.addInitScript(() => {
    if (location.hostname !== '127.0.0.1') return
    Object.defineProperty(navigator, 'onLine', { get: () => sessionStorage.getItem('test-reported-offline') !== 'true' })
  })
}

function reportOffline(page: Page, offline: boolean) {
  return page.evaluate(offline => {
    sessionStorage.setItem('test-reported-offline', String(offline))
    window.dispatchEvent(new Event(offline ? 'offline' : 'online'))
  }, offline)
}

for (const mode of ['node', 'vite'] as const) {
  test(`${mode} 阶段三 SDK 流式对话、历史与生成恢复`, async ({ page, context }, testInfo) => {
    const temporary = await mkdtemp(join(tmpdir(), 'agent-learning-stage3-e2e-'))
    const secretPath = join(temporary, 'browser-auth.json')
    const modelPath = join(temporary, 'auth.json')
    const provider = await startModelServer()
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined
    let vite: ChildProcess | undefined
    const vitePort = mode === 'vite' ? await freeVitePort() : undefined
    try {
      await mockReportedNetwork(context)
      backend = await startBackend(secretPath, 0, provider.baseURL, vitePort)
      const port = Number(new URL(backend.result.url).port)
      if (mode === 'vite') vite = await startVite(port, vitePort!)
      const origin = mode === 'node' ? backend.result.url : `http://127.0.0.1:${vitePort}`
      const observed = observe(page)
      await authorize(page, mode === 'node' ? backend.result.authUrl : backend.result.devAuthUrl)
      const workspaceId = await addWorkspace(page)
      await seedSession(page, observed, workspaceId)
      await saveKey(page, 'controlled-stage3-key')

      const editor = page.getByRole('textbox', { name: '消息', exact: true })
      const send = page.getByRole('button', { name: '发送', exact: true })
      const messages = page.getByRole('region', { name: '消息列表' })
      const firstRunStatus = messages.locator('.run-status').first()
      const original = '  第一轮原文\n保留空格与换行  '
      await editor.fill(original)
      await expect(send).toBeEnabled()
      const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
      await send.click()
      expect((await accepted).status()).toBe(202)
      await expect(editor).toHaveText('')
      await expect(editor).toBeFocused()
      await expect.poll(() => provider.exchanges.length).toBe(1)
      await expect(firstRunStatus).toHaveText(/^正在执行/)
      const first = provider.exchanges[0]!
      expect(new URL(first.path!, provider.baseURL).pathname).toMatch(/\/v1\/chat\/completions$/)
      expect(first.authorized).toBe(true)
      expect(first.body).toMatchObject({ model: 'deepseek-flash', stream: true, thinking: { type: 'enabled' }, reasoning_effort: 'high' })
      expect(first.body.tools).toHaveLength(16)
      expect(first.body.tools).toEqual(expect.arrayContaining([
        expect.objectContaining({ function: expect.objectContaining({ name: 'subagent' }) }),
        expect.objectContaining({ function: expect.objectContaining({ name: 'todo_write' }) }),
      ]))
      expect(first.body.messages).toEqual([
        expect.objectContaining({ role: 'system', content: expect.stringContaining(`<cwd>\n${await realpath(temporary)}\n</cwd>`) }),
        { role: 'user', content: original },
      ])
      first.delta({ role: 'assistant', reasoning_content: '先分析原文。' })
      first.delta({ content: '**第一段**已经到达。' })
      await expect(messages).toContainText('第一段已经到达。')
      await expect(messages.getByRole('listitem')).toHaveCount(2)
      await expect.poll(() => observed.updates.some(({ update }) => update.change.type === 'model' && update.change.event.type === 'text_delta')).toBe(true)
      expect(observed.updates.some(({ update }) => update.change.type === 'model' && update.change.event.type === 'done')).toBe(false)
      await editor.fill('生成期间编辑的草稿')
      await expect(editor).toHaveText('生成期间编辑的草稿')
      await expect(send).toBeEnabled()

      const second = await context.newPage()
      const otherObserved = observe(second)
      await second.goto(origin)
      await ready(second, otherObserved, 0, false)
      await expect(second.getByRole('region', { name: '消息列表' })).toContainText('第一段已经到达。')
      await second.getByRole('textbox', { name: '消息', exact: true }).fill('另一个页面的草稿')
      await expect(second.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
      const running = otherObserved.snapshots.at(-1)!.snapshot.running
      expect(running?.kind).toBe('task')
      if (running?.kind !== 'task') throw new Error('当前运行应为普通任务')
      expect(otherObserved.snapshots.at(-1)!.snapshot.activeContent).toContainEqual({ messageId: running!.assistantMessageId, contentIndex: 1, type: 'text' })

      const beforeReload = observed.snapshots.length
      await page.reload()
      await ready(page, observed, beforeReload, false)
      await expect(editor).toHaveText('另一个页面的草稿')
      await expect(messages).toContainText('第一段已经到达。')
      expect(observed.snapshots.at(-1)!.snapshot.running).toEqual(running)
      await expect(firstRunStatus).toHaveText(/^正在执行 · .+秒$/)
      await editor.fill('浏览器报告离线时保留的草稿')
      await expect(send).toBeEnabled()
      const subscriptionBeforeOffline = observed.snapshots.at(-1)!
      const closedBeforeOffline = observed.closed
      await reportOffline(page, true)
      first.delta({ content: '离线时继续生成的第二段。' })
      await expect(messages).toContainText('第一段已经到达。离线时继续生成的第二段。')
      await expect(second.getByRole('region', { name: '消息列表' })).toContainText('离线时继续生成的第二段。')
      expect(observed.closed).toBe(closedBeforeOffline)
      expect(observed.updates.at(-1)?.subscriptionId).toBe(subscriptionBeforeOffline.subscriptionId)
      await expect(page.getByText(offlineNotice, { exact: true })).toHaveCount(0)

      const beforeOfflineReload = observed.snapshots.length
      await page.reload()
      expect(await page.evaluate(() => navigator.onLine)).toBe(false)
      await ready(page, observed, beforeOfflineReload, false)
      expect(observed.snapshots.at(-1)?.sessionId).toBe(subscriptionBeforeOffline.sessionId)
      expect(observed.snapshots.at(-1)!.snapshot.running).toEqual(running)
      await expect(messages).toContainText('第一段已经到达。离线时继续生成的第二段。')
      await expect(editor).toHaveText('浏览器报告离线时保留的草稿')
      await expect(send).toBeEnabled()
      const subscriptionBeforeOnline = observed.snapshots.at(-1)!
      const closedBeforeOnline = observed.closed
      await reportOffline(page, false)
      await expect(page.locator('[data-connection]')).toHaveAttribute('data-connection', 'ready')
      expect(observed.closed).toBe(closedBeforeOnline)
      expect(observed.snapshots.at(-1)?.subscriptionId).toBe(subscriptionBeforeOnline.subscriptionId)
      expect(provider.exchanges).toHaveLength(1)
      expect(observed.submissions).toEqual(['POST'])
      expect(otherObserved.submissions).toEqual([])

      first.finish()
      await expect(send).toBeEnabled()
      await expect(firstRunStatus).toHaveText(/^用时 .+秒$/)
      await expect.poll(() => otherObserved.updates.some(({ update }) => update.change.type === 'model' && update.change.event.type === 'done')).toBe(true)
      await expect(messages.getByRole('listitem')).toHaveCount(2)
      await editor.fill('第二轮请沿用前面的内容')
      const selection = await messages.locator('.assistant-message strong').boundingBox()
      if (!selection) throw new Error('没有可选中的回复')
      const middle = selection.y + selection.height / 2
      await page.mouse.move(selection.x + 1, middle)
      await page.mouse.down()
      await page.mouse.move(selection.x + selection.width - 1, middle, { steps: 8 })
      await page.mouse.up()
      await page.getByRole('button', { name: '引用追问' }).click()
      await expect(page.getByRole('group', { name: '引用内容' })).toContainText('第一段')
      const followUp = '> 第一段\n\n第二轮请沿用前面的内容'
      await send.click()
      await expect.poll(() => provider.exchanges.length).toBe(2)
      const next = provider.exchanges[1]!
      expect(next.body.messages.map(message => message.role)).toEqual(['system', 'user', 'assistant', 'user'])
      expect(next.body.messages.slice(1).map(message => message.content)).toEqual([original, '**第一段**已经到达。离线时继续生成的第二段。', followUp])
      next.delta({ role: 'assistant', content: '第二轮已收到历史。' })
      next.finish()
      await expect(messages).toContainText('第二轮已收到历史。')
      await expect(messages.getByRole('listitem')).toHaveCount(4)
      await editor.fill('后端重启期间仍保留的草稿')
      await expect(send).toBeEnabled()
      await page.screenshot({ path: testInfo.outputPath(`${mode}-stage3-chat.png`), fullPage: true })

      const oldSession = observed.snapshots.at(-1)!.sessionId
      await stop(backend.child, 'SIGKILL')
      await expect(page.locator('[data-connection]')).toHaveAttribute('data-connection', 'disconnected')
      const beforeRestart = observed.snapshots.length
      backend = await startBackend(secretPath, port, provider.baseURL, vitePort)
      await ready(page, observed, beforeRestart, false)
      expect(observed.snapshots.at(-1)?.sessionId).toBe(oldSession)
      await expect(page.locator(`.workspace-conversation[data-session-id="${oldSession}"]`)).toBeVisible()
      await expect(messages.getByRole('listitem')).toHaveCount(4)
      await expect(messages).toContainText('第二轮已收到历史。')
      expect(await messages.locator('.message-text').last().textContent()).toBe(followUp)
      await expect(page.getByRole('combobox', { name: '模型', exact: true })).toHaveText('DeepSeek V4.1 Flash')
      await expect(editor).toHaveText('后端重启期间仍保留的草稿')
      await expect(send).toBeEnabled()
      expect(JSON.parse(await readFile(modelPath, 'utf8')).deepseek.key).toBe('controlled-stage3-key')
      expect(provider.exchanges).toHaveLength(2)
      expect(observed.submissions).toEqual(['POST', 'POST'])
      expect(otherObserved.submissions).toEqual([])
      await second.close()
      await page.close()
    } finally {
      await Promise.allSettled([stop(vite), stop(backend?.child), provider.close()])
      await rm(temporary, { recursive: true, force: true })
    }
  })
}

for (const mode of ['node', 'vite'] as const) {
  test(`${mode} 阶段二配置、重启与多页面`, async ({ page, context }, testInfo) => {
    const temporary = await mkdtemp(join(tmpdir(), 'agent-learning-stage2-e2e-'))
    const secretPath = join(temporary, 'browser-auth.json')
    const modelPath = join(temporary, 'auth.json')
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined
    let vite: ChildProcess | undefined
    const vitePort = mode === 'vite' ? await freeVitePort() : undefined
    try {
      backend = await startBackend(secretPath, 0, '', vitePort)
      const port = Number(new URL(backend.result.url).port)
      if (mode === 'vite') {
        vite = await startVite(port, vitePort!)
      }
      const origin = mode === 'node' ? backend.result.url : `http://127.0.0.1:${vitePort}`
      const observed = observe(page)
      try { await page.goto(mode === 'node' ? backend.result.authUrl : backend.result.devAuthUrl) }
      catch { throw new Error('阶段二授权导航失败，临时令牌已省略') }
      const workspaceId = await addWorkspace(page)
      const sessionId = await seedSession(page, observed, workspaceId)
      const model = page.getByRole('combobox', { name: '模型', exact: true })
      await expect(model).toHaveText('无可用模型')
      const editor = page.getByRole('textbox', { name: '消息', exact: true })
      await editor.fill('设置变化期间保留的草稿')
      const second = await context.newPage()
      const otherObserved = observe(second)
      await second.goto(origin)
      await ready(second, otherObserved)
      const otherModel = second.getByRole('combobox', { name: '模型', exact: true })
      await expect(otherModel).toHaveText('无可用模型')

      const settings = page.getByRole('button', { name: '设置', exact: true })
      const dialog = page.getByRole('dialog', { name: '设置', exact: true })
      await settings.click()
      await dialog.getByRole('button', { name: '模型', exact: true }).click()
      await dialog.getByRole('button', { name: '添加提供方', exact: true }).click()
      await dialog.getByRole('combobox', { name: '提供方', exact: true }).click()
      await page.getByRole('option', { name: 'DeepSeek', exact: true }).click()
      const keyInput = dialog.getByLabel('API 密钥', { exact: true })
      await expect(keyInput).toHaveAttribute('type', 'password')
      await keyInput.fill('stage2-e2e-first-fake-key')
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await expect(page.locator('.feedback-toast')).toContainText('已保存在本机')
      await expect(keyInput).toHaveCount(0)
      await expect(otherModel).toHaveText('DeepSeek V4.1 Flash')
      expect(JSON.parse(await readFile(modelPath, 'utf8')).deepseek.key).toBe('stage2-e2e-first-fake-key')
      await expectBrowserStorage(page, sessionId, workspaceId, { [sessionId]: '设置变化期间保留的草稿' })
      const edit = dialog.getByRole('button', { name: '编辑', exact: true })
      await edit.click()
      await keyInput.fill('stage2-e2e-replacement-fake-key')
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await expect(keyInput).toHaveCount(0)
      expect(JSON.parse(await readFile(modelPath, 'utf8')).deepseek.key).toBe('stage2-e2e-replacement-fake-key')
      await edit.click()
      await keyInput.fill('stage2-e2e-unsaved-fake-key')
      await page.keyboard.press('Escape')
      await expect(dialog).not.toBeVisible()
      await expect(settings).toBeFocused()
      await expect(editor).toHaveText('设置变化期间保留的草稿')
      await expect(model).toHaveText('DeepSeek V4.1 Flash')
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeEnabled()
      await settings.click()
      await dialog.getByRole('button', { name: '模型', exact: true }).click()
      await dialog.getByRole('button', { name: '编辑', exact: true }).click()
      await expect(keyInput).toHaveValue('')
      await page.screenshot({ path: testInfo.outputPath(`${mode}-settings.png`), fullPage: true })
      await page.keyboard.press('Escape')

      await stop(backend.child, 'SIGKILL')
      await expect(page.locator('[data-connection]')).toHaveAttribute('data-connection', 'disconnected')
      const beforeRestart = observed.snapshots.length
      const otherBeforeRestart = otherObserved.snapshots.length
      backend = await startBackend(secretPath, port, '', vitePort)
      await Promise.all([ready(page, observed, beforeRestart), ready(second, otherObserved, otherBeforeRestart)])
      expect(observed.snapshots.at(-1)?.sessionId).toBe(sessionId)
      expect(otherObserved.snapshots.at(-1)?.sessionId).toBe(sessionId)
      await expect(page.locator(`.workspace-conversation[data-session-id="${sessionId}"]`)).toBeVisible()
      await expect(model).toHaveText('DeepSeek V4.1 Flash')
      await expect(otherModel).toHaveText('DeepSeek V4.1 Flash')
      await settings.click()
      await dialog.getByRole('button', { name: '模型', exact: true }).click()
      const remove = dialog.getByRole('article', { name: 'DeepSeek' }).getByRole('button', { name: '删除', exact: true })
      await remove.click()
      const confirmation = page.getByRole('dialog', { name: '删除 DeepSeek？' })
      await expect(confirmation.getByRole('button', { name: '取消' })).toBeFocused()
      expect(JSON.parse(await readFile(modelPath, 'utf8')).deepseek.key).toBe('stage2-e2e-replacement-fake-key')
      await confirmation.getByRole('button', { name: '删除', exact: true }).click()
      await expect(confirmation).toHaveCount(0)
      await expect(dialog.getByRole('button', { name: '模型', exact: true })).toBeFocused()
      await expect(page.locator('.feedback-toast')).toContainText('已删除本机配置')
      await expect(otherModel).toHaveText('无可用模型')
      expect(JSON.parse(await readFile(modelPath, 'utf8'))).toEqual({})
      await page.keyboard.press('Escape')
      await expect(model).toHaveText('无可用模型')

      await writeFile(modelPath, '{invalid-stage2-external-file', { mode: 0o600 })
      await expect(page.getByRole('alert')).toContainText(/配置|JSON|credential/i)
      await expect(second.getByRole('alert')).toContainText(/配置|JSON|credential/i)
      await settings.click()
      await dialog.getByRole('button', { name: '模型', exact: true }).click()
      await dialog.getByRole('button', { name: '添加提供方', exact: true }).click()
      await dialog.getByRole('combobox', { name: '提供方', exact: true }).click()
      await page.getByRole('option', { name: 'DeepSeek', exact: true }).click()
      await keyInput.fill('stage2-e2e-cannot-overwrite-bad-file')
      await dialog.getByRole('button', { name: '保存', exact: true }).click()
      await expect(dialog.getByRole('alert').last()).toBeVisible()
      expect(await readFile(modelPath, 'utf8')).toBe('{invalid-stage2-external-file')
      await page.keyboard.press('Escape')
      await writeFile(modelPath, '{}', { mode: 0o600 })
      await expect(page.getByRole('alert')).toHaveCount(0)
      await expect(second.getByRole('alert')).toHaveCount(0)
      await expect(editor).toHaveText('设置变化期间保留的草稿')
      for (const { snapshot } of observed.snapshots) expect(snapshot).toEqual(emptySnapshot)
      expect(observed.submissions).toEqual([])
      expect(otherObserved.submissions).toEqual([])
      await page.screenshot({ path: testInfo.outputPath(`${mode}-stage2-ready.png`), fullPage: true })
      await page.setViewportSize({ width: 390, height: 700 })
      await page.getByRole('button', { name: '展开侧边栏' }).click()
      await settings.click()
      await expect(dialog).toBeInViewport({ ratio: 1 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      await page.screenshot({ path: testInfo.outputPath(`${mode}-settings-narrow.png`), fullPage: true })
      await second.close()
    } finally {
      await Promise.allSettled([stop(vite), stop(backend?.child)])
      await rm(temporary, { recursive: true, force: true })
    }
  })
}

for (const mode of ['node', 'vite'] as const) {
  test(`${mode} 实际授权、空快照与恢复`, async ({ page, context }, testInfo) => {
    const temporary = await mkdtemp(join(tmpdir(), 'agent-learning-stage1-e2e-'))
    const secretPath = join(temporary, 'browser-auth.json')
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined
    let vite: ChildProcess | undefined
    const vitePort = mode === 'vite' ? await freeVitePort() : undefined
    try {
      backend = await startBackend(secretPath, 0, '', vitePort)
      const port = Number(new URL(backend.result.url).port)
      if (mode === 'vite') {
        vite = await startVite(port, vitePort!)
      }
      const origin = mode === 'node' ? backend.result.url : `http://127.0.0.1:${vitePort}`
      const authUrl = mode === 'node' ? backend.result.authUrl : backend.result.devAuthUrl

      expect(await httpStatus(origin + (mode === 'node' ? '/' : '/auth'))).toBe(401)
      expect(await httpStatus(origin + '/api/events')).toBe(401)
      expect(await wsStatus(origin, { Origin: origin })).toBe(401)
      expect(await httpStatus(authUrl, { Origin: 'https://untrusted.invalid' })).toBe(403)

      await page.clock.install()
      let socketAttempts = 0
      page.on('websocket', socket => {
        if (new URL(socket.url()).pathname === '/api/events') socketAttempts++
      })
      const observed = observe(page)
      let redirects = 0
      page.on('response', response => {
        if (new URL(response.url()).searchParams.has('token') && response.status() === 303) redirects++
      })
      try { await page.goto(authUrl) } catch { throw new Error('授权导航失败，临时令牌已省略') }
      expect(redirects).toBe(1)
      const cleanUrl = new URL(page.url())
      expect(cleanUrl.origin).toBe(origin)
      expect(cleanUrl.pathname).toBe('/')
      expect(cleanUrl.searchParams.has('token')).toBe(false)

      const cookies = await context.cookies(origin)
      const cookie = cookies.find(value => value.name.startsWith('agent-auth-'))
      expect(Boolean(cookie)).toBe(true)
      if (!cookie) throw new Error('没有收到网页授权 Cookie')
      expect({ httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, path: cookie.path }).toEqual({ httpOnly: true, sameSite: 'Strict', path: '/' })
      const payload = JSON.parse(Buffer.from(cookie.value.split('.')[1]!, 'base64url').toString())
      expect(payload.authority).toBe(new URL(origin).host)
      expect(payload.expiresAt - payload.issuedAt).toBe(30 * 86400000)
      const headers = { Cookie: `${cookie.name}=${cookie.value}`, Origin: origin }
      expect(await httpStatus(origin + '/api/events', headers)).toBe(404)
      const rejectedHeaders: Record<string, string>[] = [
        { Origin: 'https://untrusted.invalid' },
        { Origin: 'null' },
        { Host: '127.0.0.1:1' },
        { 'Sec-Fetch-Site': 'cross-site' },
      ]
      for (const extra of rejectedHeaders) {
        expect(await httpStatus(origin + '/api/events', { ...headers, ...extra })).toBe(403)
      }
      expect(await wsStatus(origin, { ...headers, Origin: 'https://untrusted.invalid' })).toBe(403)

      expect(observed.snapshots).toHaveLength(0)
      const workspaceId = await addWorkspace(page)
      const sessionId = await seedSession(page, observed, workspaceId)
      const editor = page.getByRole('textbox', { name: '消息', exact: true })
      const messages = page.getByRole('region', { name: '消息列表' })
      await editor.fill('阶段一草稿')
      await editor.press('Enter')
      await expect(editor).toHaveText('阶段一草稿')
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
      await expect(messages.getByRole('listitem')).toHaveCount(0)

      const second = await context.newPage()
      const secondObserved = observe(second)
      await second.goto(origin)
      await ready(second, secondObserved)
      await expect(second.getByRole('textbox', { name: '消息', exact: true })).toHaveText('阶段一草稿')
      await second.close()

      const beforeReload = observed.snapshots.length
      await page.reload()
      await ready(page, observed, beforeReload)
      await expect(editor).toHaveText('阶段一草稿')
      await editor.fill('联网恢复前的草稿')
      await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
      await context.setOffline(true)
      await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false)
      await page.clock.runFor(16_000)
      await expect(page.locator('[data-connection]')).toHaveAttribute('data-connection', 'disconnected')
      await expect(page.getByText(offlineNotice, { exact: true })).toBeVisible()
      await editor.fill('离线期间继续编辑的草稿')
      await expect(editor).toBeFocused()
      const attemptsWhileOffline = socketAttempts
      await page.clock.runFor(30_000)
      expect(socketAttempts).toBe(attemptsWhileOffline)
      const beforeOnline = observed.snapshots.length
      await context.setOffline(false)
      await ready(page, observed, beforeOnline)
      await expect(page.getByText(offlineNotice, { exact: true })).toHaveCount(0)
      await expect(editor).toHaveText('离线期间继续编辑的草稿')
      await expect(editor).toBeFocused()
      await page.clock.resume()

      expect(observed.snapshots.at(-1)?.sessionId).toBe(sessionId)
      expect(observed.snapshots.at(-1)?.subscriptionId).not.toBe(observed.snapshots[beforeOnline - 1]?.subscriptionId)
      await stop(backend.child, 'SIGKILL')
      await expect(page.locator('[data-connection]')).toHaveAttribute('data-connection', 'disconnected')
      await editor.fill('后端重启期间的草稿')
      const beforeRestart = observed.snapshots.length
      backend = await startBackend(secretPath, port, '', vitePort)
      await ready(page, observed, beforeRestart)
      expect(observed.snapshots.at(-1)?.sessionId).toBe(sessionId)
      await expect(page.locator(`.workspace-conversation[data-session-id="${sessionId}"]`)).toBeVisible()
      await expect(editor).toHaveText('后端重启期间的草稿')
      expect(await httpStatus(origin + '/api/events', headers)).toBe(404)
      expect((await context.cookies(origin)).find(value => value.name === cookie.name)?.value === cookie.value).toBe(true)
      expect(observed.submissions).toEqual([])
      await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
      await expect(messages.getByRole('listitem')).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath(`${mode}-ready.png`), fullPage: true })
    } finally {
      await Promise.allSettled([context.setOffline(false), stop(vite), stop(backend?.child)])
      await rm(temporary, { recursive: true, force: true })
    }
  })
}

test('重连等待期间浏览器报告离线时仍试连本机', async ({ page, context }) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-learning-reconnect-delay-e2e-'))
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    await mockReportedNetwork(context)
    await page.clock.install()
    let socket: WebSocketRoute | undefined
    let upstream: WebSocketRoute | undefined
    let socketAttempts = 0
    await page.routeWebSocket('**/api/events', route => {
      socketAttempts++
      socket = route
      upstream = route.connectToServer()
    })
    backend = await startBackend(join(temporary, 'browser-auth.json'))
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    const sessionId = await seedSession(page, observed, await addWorkspace(page))

    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
    const attemptsBeforeClose = socketAttempts
    const snapshotsBeforeClose = observed.snapshots.length
    const disconnected = page.getByRole('complementary').getByRole('button', { name: '重新连接', exact: true })
    await socket!.close({ code: 1011 })
    await upstream!.close()
    await expect(disconnected).toContainText('连接已断开')
    await reportOffline(page, true)
    await expect(disconnected).toBeVisible()
    expect(socketAttempts).toBe(attemptsBeforeClose)

    await page.clock.runFor(500)
    await ready(page, observed, snapshotsBeforeClose)
    expect(socketAttempts).toBe(attemptsBeforeClose + 1)
    expect(observed.snapshots.at(-1)?.sessionId).toBe(sessionId)
    expect(await page.evaluate(() => navigator.onLine)).toBe(false)
    await expect(page.getByText(offlineNotice, { exact: true })).toHaveCount(0)
  } finally {
    await stop(backend?.child)
    await rm(temporary, { recursive: true, force: true })
  }
})

test('发送回执丢失后恢复原消息，运行中可手动重连并保留正文和草稿', async ({ page, context }) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-learning-lost-receipt-e2e-'))
  const provider = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    await mockReportedNetwork(context)
    await page.clock.install()
    let socket: WebSocketRoute | undefined
    let upstream: WebSocketRoute | undefined
    let socketAttempts = 0
    let holdSnapshot = false
    let deliverSnapshot: (() => void) | undefined
    await page.routeWebSocket('**/api/events', route => {
      socketAttempts++
      socket = route
      upstream = route.connectToServer()
      upstream.onMessage(message => {
        if (holdSnapshot && JSON.parse(String(message)).type === 'snapshot') {
          deliverSnapshot = () => route.send(message)
        } else route.send(message)
      })
    })
    backend = await startBackend(join(temporary, 'browser-auth.json'), 0, provider.baseURL)
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    const sessionId = await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-lost-receipt-key')

    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const messages = page.getByRole('region', { name: '消息列表' })
    const connection = page.locator('[data-connection]')
    const notice = page.getByText(offlineNotice, { exact: true })
    const submitted = '回执丢失但已收到的消息'
    let clientMessageId: string | undefined
    let responseStatus: number | undefined
    await page.route('**/api/messages', async route => {
      clientMessageId = route.request().postDataJSON().clientMessageId
      await reportOffline(page, true)
      await socket!.close({ code: 1011 })
      await upstream!.close()
      const response = await route.fetch()
      responseStatus = response.status()
      await response.dispose()
      await route.abort()
    }, { times: 1 })

    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1_000))
    await editor.fill(submitted)
    const requestFailed = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/messages')
    await send.click()
    await requestFailed
    expect(responseStatus).toBe(202)
    expect(clientMessageId).toBeTruthy()
    await expect.poll(() => provider.exchanges.length).toBe(1)
    await expect(notice).toBeVisible()
    await expect(messages.getByText(submitted, { exact: true })).toHaveCount(1)
    await editor.fill('断线时写的新草稿')
    const attemptsWhileOffline = socketAttempts
    await page.clock.runFor(30_000)
    expect(socketAttempts).toBe(attemptsWhileOffline)

    holdSnapshot = true
    const beforeOnline = observed.snapshots.length
    await reportOffline(page, false)
    await expect.poll(() => Boolean(deliverSnapshot)).toBe(true)
    await expect(connection).toHaveAttribute('data-connection', 'awaitingSnapshot')
    await expect(page.getByText('正在重新连接…', { exact: true })).toBeVisible()
    holdSnapshot = false
    deliverSnapshot!()
    await ready(page, observed, beforeOnline, false)
    await expect(page.getByText('正在重新连接…', { exact: true })).toHaveCount(0)
    const recovered = observed.snapshots.at(-1)
    expect(recovered?.sessionId).toBe(sessionId)
    expect(recovered?.snapshot.messages.filter(item => item.message.role === 'user')).toMatchObject([
      { clientMessageId, message: { content: submitted } },
    ])
    await expect(messages.getByText(submitted, { exact: true })).toHaveCount(1)
    await expect(page.getByRole('button', { name: '重试发送', exact: true })).toHaveCount(0)
    await expect(editor).toHaveText('断线时写的新草稿')
    provider.exchanges[0]!.delta({ content: '断线前的正文' })
    await expect(messages.getByText('断线前的正文', { exact: true })).toBeVisible()
    holdSnapshot = true
    deliverSnapshot = undefined
    const attemptsBeforeManualRetry = socketAttempts
    const beforeManualSnapshot = observed.snapshots.length
    await socket!.close({ code: 1011 })
    await upstream!.close()
    const footer = page.locator('.chat-sidebar-footer')
    const reconnect = footer.getByRole('button', { name: '重新连接', exact: true })
    await expect(reconnect).toContainText('连接已断开')
    await expect(reconnect.getByText('重连', { exact: true })).toBeVisible()
    await expect(messages.getByText('断线前的正文', { exact: true })).toBeVisible()
    await page.setViewportSize({ width: 390, height: 700 })
    const narrowReconnect = page.getByRole('button', { name: '重新连接', exact: true })
    await expect(narrowReconnect).toBeInViewport({ ratio: 1 })
    await narrowReconnect.click()
    await expect.poll(() => Boolean(deliverSnapshot)).toBe(true)
    await page.setViewportSize({ width: 1280, height: 800 })
    await expect(footer.getByRole('status')).toHaveText('正在重新连接…')
    await expect(footer.getByText('已恢复连接', { exact: true })).toHaveCount(0)
    holdSnapshot = false
    deliverSnapshot!()
    await ready(page, observed, beforeManualSnapshot, false)
    expect(socketAttempts).toBe(attemptsBeforeManualRetry + 1)
    expect(observed.snapshots.at(-1)?.snapshot.running?.runId).toBe(recovered?.snapshot.running?.runId)
    await expect(footer.getByRole('status')).toHaveText('已恢复连接')
    await page.clock.runFor(1800)
    await expect(footer.getByRole('status')).toHaveCount(0)
    await expect(editor).toHaveText('断线时写的新草稿')
    provider.exchanges[0]!.delta({ content: '，原任务恢复' })
    provider.exchanges[0]!.finish()
    await expect(messages.getByText('断线前的正文，原任务恢复', { exact: true })).toBeVisible()
    await expect(send).toBeEnabled()
    expect(observed.submissions).toEqual(['POST'])
    expect(provider.exchanges).toHaveLength(1)
  } finally {
    await Promise.allSettled([stop(backend?.child), provider.close()])
    await rm(temporary, { recursive: true, force: true })
  }
})
