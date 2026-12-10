import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from './chinese-fixture'
import { addWorkspace, authorize, observe, saveKey, seedSession, startBackend, stop } from './test-utils'
import { startModelServer } from './model-server'

test('网页主动中止保留部分回复与草稿，关闭模型连接并继续发送', async ({ page }, testInfo) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-feature5-e2e-'))
  const provider = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(join(temporary, 'browser-auth.json'), 0, provider.baseURL)
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-stage3-key')
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const originalEditor = await editor.elementHandle()
    const send = page.getByRole('button', { name: '发送', exact: true })
    await editor.fill('开始生成')
    await send.click()
    await expect.poll(() => provider.exchanges.length).toBe(1)
    provider.exchanges[0]!.delta({ content: '已经生成的部分内容。' })
    await expect(page.locator('.assistant-message')).toContainText('已经生成的部分内容。')
    await editor.fill('停止时保留的新草稿')
    await expect(send).toBeVisible()
    await expect(send).toBeEnabled()
    await expect(page.getByRole('button', { name: '中止', exact: true })).toHaveCount(0)
    const isAbort = (url: string) => new URL(url).pathname === '/api/abort'
    let abortRequests = 0
    page.on('request', request => { if (isAbort(request.url())) abortRequests++ })
    await editor.press('Escape')
    expect(await send.isVisible()).toBe(true)
    expect(abortRequests).toBe(0)
    const [response] = await Promise.all([
      page.waitForResponse(response => isAbort(response.url())),
      editor.press('Escape'),
    ])
    expect(response.status()).toBe(200)
    expect(await response.json()).toMatchObject({ handled: true })
    expect(abortRequests).toBe(1)
    await expect.poll(() => provider.exchanges[0]!.closed).toBe(true)
    await expect(page.locator('.assistant-message').getByRole('alert')).toHaveText('本轮已停止')
    await expect(page.locator('.assistant-message')).toContainText('已经生成的部分内容。')
    await expect(send).toBeEnabled()
    await expect(editor).toHaveText('停止时保留的新草稿')
    expect(await editor.evaluate((element, original) => element === original, originalEditor)).toBe(true)
    await page.screenshot({ path: testInfo.outputPath('feature5-abort.png'), fullPage: true })
    await send.click()
    await expect.poll(() => provider.exchanges.length).toBe(2)
    expect(provider.exchanges[1]!.body.messages.map(message => message.role)).toEqual(['system', 'user', 'user'])
    provider.exchanges[1]!.delta({ content: '中止后继续成功。' })
    provider.exchanges[1]!.finish()
    await expect(page.locator('.assistant-message').last()).toContainText('中止后继续成功。')
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
  } finally {
    await stop(backend?.child)
    await provider.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
