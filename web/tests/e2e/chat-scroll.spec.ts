import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, expect } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, saveKey, startBackend, stop } from './test-utils'

test('网页发送后跟随实际流式回复，翻看历史时让出滚动，回到底部后续跟', async ({ page }) => {
  const directory = await mkdtemp(join(tmpdir(), 'si-chat-scroll-'))
  const model = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(join(directory, 'browser-auth.json'), 0, model.baseURL)
    await authorize(page, backend.result.authUrl)
    await addWorkspace(page)
    await saveKey(page, 'controlled-stage3-key')

    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const list = page.getByRole('region', { name: '消息列表' })
    const scroll = page.locator('.chat-main')
    const jump = page.getByRole('button', { name: '回到底部' })
    const gap = () => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)
    const top = () => scroll.evaluate(el => el.scrollTop)
    const lines = '用于把回复逐段撑高的文字。\n\n'.repeat(32)

    await editor.fill('请逐段说明')
    await send.click()
    await expect.poll(() => model.exchanges.length).toBe(1)
    const first = model.exchanges[0]!
    first.delta({ role: 'assistant', content: `${lines}第一段已到达。` })
    await expect(list.getByText('第一段已到达。', { exact: true })).toHaveCount(1)
    expect(await scroll.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(300)
    await expect.poll(gap).toBeLessThanOrEqual(1)

    first.delta({ content: `\n\n${lines}第二段已到达。` })
    await expect(list.getByText('第二段已到达。', { exact: true })).toHaveCount(1)
    await expect.poll(gap).toBeLessThanOrEqual(1)

    const viewport = (await scroll.boundingBox())!
    await page.mouse.move(viewport.x + 24, viewport.y + 120)
    await page.mouse.wheel(0, -300)
    await expect.poll(gap).toBeGreaterThan(250)
    const readingTop = await top()
    first.delta({ content: `\n\n${lines}第三段已到达。` })
    await expect(list.getByText('第三段已到达。', { exact: true })).toHaveCount(1)
    first.finish()
    await expect(list.locator('.run-status').first()).toHaveText(/^用时/)
    expect(await top()).toBeCloseTo(readingTop, 0)

    await editor.fill('翻看历史时追问')
    await send.click()
    await expect.poll(() => model.exchanges.length).toBe(2)
    await expect(list.getByText('翻看历史时追问', { exact: true })).toHaveCount(1)
    expect(await top()).toBeCloseTo(readingTop, 0)

    await jump.click()
    await expect(jump).toBeHidden()
    const second = model.exchanges[1]!
    second.delta({ role: 'assistant', content: `${lines}追问回复已到达。` })
    const latest = list.getByText('追问回复已到达。', { exact: true })
    await expect(latest).toBeInViewport()
    await expect.poll(gap).toBeLessThanOrEqual(1)
    const lastLine = (await latest.boundingBox())!
    const composer = (await page.locator('.message-input').boundingBox())!
    expect(lastLine.y + lastLine.height).toBeLessThanOrEqual(composer.y)
    second.finish()
  } finally {
    await Promise.allSettled([stop(backend?.child), model.close()])
    await rm(directory, { recursive: true, force: true })
  }
})
