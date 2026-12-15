import { test, expect } from '@playwright/experimental-ct-react'
import type { Locator } from '@playwright/test'
import sharp from 'sharp'
import type { StartSessionRequest, SubmitMessageRequest } from '@agent-learning/server/protocol'
import { ChatPageHarness } from '../test/ChatPageHarness'
import { MessageInputHarness } from '../test/MessageInputHarness'
import { draftKey, newSessionDraft, recentSessionKey } from '../chat/drafts'
import { Button } from '../components/ui/button'

test.beforeEach(async ({ page }) => {
  await page.route('**/api/settings/question-wait', route => route.fulfill({ json: { timeout: 120 } }))
  await page.route('**/api/settings/permission', route => route.fulfill({ json: { defaultPermissionMode: 'normal' } }))
  await page.route('**/api/web/settings', route => route.fulfill({
    json: {
      searchProvider: 'tavily', fetchProvider: 'tavily',
      providers: [{ id: 'tavily', name: 'Tavily', capabilities: ['search', 'fetch'], status: { state: 'missing' } }],
    },
  }))
})

test('粒子只在新会话显示，侧栏用 SI 图标标识', async ({ mount, page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await mount(<ChatPageHarness messages={['已有消息']} modelConfigured />)
  const particles = page.locator('.new-chat-particles')
  await expect(page.getByText('已有消息', { exact: true })).toBeVisible()
  await expect(particles).toHaveCount(0)

  const brand = page.locator('.sidebar-title')
  const icon = brand.getByRole('img', { name: 'SI' })
  await expect(icon).toBeVisible()
  await expect(brand).toHaveText('')
  expect(await icon.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)

  await page.getByRole('button', { name: '新会话', exact: true }).click()
  await expect(particles).toBeVisible()
  await expect(particles).toHaveAttribute('aria-hidden', 'true')
  await expect(particles).toHaveCSS('pointer-events', 'none')
  await expect.poll(() => particles.evaluate(element => {
    const canvas = element as HTMLCanvasElement
    return canvas.getContext('2d')?.getImageData(0, 0, 80, 32).data
      .some((value, index) => index % 4 === 3 && value > 0)
  })).toBe(true)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.click()
  await editor.fill('新会话草稿')
  await expect(editor).toHaveText('新会话草稿')

  await page.getByRole('button', { name: '会话 1', exact: true }).click()
  await expect(page.getByText('已有消息', { exact: true })).toBeVisible()
  await expect(particles).toHaveCount(0)
})

test('连接切换、快照恢复和输入区增高时保留草稿、焦点与阅读位置', async ({ mount, page }) => {
  const history = Array.from({ length: 26 }, (_, i) => `旧消息 ${i}：${'用于验证独立滚动的内容。'.repeat(12)}`)
  await mount(<ChatPageHarness messages={history} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const list = page.getByRole('region', { name: '消息列表' })
  const scroll = page.locator('.chat-main')
  const items = list.getByRole('listitem')
  await expect(items).toHaveCount(26)
  expect(await scroll.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await scroll.evaluate(el => { el.scrollTop = 350 })
  const oldItem = items.nth(5)
  const oldTop = (await oldItem.boundingBox())!.y
  const readingPosition = await scroll.evaluate(el => el.scrollTop)
  const multiline = '多行草稿\n第二行\n\n第四行\n第五行\n最后一行'
  const before = await editor.boundingBox()
  await editor.fill(multiline)
  expect((await editor.boundingBox())!.height).toBeGreaterThan(before!.height + 90)
  expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(readingPosition, 0)
  expect((await oldItem.boundingBox())!.y).toBeCloseTo(oldTop, 0)
  for (const connection of ['disconnected', 'connecting', 'awaitingSnapshot', 'ready'] as const) {
    await page.evaluate(({ connection, history }) => {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
        connection, slow: connection === 'awaitingSnapshot', error: null,
        snapshot: { seq: 1, messages: history.map((content, index) => ({ id: `history-${index}`, message: { role: 'user', content, timestamp: index } })), running: null, compactions: [], contextUsage: null, activeContent: [] },
      } }))
    }, { connection, history })
    await expect(page.locator('.chat-page')).toHaveAttribute('data-connection', connection)
    await expect(editor).toBeFocused()
    await editor.press('Enter')
    expect(await editor.textContent()).toBe(multiline)
    await expect(page.getByRole('button', { name: '发送', exact: true })).toBeDisabled()
    expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(readingPosition, 0)
    expect((await oldItem.boundingBox())!.y).toBeCloseTo(oldTop, 0)
  }
  // fill('') 直接设置 DOM 选区后立刻 Delete，可能早于 Lexical 的选区同步。
  await editor.press('ControlOrMeta+a')
  await editor.press('Backspace')
  await expect(editor).toHaveText('')
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeCloseTo(before!.height, 0)
  expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(readingPosition, 0)
  await page.evaluate(history => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 2, messages: [...history, '新同步消息'].map((content, index) => ({ id: `history-${index}`, message: { role: 'user', content, timestamp: index } })), running: null, compactions: [], contextUsage: null, activeContent: [] },
    } }))
  }, history)
  await expect(items).toHaveCount(27)
  expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(readingPosition, 0)
  expect((await oldItem.boundingBox())!.y).toBeCloseTo(oldTop, 0)
  await expect(items.last()).not.toBeInViewport()

  await list.focus()
  const keyboardBefore = await scroll.evaluate(el => el.scrollTop)
  await list.press('PageDown')
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(keyboardBefore)
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
})

test('正文外的留白能滚动，消息到输入框上沿才被遮住', async ({ mount, page }) => {
  const messages = Array.from({ length: 30 }, (_, i) => `消息 ${i}\n第二行\n第三行`)
  await mount(<ChatPageHarness messages={messages} modelConfigured />)
  const workspace = (await page.locator('.chat-workspace').boundingBox())!
  const scroll = page.locator('.chat-main')
  const header = page.getByRole('heading', { name: '会话 1' })
  const headerBefore = await header.boundingBox()
  const composer = page.locator('.message-input')
  const input = (await composer.boundingBox())!
  const list = page.getByRole('region', { name: '消息列表' })
  const rows = list.getByRole('listitem')
  await expect(rows).toHaveCount(messages.length)
  const scrollBox = (await scroll.boundingBox())!
  expect(scrollBox.x).toBeCloseTo(workspace.x, 0)
  expect(scrollBox.x + scrollBox.width).toBeCloseTo(workspace.x + workspace.width, 0)
  const gutterX = (input.x + workspace.x) / 2
  await page.mouse.move(gutterX, input.y - 60)
  await page.mouse.wheel(0, 310)
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(100)
  expect(await header.boundingBox()).toEqual(headerBefore)
  expect(await composer.boundingBox()).toEqual(input)

  const row = rows.nth(10)
  const box = (await row.boundingBox())!
  await scroll.evaluate((el, delta) => { el.scrollTop += delta }, box.y + box.height / 2 - input.y)
  const edge = await row.evaluate((el, { x, y }) => ({
    above: el.contains(document.elementFromPoint(x, y - 2)),
    below: Boolean(document.elementFromPoint(x, y + 2)?.closest('.message-input')),
  }), { x: box.x + box.width / 2, y: input.y })
  expect(edge).toEqual({ above: true, below: true })
  const toBottom = page.getByRole('button', { name: '回到底部' })
  await expect(toBottom).toBeVisible()
  const jump = (await toBottom.boundingBox())!
  expect(jump.y + jump.height).toBeLessThan(input.y)
  expect(jump.x).toBeGreaterThan(input.x + input.width / 2)
  await toBottom.click()
  await expect(toBottom).toBeHidden()
  const last = (await rows.last().boundingBox())!
  expect(last.y + last.height).toBeLessThanOrEqual(input.y)
  expect(last.y).toBeGreaterThanOrEqual(scrollBox.y)
})

test('含代码块的长会话滚到底后不会带动整页', async ({ mount, page }) => {
  await mount(<ChatPageHarness />)
  await expect(page.locator('.chat-page')).toHaveAttribute('data-session-id', 'session-a')
  const text = `${'较早的回答内容。\n\n'.repeat(36)}\`\`\`js\nconsole.log('最后的代码块')\n\`\`\``
  await page.evaluate(text => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 1, messages: [{ id: 'answer', message: {
        role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
        timestamp: 1, stopReason: 'stop', content: [{ type: 'text', text }],
      } }], running: null, compactions: [], contextUsage: null, activeContent: [] },
    } }))
  }, text)
  const scroll = page.locator('.chat-main')
  const code = scroll.locator('.markdown-code pre')
  await expect(code).toHaveText("console.log('最后的代码块')")
  const composer = page.locator('.message-input')
  const sidebar = page.locator('.chat-sidebar')
  const input = (await composer.boundingBox())!
  const rail = await sidebar.boundingBox()
  const box = (await scroll.boundingBox())!
  await page.mouse.move(box.x + 20, box.y + 100)
  await page.mouse.wheel(0, 10_000)
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)
  await page.mouse.wheel(0, 500)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  expect(await page.evaluate(() => ({ scrollY, extraHeight: document.documentElement.scrollHeight - innerHeight })))
    .toEqual({ scrollY: 0, extraHeight: 0 })
  expect(await sidebar.boundingBox()).toEqual(rail)
  expect(await composer.boundingBox()).toEqual(input)
  const lastCode = (await code.boundingBox())!
  expect(lastCode.y + lastCode.height).toBeLessThanOrEqual(input.y)
})

test('输入组件发送按钮随空白和有效草稿切换颜色，发送后恢复空白状态', async ({ mount, page }) => {
  await mount(<MessageInputHarness />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const expectEmptyButton = async () => {
    await expect(send).toBeDisabled()
    await expect(send).toHaveCSS('background-color', 'rgb(247, 247, 245)')
    await expect(send).toHaveCSS('color', 'rgb(112, 112, 112)')
    await expect(send).toHaveCSS('opacity', '1')
  }

  await expectEmptyButton()
  await expect(send).toHaveCSS('height', '36px')
  await expect(send).toHaveCSS('border-radius', '8px')
  await expect(send).toHaveText('')
  await expect(send.locator('svg')).toBeVisible()
  await editor.fill('  \n\t  ')
  await expectEmptyButton()
  await editor.fill('有效消息')
  await expect(send).toBeEnabled()
  await expect(send).toHaveCSS('background-color', 'rgb(26, 26, 26)')
  await expect(send).toHaveCSS('color', 'rgb(255, 255, 255)')
  await send.click()
  await expect(page.getByLabel('已提交原文')).toHaveText('["有效消息"]')
  await expect(editor).toHaveText('')
  await expectEmptyButton()
})

test('白色页面的正文与输入框同轴，输入框两侧各宽出 16px', async ({ mount, page }) => {
  await mount(<ChatPageHarness messages={['正文消息']} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const list = page.getByRole('region', { name: '消息列表' })
  const composer = page.locator('.message-input')
  await expect(composer).toHaveCSS('border-radius', '20px')
  const add = composer.getByRole('button', { name: '添加', exact: true })
  await expect(add).toHaveCSS('border-radius', '50%')
  await expect(add).toHaveCSS('width', '32px')
  await expect(add).toHaveCSS('height', '32px')
  await expect(add.locator('svg')).toHaveCSS('width', '16px')
  const permission = composer.getByRole('combobox', { name: '权限', exact: true })
  await expect(permission).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(permission).toHaveCSS('border-top-width', '0px')
  await expect(permission).toHaveCSS('box-shadow', 'none')
  const model = composer.getByRole('combobox', { name: '模型', exact: true })
  await expect(model).toBeDisabled()
  await expect(model).not.toHaveCSS('box-shadow', /0\.5px inset/)
  await expect(page.locator('html')).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(page.getByRole('heading', { name: '会话 1' })).toHaveCSS('font-size', '16px')
  await expect(page.getByRole('heading', { name: '会话 1' })).toHaveCSS('line-height', '24px')
  await expect(page.getByRole('heading', { name: '会话 1' })).toHaveCSS('font-weight', '600')
  await expect(editor).toHaveCSS('font-size', '14px')
  await expect(editor).toHaveCSS('line-height', '24px')
  await expect(editor).toHaveCSS('font-weight', '400')
  expect((await editor.boundingBox())!.height).toBeCloseTo(48, 0)
  const listBox = (await list.boundingBox())!
  const composerBox = (await composer.boundingBox())!
  expect(composerBox.width).toBeLessThanOrEqual(760)
  const workspaceBox = (await page.locator('.chat-workspace').boundingBox())!
  const header = page.locator('.chat-header')
  await expect(header).toHaveCSS('box-shadow', /0px -1px 0px 0px inset/)
  const headerBox = (await header.boundingBox())!
  expect(headerBox.x).toBe(workspaceBox.x)
  expect(headerBox.width).toBe(workspaceBox.width)
  const title = header.getByRole('heading')
  expect((await title.boundingBox())!.x - workspaceBox.x).toBe(24)
  expect(composerBox.x + composerBox.width / 2).toBeCloseTo(workspaceBox.x + workspaceBox.width / 2, 0)
  expect(listBox.x - composerBox.x).toBeCloseTo(16, 0)
  expect(composerBox.x + composerBox.width - (listBox.x + listBox.width)).toBeCloseTo(16, 0)
  await expect(list.getByRole('listitem')).toHaveCSS('background-color', 'rgb(247, 247, 245)')
  await expect(list.getByRole('listitem')).toHaveCSS('max-width', '72%')
  await expect(list.getByRole('listitem')).toHaveCSS('padding', '16px')
  await page.setViewportSize({ width: 390, height: 700 })
  await expect(add).toHaveCSS('width', '44px')
  await expect(add).toHaveCSS('height', '44px')
  const mobileToggleBox = (await page.getByRole('button', { name: '展开侧边栏' }).boundingBox())!
  expect((await title.boundingBox())!.x).toBeGreaterThanOrEqual(mobileToggleBox.x + mobileToggleBox.width)
  await expect(header.getByRole('button', { name: '导出对话' })).toBeInViewport({ ratio: 1 })
  for (const name of ['导出对话', '任务', '右侧栏']) {
    const control = header.getByRole('button', { name, exact: true })
    await expect(control).toBeInViewport({ ratio: 1 })
    expect(await control.boundingBox()).toMatchObject({ width: 44, height: 44 })
  }
  await expect(list.getByRole('listitem')).toHaveCSS('max-width', '88%')
  const text = list.locator('.message-text')
  await expect(text).toHaveCSS('font-size', '14px')
  await expect(text).toHaveCSS('line-height', '24px')
  await expect(text).toHaveCSS('font-weight', '400')
})

test('窄屏长草稿到上限后内部滚动，输入和发送操作始终可见', async ({ mount, page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await mount(<ChatPageHarness />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await editor.fill(Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行长草稿`).join('\n'))
  const box = (await editor.boundingBox())!
  expect(box.height).toBeGreaterThanOrEqual(190)
  expect(box.height).toBeLessThanOrEqual(201)
  expect(await editor.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true)
  await expect(editor).toBeInViewport({ ratio: 1 })
  await expect(send).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
  const composerBox = (await page.locator('.message-input').boundingBox())!
  expect(composerBox.x).toBeGreaterThanOrEqual(16)
  expect(composerBox.x + composerBox.width).toBeLessThanOrEqual(374)
  const listBox = (await page.getByRole('region', { name: '消息列表' }).boundingBox())!
  expect(listBox.x - composerBox.x).toBeCloseTo(16, 0)
  expect(composerBox.x + composerBox.width - (listBox.x + listBox.width)).toBeCloseTo(16, 0)
  await expect(send).toBeDisabled()
  await editor.press('Enter')
  await expect(editor).not.toHaveText('')
  await editor.press('ControlOrMeta+a')
  await editor.press('Backspace')
  await expect(editor).toHaveText('')
  await expect.poll(async () => (await editor.boundingBox())!.height).toBeCloseTo(48, 0)
  await expect(send).toBeInViewport({ ratio: 1 })
})

test('低高度视口的长草稿仍保留完整输入区和发送操作', async ({ mount, page }) => {
  await page.setViewportSize({ width: 844, height: 280 })
  await mount(<ChatPageHarness />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await editor.fill(Array.from({ length: 20 }, (_, i) => `第 ${i + 1} 行长草稿`).join('\n'))
  const sendBox = (await send.boundingBox())!
  expect(sendBox.y + sendBox.height).toBeLessThanOrEqual(280)
  await expect(editor).toBeInViewport({ ratio: 1 })
  await expect(send).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
  await expect(send).toBeDisabled()
  await editor.press('Enter')
  await expect(editor).not.toHaveText('')
  // fill('') 直接设置 DOM 选区后立刻 Delete，可能早于 Lexical 的选区同步。
  await editor.press('ControlOrMeta+a')
  await editor.press('Backspace')
  await expect(editor).toBeInViewport({ ratio: 1 })
  await expect(send).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => document.documentElement.scrollHeight <= innerHeight)).toBe(true)
})

test.describe('触屏操作', () => {
  test.use({ hasTouch: true })

  test('平板及横屏发送目标至少为44×44', async ({ mount, page }) => {
    await page.setViewportSize({ width: 844, height: 700 })
    await mount(<ChatPageHarness />)
    await page.getByRole('textbox', { name: '消息', exact: true }).fill('触屏消息')
    const send = page.getByRole('button', { name: '发送', exact: true })
    const box = (await send.boundingBox())!
    expect(box.width).toBeGreaterThanOrEqual(44)
    expect(box.height).toBeGreaterThanOrEqual(44)
    await expect(send).toBeDisabled()
    await expect(page.getByRole('textbox', { name: '消息', exact: true })).toHaveText('触屏消息')
  })
})

test('中英混排正文和输入框优先使用系统字体', async ({ mount, page, context }) => {
  await mount(<ChatPageHarness messages={['中文正文 English']} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill('中文正文 English')
  await expect(editor).toHaveCSS('font-family', /^system-ui,.*Noto Sans CJK SC/)
  await expect(page.locator('.message-text')).toHaveCSS('font-family', /^system-ui,.*Noto Sans CJK SC/)
  await page.evaluate(() => document.fonts.ready.then(() => undefined))

  const session = await context.newCDPSession(page)
  await session.send('DOM.enable')
  await session.send('CSS.enable')
  const { root } = await session.send('DOM.getDocument')
  const { nodeId } = await session.send('DOM.querySelector', { nodeId: root.nodeId, selector: '.message-text' })
  const { fonts } = await session.send('CSS.getPlatformFontsForNode', { nodeId })
  expect(fonts.some(font => !font.isCustomFont && font.glyphCount >= 'English'.length)).toBe(true)
  if (process.platform === 'darwin') {
    expect(fonts.some(font => font.familyName === 'PingFang SC' && font.glyphCount > 0)).toBe(true)
  }
  await session.detach()
})

test('输入区聚焦、切换和发送后保持弱边界，按钮焦点使用内部标记', async ({ mount, page }) => {
  await mount(<MessageInputHarness />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const composer = page.locator('.message-input')
  const send = page.getByRole('button', { name: '发送', exact: true })
  const before = await composer.boundingBox()
  const expectQuietBoundary = async () => {
    await expect(composer).toHaveCSS('border-width', '1px')
    await expect(composer).toHaveCSS('border-color', 'rgb(222, 222, 219)')
    await expect(composer).toHaveCSS('outline-style', 'none')
    await expect(composer).toHaveCSS('box-shadow', 'rgba(0, 0, 0, 0.04) 0px 2px 12px 0px')
    expect(await composer.boundingBox()).toEqual(before)
  }

  await expectQuietBoundary()
  await editor.click()
  await editor.pressSequentially('focus check')
  await expectQuietBoundary()
  await expect(send).toBeEnabled()
  await expect(editor).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(send).toBeFocused()
  await page.evaluate(async () => {
    document.dispatchEvent(new Event('selectionchange'))
    document.dispatchEvent(new Event('selectionchange'))
    await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  })
  await expect(send).toBeFocused()
  await expectQuietBoundary()
  await expect(send).toHaveCSS('border-width', '0px')
  await expect(send).toHaveCSS('outline-style', 'none')
  await expect(send).toHaveCSS('box-shadow', 'none')
  await expect.poll(() => send.evaluate(el => {
    const marker = getComputedStyle(el, '::after')
    return { opacity: marker.opacity, width: marker.width, height: marker.height }
  })).toEqual({ opacity: '1', width: '4px', height: '4px' })
  await page.keyboard.press('Shift+Tab')
  await expect(editor).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(send).toBeFocused()

  await send.hover()
  await expect(send).toHaveCSS('background-color', 'rgb(51, 51, 51)')
  await page.mouse.down()
  await expect(send).toHaveCSS('background-color', 'rgb(26, 26, 26)')
  await page.mouse.up()
  await expect(editor).toHaveText('')
  await expect(editor).toBeFocused()
  await expectQuietBoundary()
  expect(await send.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('0')
})

test('展开后聊天顶栏与右侧标签栏齐平，导出和任务留在聊天区', async ({ mount, page }) => {
  await mount(<ChatPageHarness messages={['已有消息']} modelConfigured />)
  const header = page.locator('.chat-main-frame > .chat-header')
  const toggle = header.getByRole('button', { name: '右侧栏' })
  await toggle.click()
  const panel = page.locator('.chat-view > .file-preview-panel')
  const tabs = panel.locator('.file-panel-controls')
  await expect(toggle).toHaveCount(0)
  await expect(header.getByRole('button')).toHaveText(['', ''])
  for (const name of ['任务', '导出对话']) {
    await expect(header.getByRole('button', { name, exact: true })).toBeVisible()
    await expect(panel.getByRole('button', { name, exact: true })).toHaveCount(0)
  }
  await expect(tabs.getByRole('button', { name: '右侧栏' })).toBeVisible()
  const chat = (await header.boundingBox())!
  expect(await tabs.boundingBox()).toMatchObject({ y: 0, height: chat.height, x: chat.x + chat.width })
  expect(await panel.getByRole('separator').boundingBox()).toMatchObject({ y: 0, height: page.viewportSize()!.height })
  await header.getByRole('button', { name: '导出对话' }).click()
  await expect(page.getByRole('menu')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('menu')).toHaveCount(0)
  await expect(tabs).toBeVisible()
  await page.route('**/api/sessions/*/jobs', route => route.fulfill({ json: { sessionId: 'session-a', jobs: [] } }))
  const tasks = header.getByRole('button', { name: '任务', exact: true })
  await tasks.click()
  await expect(page.locator('.background-task-panel')).toBeVisible()
  await tabs.getByRole('tab', { selected: true }).focus()
  await page.keyboard.press('Escape')
  await expect(tasks).toBeFocused()
  await expect(page.locator('.background-task-panel')).toHaveCount(0)
  await expect(tabs).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(toggle).toBeFocused()
})

test('消息区键盘焦点使用固定局部标记，滚动和高对比度下仍可辨认', async ({ mount, page }) => {
  await mount(<ChatPageHarness messages={Array.from({ length: 12 }, (_, i) => `消息 ${i}：${'用于验证滚动。'.repeat(24)}`)} />)
  const list = page.getByRole('region', { name: '消息列表' })
  const frame = page.locator('.chat-main-frame')
  const scroll = page.locator('.chat-main')
  const title = page.getByRole('heading', { name: '会话 1' })
  const tasks = page.getByRole('button', { name: '任务', exact: true })
  await expect(title).toHaveCSS('font-size', '16px')
  await expect(tasks).toHaveText('')
  const taskIcon = tasks.locator('svg')
  await expect(taskIcon).toHaveCSS('width', '16px')
  await expect(taskIcon).toHaveCSS('height', '16px')
  const [headerBox, toggleBox, homeBox, tasksBox, titleBox, iconBox] = await Promise.all([
    page.locator('.chat-header').boundingBox(),
    page.getByRole('button', { name: '收起侧边栏' }).boundingBox(),
    page.getByRole('combobox', { name: '内容区', exact: true }).boundingBox(),
    tasks.boundingBox(),
    title.boundingBox(),
    taskIcon.boundingBox(),
  ])
  expect(headerBox!.height).toBe(48)
  expect(toggleBox).toMatchObject({ y: 16, height: 36 })
  expect(homeBox!.y).toBe(60)
  expect(titleBox!.y + titleBox!.height / 2).toBe(headerBox!.y + headerBox!.height / 2)
  expect(iconBox!.y + iconBox!.height / 2).toBe(headerBox!.y + headerBox!.height / 2)
  const panelToggle = page.getByRole('button', { name: '右侧栏' })
  const controls = page.locator('.chat-header-controls').getByRole('button')
  await expect(controls).toHaveText(['', '', ''])
  for (const [index, name] of ['导出对话', '任务', '右侧栏'].entries()) {
    const button = controls.nth(index)
    await expect(button).toHaveAccessibleName(name)
    await expect(button).toHaveAttribute('title', name)
    await expect(button).toHaveAttribute('data-variant', 'ghost')
    expect(await button.boundingBox()).toMatchObject({ width: 36, height: 36, x: tasksBox!.x + (index - 1) * 44 })
  }
  const panelBox = (await panelToggle.boundingBox())!
  expect(headerBox!.x + headerBox!.width - (panelBox.x + panelBox.width)).toBe(12)

  await title.click()
  await expect(frame).toHaveCount(1)
  expect(await frame.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('0')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: '导出对话' })).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(tasks).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(panelToggle).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(list).toBeFocused()
  await expect(list).toHaveCSS('border-width', '0px')
  await expect(list).toHaveCSS('outline-style', 'none')
  await expect(list).toHaveCSS('box-shadow', 'none')
  const markerBefore = await frame.evaluate(el => {
    const marker = getComputedStyle(el, '::after')
    return { opacity: marker.opacity, width: marker.width, height: marker.height, top: marker.top, left: marker.left }
  })
  expect(markerBefore).toMatchObject({ opacity: '1', width: '6px', height: '6px' })
  const frameBefore = await frame.boundingBox()
  const scrollBefore = await scroll.evaluate(el => el.scrollTop)
  await page.keyboard.press('PageDown')
  await expect.poll(() => scroll.evaluate(el => el.scrollTop)).toBeGreaterThan(scrollBefore)
  expect(await frame.boundingBox()).toEqual(frameBefore)
  expect(await frame.evaluate(el => {
    const marker = getComputedStyle(el, '::after')
    return { opacity: marker.opacity, width: marker.width, height: marker.height, top: marker.top, left: marker.left }
  })).toEqual(markerBefore)

  await page.emulateMedia({ forcedColors: 'active' })
  expect(await frame.evaluate(el => {
    const marker = getComputedStyle(el, '::after')
    return { opacity: marker.opacity, background: marker.backgroundColor, color: marker.color }
  })).toEqual({ opacity: '1', background: 'rgb(0, 0, 0)', color: 'rgb(0, 0, 0)' })
  await expect(list).toHaveCSS('outline-style', 'none')
})

test('浅色按钮以背景反馈悬停和按下，键盘焦点不叠加外圈', async ({ mount, page }) => {
  await mount(<><Button variant="secondary">浅色按钮</Button><Button variant="ghost">次要按钮</Button></>)
  const first = page.getByRole('button', { name: '浅色按钮', exact: true })
  await page.keyboard.press('Tab')
  await expect(first).toBeFocused()
  await expect(first).toHaveCSS('outline-style', 'none')
  await expect(first).toHaveCSS('box-shadow', 'none')
  expect(await first.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('1')
  await page.keyboard.press('Tab')
  await expect(page.getByRole('button', { name: '次要按钮', exact: true })).toBeFocused()
  for (const name of ['浅色按钮', '次要按钮']) {
    const button = page.getByRole('button', { name, exact: true })
    await button.hover()
    await expect(button).toHaveCSS('background-color', 'rgb(240, 240, 238)')
    await page.mouse.down()
    await expect(button).toHaveCSS('background-color', 'rgb(222, 222, 219)')
    await page.mouse.up()
    await expect(button).toHaveCSS('outline-style', 'none')
    await expect(button).toHaveCSS('box-shadow', 'none')
    expect(await button.evaluate(el => getComputedStyle(el, '::after').opacity)).toBe('0')
  }
})

test('按钮各变体在键盘聚焦、悬停、按下和禁用时不出现黑框', async ({ mount, page }) => {
  await mount(<>
    <Button>保存</Button>
    <Button variant="secondary">取消</Button>
    <Button variant="outline">重试</Button>
    <Button variant="ghost">更多</Button>
    <Button variant="destructive">删除</Button>
    <Button disabled>禁用</Button>
  </>)
  const checkFrame = async (button: Locator) => {
    await expect(button).toHaveCSS('outline-style', 'none')
    const colors = await button.evaluate(el => {
      const style = getComputedStyle(el)
      const borders = ['top', 'right', 'bottom', 'left']
        .filter(side => style.getPropertyValue(`border-${side}-width`) !== '0px')
        .map(side => style.getPropertyValue(`border-${side}-color`))
      return [...borders, ...(style.boxShadow.match(/rgba?\([^)]+\)/g) ?? [])]
    })
    for (const color of colors) expect(['rgba(0, 0, 0, 0)', 'rgb(222, 222, 219)']).toContain(color)
  }
  for (const button of await page.getByRole('button').all()) {
    await checkFrame(button)
    if (await button.isDisabled()) continue
    await page.keyboard.press('Tab')
    await expect(button).toBeFocused()
    await checkFrame(button)
    await button.hover()
    await checkFrame(button)
    await page.mouse.down()
    await checkFrame(button)
    await page.mouse.up()
  }
})

test('选中回复可引用追问，保留草稿并通过现有消息接口发送', async ({ mount, page }) => {
  let sentText: string | undefined
  await page.route('**/api/messages', async route => {
    const input = route.request().postDataJSON()
    sentText = input.text
    await route.fulfill({ status: 409, json: { code: 'save_rejected', error: '磁盘错误' } })
  })
  await mount(<ChatPageHarness modelConfigured />)
  await expect(page.getByRole('heading', { name: '会话 1' })).toBeVisible()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 1, messages: [
        { id: 'user', message: { role: 'user', content: '说明方案', timestamp: 1 } },
        { id: 'answer', message: { role: 'assistant', content: [{ type: 'text', text: '从 **服务端确认开始** 后记录耗时。' }], api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 2, stopReason: 'stop' } },
      ], running: null, compactions: [], contextUsage: null, activeContent: [] },
    } }))
  })
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill('  为什么？  ')
  const quote = page.getByRole('button', { name: '引用追问' })
  const select = async () => {
    await page.locator('.assistant-message strong').evaluate(element => {
      const range = document.createRange()
      range.selectNodeContents(element)
      const selection = window.getSelection()!
      selection.removeAllRanges()
      selection.addRange(range)
    })
    await quote.click()
  }
  await select()
  const remove = page.getByRole('button', { name: '移除引用' })
  await expect(remove).toBeVisible()
  await expect(editor).toBeFocused()
  expect(await editor.textContent()).toBe('  为什么？  ')
  expect(sentText).toBeUndefined()
  await remove.click()
  await expect(remove).toHaveCount(0)
  expect(await editor.textContent()).toBe('  为什么？  ')
  await select()
  await page.getByRole('button', { name: '发送', exact: true }).click()
  await expect.poll(() => sentText).toBe('> 服务端确认开始\n\n  为什么？  ')
  await expect(editor).toHaveText('为什么？')
  await expect(remove).toBeVisible()
})

test('真实异步发送保留原文、清空撤销历史和焦点，WS 先到与迟到拒绝不覆盖新草稿', async ({ mount, page }) => {
  let request: { clientMessageId: string; modelId: string; text: string } | undefined
  let release: () => Promise<void> = async () => {}
  await page.route('**/api/messages', async route => {
    request = route.request().postDataJSON()
    await new Promise<void>(resolve => {
      release = async () => { await route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: '正在生成' }) }); resolve() }
    })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const original = '  第一行\n\n第二行  \n'
  await editor.fill(original)
  await expect(send).toBeEnabled()
  await send.click()
  await expect(editor).toHaveText('')
  await expect(editor).toBeFocused()
  await expect.poll(() => request?.text).toBe(original)
  await editor.press('ControlOrMeta+z')
  await expect(editor).toHaveText('')
  await editor.fill('新的草稿')
  await expect(page.getByRole('button', { name: '中止', exact: true })).toBeDisabled()
  await page.evaluate(input => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 1, messages: [{ id: 'user', clientMessageId: input!.clientMessageId, message: { role: 'user', content: input!.text, timestamp: 1 } }], running: { kind: 'task' as const, runId: 'user', assistantMessageId: 'answer', phase: 'model', activeTools: [] }, compactions: [], contextUsage: null, activeContent: [] },
    } }))
  }, request)
  await release()
  await expect(page.getByRole('region', { name: '消息列表' }).locator('.message-text')).toHaveText(original)
  await expect(page.getByRole('region', { name: '消息列表' }).getByRole('listitem')).toHaveCount(1)
  await expect(page.getByText('发送失败', { exact: true })).toHaveCount(0)
  await expect(editor).toHaveText('新的草稿')
  await expect(editor).toBeFocused()
  await expect(send).toBeEnabled()
  await page.evaluate(input => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 2, messages: [{ id: 'user', clientMessageId: input!.clientMessageId, message: { role: 'user', content: input!.text, timestamp: 1 } }, { id: 'answer', message: { role: 'assistant', content: [{ type: 'text', text: '**完成**' }], api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 2, stopReason: 'stop' } }], running: null, compactions: [], contextUsage: null, activeContent: [] },
    } }))
  }, request)
  await expect(page.locator('.assistant-message strong')).toHaveText('完成')
  await expect(editor).toHaveText('新的草稿')
  await expect(send).toBeEnabled()
})

test('HTTP 回执先到时旧空闲快照不能开放发送，正式消息与结束状态到达后才开放', async ({ mount, page }) => {
  let input: { clientMessageId: string; modelId: string; text: string } | undefined
  await page.route('**/api/messages', async route => {
    input = route.request().postDataJSON()
    await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ sessionId: 'session-a', kind: 'message' as const, clientMessageId: input!.clientMessageId, userMessageId: 'user', acceptedSeq: 5 }) })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await editor.fill('回执先到')
  await send.click()
  await expect(page.getByText('已接收，正在同步', { exact: true })).toBeVisible()
  await editor.fill('下一条')
  await expect(page.getByRole('button', { name: '中止', exact: true })).toBeDisabled()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: { connection: 'ready', slow: false, error: null, snapshot: { seq: 4, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] } } }))
  })
  await expect(page.getByRole('button', { name: '中止', exact: true })).toBeDisabled()
  await expect(page.getByRole('region', { name: '消息列表' }).getByRole('listitem')).toHaveCount(1)
  await page.evaluate(input => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: { connection: 'ready', slow: false, error: null, snapshot: { seq: 6, messages: [{ id: 'user', clientMessageId: input!.clientMessageId, message: { role: 'user', content: input!.text, timestamp: 1 } }], running: null, compactions: [], contextUsage: null, activeContent: [] } } }))
  }, input)
  await expect(send).toBeEnabled()
  await expect(page.getByRole('region', { name: '消息列表' }).getByRole('listitem')).toHaveCount(1)
  await expect(page.getByText('已接收，正在同步', { exact: true })).toHaveCount(0)
  await expect(editor).toHaveText('下一条')
  await expect(editor).toBeFocused()
})

for (const { kind, original } of [
  { kind: 'message', original: '保留原提交\n  下一行' },
  { kind: 'compaction', original: '/compact' },
] as const) {
  test(`${kind} 回执丢失后等会话恢复，再按原提交重试`, async ({ mount, page }) => {
    const requests: SubmitMessageRequest[] = []
    let loseReceipt!: () => void
    await page.route('**/api/messages', async route => {
      const input: SubmitMessageRequest = route.request().postDataJSON()
      requests.push(input)
      if (requests.length === 1) {
        await new Promise<void>(resolve => { loseReceipt = resolve })
        await route.abort()
        return
      }
      const id = kind === 'message' ? { userMessageId: 'user' } : { compactionId: 'compaction' }
      await route.fulfill({ status: 202, json: { ...id, kind, sessionId: input.sessionId, clientMessageId: input.clientMessageId, acceptedSeq: 2 } })
    })
    await mount(<ChatPageHarness modelConfigured />)
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const retry = page.getByRole('button', { name: '重试发送', exact: true })
    const transition = (connection: string, received?: SubmitMessageRequest) => page.evaluate(({ connection, kind, received }) => {
      const messages = received && kind === 'message' ? [{ id: 'user', clientMessageId: received.clientMessageId,
        message: { role: 'user', content: received.text, timestamp: 1 } }] : []
      const compactions = received && kind === 'compaction' ? [{ id: 'compaction', clientMessageId: received.clientMessageId,
        trigger: 'manual', status: 'skipped', startedAt: 1, finishedAt: 2, reason: '历史已足够短' }] : []
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
        connection, slow: false, error: null,
        snapshot: { seq: received ? 2 : 1, messages, compactions, running: null, contextUsage: null, activeContent: [] },
      } }))
    }, { connection, kind, received })

    await editor.fill(original)
    await editor.press('Enter')
    await expect(editor).toBeEmpty()
    await expect.poll(() => requests).toEqual([{ sessionId: 'session-a', clientMessageId: expect.any(String), text: original,
      modelId: 'deepseek-flash', provider: 'deepseek' }])
    await transition('disconnected')
    loseReceipt()
    await expect(page.getByText('未确认接收', { exact: kind === 'message' }).first()).toBeVisible()
    await transition('awaitingSnapshot')
    await expect(retry.and(page.locator('button:enabled'))).toHaveCount(0)
    await editor.fill('断线期间写的新草稿')
    await transition('ready')
    await expect(retry).toBeEnabled()
    expect(requests).toHaveLength(1)
    await retry.click()
    await expect.poll(() => requests).toEqual([requests[0], requests[0]])
    await transition('ready', requests[0])
    if (kind === 'message') await expect(page.getByRole('region', { name: '消息列表' }).getByRole('listitem')).toHaveCount(1)
    else await expect(page.getByText('历史已足够短', { exact: true })).toBeVisible()
    await expect(retry).toHaveCount(0)
    await expect(editor).toHaveText('断线期间写的新草稿')
  })
}

test('回复逐块增长和最终校准保留旧消息阅读位置，不滚动或抢输入焦点', async ({ mount, page }) => {
  const history = Array.from({ length: 26 }, (_, i) => `历史 ${i}：${'独立阅读位置。'.repeat(20)}`)
  await mount(<ChatPageHarness messages={history} modelConfigured />)
  const list = page.getByRole('region', { name: '消息列表' })
  const scroll = page.locator('.chat-main')
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await scroll.evaluate(el => { el.scrollTop = 350 })
  const oldTop = (await list.getByRole('listitem').nth(5).boundingBox())!.y
  const scrollTop = await scroll.evaluate(el => el.scrollTop)
  await editor.fill('生成时继续编辑')
  for (const seq of [1, 2, 3]) {
    await page.evaluate(({ history, seq }) => {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
        connection: 'ready', slow: false, error: null,
        snapshot: { seq, messages: [...history.map((content, index) => ({ id: `history-${index}`, message: { role: 'user', content, timestamp: index } })), { id: 'answer', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 30, content: [{ type: 'thinking', thinking: '独立思考' }, { type: 'text', text: `# 标题\n\n${'回答内容\n\n'.repeat(seq * 8)}` }], stopReason: seq === 3 ? 'stop' : 'pending' } }], running: seq === 3 ? null : { kind: 'task' as const, runId: 'history-25', assistantMessageId: 'answer', phase: 'model', activeTools: [] }, compactions: [], contextUsage: null, activeContent: seq === 3 ? [] : [{ messageId: 'answer', contentIndex: 1, type: 'text' }] },
      } }))
    }, { history, seq })
    await expect(list.getByRole('listitem')).toHaveCount(27)
    expect(await scroll.evaluate(el => el.scrollTop)).toBeCloseTo(scrollTop, 0)
    expect((await list.getByRole('listitem').nth(5).boundingBox())!.y).toBeCloseTo(oldTop, 0)
    await expect(editor).toBeFocused()
    await expect(editor).toHaveText('生成时继续编辑')
  }
})

for (const withHistory of [false, true]) {
  test(`失败 A 后成功 B 的气泡和回复保持原顺序，已有历史：${withHistory}`, async ({ mount, page }) => {
    let call = 0
    let second: { clientMessageId: string; text: string } | undefined
    await page.route('**/api/messages', async route => {
      call++
      if (call === 1) await route.fulfill({ status: 400, contentType: 'application/json', body: JSON.stringify({ error: '输入无效' }) })
      else {
        second = route.request().postDataJSON()
        await route.fulfill({ status: 202, contentType: 'application/json', body: JSON.stringify({ sessionId: 'session-a', kind: 'message' as const, clientMessageId: second!.clientMessageId, userMessageId: 'user-b', acceptedSeq: 1 }) })
      }
    })
    await mount(<ChatPageHarness messages={withHistory ? ['历史 F'] : []} modelConfigured />)
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    await editor.fill('失败 A')
    await send.click()
    await expect(page.getByText('发送失败', { exact: true })).toBeVisible()
    await editor.fill('成功 B')
    await send.click()
    await expect.poll(() => second?.text).toBe('成功 B')
    await page.evaluate(({ withHistory, second }) => {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
        connection: 'ready', slow: false, error: null,
        snapshot: { seq: 3, running: null, compactions: [], contextUsage: null, activeContent: [], messages: [
          ...(withHistory ? [{ id: 'history-0', message: { role: 'user', content: '历史 F', timestamp: 1 } }] : []),
          { id: 'user-b', clientMessageId: second!.clientMessageId, message: { role: 'user', content: second!.text, timestamp: 2 } },
          { id: 'answer-b', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 3, content: [{ type: 'text', text: '回答 B' }], stopReason: 'stop' } },
        ] },
      } }))
    }, { withHistory, second })
    await expect(page.getByRole('region', { name: '消息列表' }).locator('.message-text,.markdown-text')).toHaveText([...(withHistory ? ['历史 F'] : []), '失败 A', '成功 B', '回答 B'])
    await expect(editor).toHaveText('')
    await expect(editor).toBeFocused()
  })
}

const workspace = { id: 'workspace-1', path: '/tmp/青禾', name: '青禾', available: true }
const sessionA = { id: 'session-a', workspaceId: workspace.id, name: '会话 1', createdAt: '2026-11-09T08:00:00Z' }
const sessionB = { ...sessionA, id: 'session-b', name: '会话 2' }

test('用量放在输入框底部，窄屏截断且悬停仍能看到完整一行', async ({ mount, page }) => {
  const usage = {
    turns: 3, steps: 9, requests: 9, llmMs: 32600,
    averageFirstOutputMs: 2800, outputTokensPerSecond: 223,
    inputTokens: 103000, outputTokens: 1700, cacheReadTokens: 74160, cacheWriteTokens: null, cacheHitRate: 0.72,
    cacheCoverage: { requests: 9, inputTokens: 103000 },
  }
  await mount(<ChatPageHarness modelConfigured modelUsages={{ [sessionA.id]: usage }} />)
  const summary = page.locator('.session-usage-summary')
  const reading = '3 轮 · 9 步 | LLM 32.6s | 首 token 平均 2.8s · 223 tok/s | 缓存命中 72% | 输入 103K tok · 输出 1.7K tok'
  await expect(summary).toHaveText(reading)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 800 })
    const inputBox = (await page.locator('.message-input').boundingBox())!
    const summaryBox = (await summary.boundingBox())!
    expect(summaryBox.y - (inputBox.y + inputBox.height)).toBeCloseTo(4)
  }
  expect(await summary.evaluate(el => el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis')).toBe(true)

  const tooltip = page.getByRole('tooltip')
  await expect(tooltip).toBeHidden()
  await summary.hover()
  await expect(tooltip).toHaveText(reading)
  const tooltipBounds = (await page.locator('.session-usage-tooltip').boundingBox())!
  expect(tooltipBounds.x).toBeGreaterThanOrEqual(0)
  expect(tooltipBounds.x + tooltipBounds.width).toBeLessThanOrEqual(390)
  await page.keyboard.press('Escape')
  await expect(tooltip).toBeHidden()
})

test('滚动历史时输入框下沿与统计行之间盖住对话内容', async ({ mount, page }) => {
  const messages = Array.from({ length: 30 }, (_, i) => `历史消息 ${i}\n第二行\n第三行`)
  await mount(<ChatPageHarness messages={messages} modelConfigured modelUsages={{ [sessionA.id]: {
    turns: 1, steps: 1, requests: 1, llmMs: null, averageFirstOutputMs: null, outputTokensPerSecond: null,
    inputTokens: 150, outputTokens: 20, cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null,
    cacheCoverage: { requests: 0, inputTokens: 0 },
  } }} />)

  const summary = page.locator('.session-usage-summary')
  await expect(summary).toBeVisible()
  await page.locator('.chat-main').evaluate(el => { el.scrollTop = 350 })
  // 用深色底片代替偶然滚到缝里的文字，直接检查浏览器合成出的像素。
  await page.addStyleTag({ content: '.message-list { background: black; }' })
  const input = (await page.locator('.message-input').boundingBox())!
  const reading = (await summary.boundingBox())!
  const x = Math.floor(input.x + input.width / 2)
  const y = Math.floor((input.y + input.height + reading.y) / 2)
  const transcript = (await page.getByRole('region', { name: '消息列表' }).boundingBox())!
  expect(transcript.y + transcript.height).toBeGreaterThan(reading.y)
  const pixel = await page.screenshot({ clip: { x, y, width: 1, height: 1 } })
  const [red] = await sharp(pixel).removeAlpha().raw().toBuffer()
  expect(red).toBeGreaterThan(240)
})

test('压缩后容量下降，断连与快照恢复期间展示同一份累计用量', async ({ mount, page }) => {
  const modelUsage = {
    turns: 3, steps: 4, requests: 5, llmMs: 6400, averageFirstOutputMs: 1000, outputTokensPerSecond: 45,
    inputTokens: 1800, outputTokens: 53, cacheReadTokens: 900, cacheWriteTokens: 4, cacheHitRate: 0.5,
    cacheCoverage: { requests: 5, inputTokens: 1800 },
  }
  await mount(<ChatPageHarness modelConfigured modelUsages={{ [sessionA.id]: modelUsage }} />)
  const update = (connection: string, capacity?: number) => page.evaluate(({ connection, capacity, modelUsage }) => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection, error: null, slow: false,
      snapshot: capacity === undefined ? null : {
        seq: capacity === 80 ? 1 : 2, permissionMode: 'normal', messages: [], activeContent: [], running: null, modelUsage,
        compactions: capacity === 80 ? [] : [{ id: 'compact', trigger: 'manual', status: 'success',
          startedAt: 1, finishedAt: 2, summary: '压缩后的摘要', estimatedBefore: 800, estimatedAfter: 300 }],
        contextUsage: { tokens: capacity * 10, contextWindow: 1000, breakdown: { systemTokens: 50, toolsTokens: 50, messageTokens: capacity * 10 - 100 } },
      },
    } }))
  }, { connection, capacity, modelUsage })
  await expect(page.locator('.chat-page')).toHaveAttribute('data-session-id', sessionA.id)
  await update('ready', 80)
  await expect(page.getByRole('button', { name: '对话容量 80%' })).toBeVisible()
  const summary = page.locator('.session-usage-summary')
  await expect(summary).toContainText('输入 1.8K tok · 输出 53 tok')
  const reading = await summary.innerText()

  await update('ready', 30)
  await expect(page.getByRole('button', { name: '对话容量 30%' })).toBeVisible()
  await expect(summary).toHaveText(reading)
  await update('disconnected')
  await expect(summary).toHaveText(reading)
  await update('ready', 30)
  await expect(page.getByRole('button', { name: '对话容量 30%' })).toBeVisible()
  await expect(summary).toContainText('缓存命中 50%')
  await expect(summary).toHaveText(reading)
})

test('侧栏的首页、定时任务和插件同级，切换语言与页面后保留会话', async ({ mount, page }) => {
  async function readActionStyle(button: Locator) {
    await expect(button).toHaveClass(/\bsidebar-section-action\b/)
    return button.evaluate(row => {
      const icon = row.querySelector(':scope > svg')
      if (!icon) throw new Error('侧栏入口缺少图标')
      const style = getComputedStyle(row)
      const glyph = getComputedStyle(icon)
      return {
        fontSize: style.fontSize,
        fontWeight: style.fontWeight,
        lineHeight: style.lineHeight,
        width: style.width,
        height: style.height,
        padding: style.padding,
        gap: style.gap,
        radius: style.borderRadius,
        iconWidth: glyph.width,
        iconHeight: glyph.height,
        iconStroke: Number.parseFloat(glyph.strokeWidth),
        iconInset: icon.getBoundingClientRect().left - row.getBoundingClientRect().left,
      }
    })
  }
  await page.route('**/api/settings/language', route => route.fulfill({
    json: { language: route.request().method() === 'GET' ? 'zh-CN' : 'en' },
  }))
  await page.route('**/api/schedules', route => route.fulfill({ json: { schedules: [] } }))
  await page.route('**/api/plugins', route => route.fulfill({ json: { plugins: [] } }))
  await page.route('**/api/mcp/servers', route => route.fulfill({ json: { servers: [] } }))
  await mount(<ChatPageHarness modelConfigured sessions={[sessionA]} />, { hooksConfig: { loadSavedLanguage: true } })
  const sidebar = page.locator('.chat-sidebar')
  await sidebar.getByRole('button', { name: sessionA.name, exact: true }).click()
  const section = sidebar.getByRole('combobox', { name: '内容区', exact: true })
  await expect(section).toHaveText('首页')
  await expect(sidebar.getByRole('button', { name: '插件', exact: true })).toHaveCount(0)
  await expect(section.locator('.sidebar-section-icon')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await section.press('Enter')
  await expect(page.getByRole('option')).toHaveText(['首页', '定时任务', '插件'])
  await expect(page.getByRole('option', { name: '首页', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('option', { name: '定时任务', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(section).toBeFocused()
  await expect(sidebar.getByRole('button', { name: '新会话', exact: true })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: '添加工作区', exact: true })).toBeVisible()
  await sidebar.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('combobox', { name: '语言' }).click()
  await page.getByRole('option', { name: 'English', exact: true }).click()
  await expect(page.getByRole('combobox', { name: 'Language' })).toBeEnabled()
  await page.keyboard.press('Escape')
  const englishSection = sidebar.getByRole('combobox', { name: 'Content area', exact: true })
  await expect(englishSection).toHaveText('Home')
  const newChat = sidebar.getByRole('button', { name: 'New chat', exact: true })
  await expect(newChat).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(sidebar.getByRole('button', { name: 'Plugins', exact: true })).toHaveCount(0)
  await expect(sidebar.getByRole('navigation', { name: 'Workspaces', exact: true })).toBeVisible()
  const workspaceLabel = sidebar.getByText('Workspace', { exact: true })
  await expect(workspaceLabel).toHaveCSS('text-transform', 'uppercase')
  await expect(workspaceLabel).toHaveCSS('font-size', '12px')
  await expect(sidebar.getByRole('button', { name: 'Add workspace', exact: true })).toBeVisible()
  await expect(sidebar.getByRole('button', { name: 'Settings', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Collapse sidebar', exact: true })).toBeVisible()
  await englishSection.click()
  const scheduled = page.getByRole('option', { name: 'Scheduled tasks', exact: true })
  await expect(scheduled).toBeEnabled()
  await expect(scheduled.locator('.sidebar-section-icon')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const home = page.getByRole('option', { name: 'Home', exact: true })
  const plugins = page.getByRole('option', { name: 'Plugins', exact: true })
  await expect(page.getByRole('option')).toHaveText(['Home', 'Scheduled tasks', 'Plugins'])
  await expect(home.locator('.sidebar-section-icon')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(plugins.locator('.sidebar-section-icon')).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await scheduled.click()
  await expect(englishSection).toHaveText('Scheduled tasks')
  const newTaskStyle = await readActionStyle(sidebar.getByRole('button', { name: 'New task', exact: true }))
  await englishSection.click()
  await plugins.click()
  await expect(englishSection).toHaveText('Plugins')
  const pluginIcon = englishSection.locator('.sidebar-section-icon')
  await expect(pluginIcon).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(pluginIcon).toHaveCSS('color', 'rgb(26, 26, 26)')
  await expect(pluginIcon).toHaveCSS('width', '16px')
  await expect(sidebar).toHaveCSS('background-color', 'rgb(247, 247, 245)')
  await expect(englishSection).toHaveCSS('height', '32px')
  await expect(pluginIcon.locator('svg.lucide-plug')).toHaveCSS('width', '16px')
  await expect(sidebar.getByRole('navigation', { name: 'Installed', exact: true })).toBeVisible()
  const catalog = sidebar.getByRole('button', { name: 'Official plugins', exact: true })
  await expect(catalog).toHaveAttribute('aria-current', 'page')
  await expect(catalog).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  const catalogStyle = await readActionStyle(catalog)
  await expect(sidebar.getByRole('button', { name: 'Back', exact: true })).toHaveCount(0)
  await expect(page.getByRole('region', { name: 'Plugins', exact: true })).toBeVisible()
  await englishSection.click()
  await expect(plugins).toHaveAttribute('aria-selected', 'true')
  await home.click()
  await expect(sidebar.getByRole('button', { name: sessionA.name })).toHaveAttribute('aria-current', 'page')
  await newChat.press('Enter')
  await expect(newChat).toHaveAttribute('aria-current', 'page')
  await expect(newChat).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  const newChatStyle = await readActionStyle(newChat)
  expect(newChatStyle).toMatchObject({
    fontSize: '14px', fontWeight: '500', lineHeight: '20px', radius: '8px',
    height: '32px', iconWidth: '16px', iconHeight: '16px', iconStroke: 1.5,
  })
  expect(catalogStyle).toEqual(newChatStyle)
  expect(newTaskStyle).toEqual({ ...newChatStyle, fontWeight: '400' })
})

test('侧栏在桌面及窄屏共用图标与文字对齐线，项目和会话在桌面等高', async ({ mount, page }) => {
  await mount(<ChatPageHarness modelConfigured sessions={Array.from({ length: 24 }, (_, index) => ({
    ...sessionA, id: `session-${index}`, name: `会话 ${index}`,
  }))} />)
  for (const width of [1280, 390]) {
    await page.setViewportSize({ width, height: 600 })
    if (width === 390) await page.getByRole('button', { name: '展开侧边栏' }).click()
    const sidebar = page.getByRole('complementary', { name: '侧栏' })
    const collapse = page.getByRole('button', { name: '收起侧边栏' }).locator('svg')
    const add = sidebar.getByRole('button', { name: '添加工作区' }).locator('svg')
    const project = sidebar.locator('.workspace-row')
    const projectAdd = project.getByRole('button', { name: '新建会话' })
    const home = sidebar.getByRole('combobox', { name: '内容区' })
    const newChat = sidebar.getByRole('button', { name: '新会话', exact: true })
    const conversation = sidebar.getByRole('button', { name: '会话 0', exact: true })
    const settings = sidebar.getByRole('button', { name: '设置', exact: true })
    const leadingIcons = [home.locator('.sidebar-section-icon svg'), newChat.locator('svg'), project.getByRole('button', { name: 'workspace' }).locator('svg'), settings.locator('svg')]
    const trailingIcons = [collapse, home.locator(':scope > svg'), add, projectAdd.locator('svg')]
    for (const icon of [...leadingIcons, ...trailingIcons]) {
      await expect(icon).toHaveCSS('width', '16px')
      await expect(icon).toHaveCSS('height', '16px')
    }
    const [leading, trailing, labels] = await Promise.all([
      Promise.all(leadingIcons.map(icon => icon.boundingBox())),
      Promise.all(trailingIcons.map(icon => icon.boundingBox())),
      Promise.all([
        home.getByText('首页', { exact: true }), newChat.getByText('新会话', { exact: true }),
        project.getByText('workspace', { exact: true }), conversation.locator('span'), settings.getByText('设置', { exact: true }),
      ].map(label => label.boundingBox())),
    ])
    for (const icon of leading) expect(icon!.x).toBeCloseTo(leading[0]!.x, 0)
    for (const icon of trailing) expect(icon!.x + icon!.width).toBeCloseTo(trailing[0]!.x + trailing[0]!.width, 0)
    for (const label of labels) expect(label!.x).toBeCloseTo(labels[0]!.x, 0)
    if (width === 1280) {
      await expect(project).toHaveCSS('height', '32px')
      await expect(conversation).toHaveCSS('height', '32px')
      await expect(projectAdd).toHaveCSS('opacity', '0')
      await project.hover()
      await expect(projectAdd).toHaveCSS('opacity', '1')
      await home.hover()
      await project.getByRole('button', { name: 'workspace' }).press('Tab')
      await expect(projectAdd).toBeFocused()
      await expect(projectAdd).toHaveCSS('opacity', '1')
    }
  }
})

test('工作区整行高亮，标题折叠列表，行尾新聊天不单独铺底也不切换折叠状态', async ({ mount, page }) => {
  await mount(<ChatPageHarness modelConfigured sessions={[sessionA]} />)
  const row = page.locator('.workspace-row')
  const title = row.getByRole('button', { name: 'workspace' })
  const create = row.getByRole('button', { name: '新建会话' })
  const session = page.getByRole('button', { name: sessionA.name })
  await session.click()
  await title.hover()
  await expect(row).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await expect(title).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(create).toHaveCSS('opacity', '1')
  await title.click()
  await expect(title).toHaveAttribute('aria-expanded', 'false')
  await expect(session).toBeHidden()
  await title.press('Enter')
  await expect(session).toHaveAttribute('aria-current', 'page')
  await create.hover()
  await expect(page.getByRole('tooltip')).toHaveText('新聊天')
  await expect(page.locator('.workspace-new-chat-tooltip')).toHaveAttribute('data-side', 'right')
  await expect(row).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await expect(create).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.mouse.down()
  await expect(create).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await page.mouse.up()
  await expect(title).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByRole('combobox', { name: '工作区' })).toHaveText('workspace')
  await page.mouse.move(500, 400)
  await expect(create).toHaveCSS('opacity', '0')
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
})

test('工作区目录不可用时仍可折叠，行尾按钮禁用并提示原因', async ({ mount, page }) => {
  await page.route('**/api/workspaces', route => route.fulfill({ json: {
    workspaces: [{ id: 'workspace-1', path: '/tmp/workspace', name: 'workspace', available: false }],
  } }))
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [sessionA] } }))
  await mount(<ChatPageHarness modelConfigured useWorkspaceApi />)
  const create = page.getByRole('button', { name: '新建会话' })
  await expect(create).toBeDisabled()
  await create.hover()
  await expect(page.getByRole('tooltip')).toHaveText('工作区目录不可用')
  await page.getByRole('button', { name: 'workspace', exact: true }).click()
  await expect(page.getByRole('button', { name: sessionA.name })).toBeHidden()
})

test('侧栏不横滚，收起后保留草稿和容量，展开后可以继续切换会话', async ({ mount, page }) => {
  const longName = '很长的会话标题'.repeat(12)
  await mount(<ChatPageHarness modelConfigured sessions={[{ ...sessionA, name: longName }, sessionB]} />)
  const sidebar = page.getByRole('complementary', { name: '侧栏' })
  const toggle = page.getByRole('button', { name: '收起侧边栏' })
  const workspaces = sidebar.getByRole('navigation', { name: '工作区' })
  await expect(toggle).toBeVisible({ timeout: 1500 })
  await sidebar.getByRole('button', { name: longName }).click()
  await expect(sidebar.getByRole('button', { name: '新建会话' })).toBeInViewport({ ratio: 1 })
  const conversations = sidebar.locator('.workspace-conversations')
  await expect(conversations).toHaveCSS('border-inline-start-width', '0px')
  const [first, second, newChat] = await Promise.all([
    conversations.getByRole('button', { name: longName }).boundingBox(),
    conversations.getByRole('button', { name: sessionB.name }).boundingBox(),
    sidebar.getByRole('button', { name: '新会话', exact: true }).boundingBox(),
  ])
  expect(first!.x).toBe(newChat!.x)
  expect(first!.width).toBe(newChat!.width)
  expect(second!.y - (first!.y + first!.height)).toBe(2)
  expect(await workspaces.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)

  const editor = page.getByRole('textbox', { name: '消息' })
  await editor.fill('侧栏收起前的草稿')
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
    connection: 'ready', slow: false, error: null,
    snapshot: { seq: 1, messages: [], activeContent: [], running: null, compactions: [],
      contextUsage: { tokens: 50, contextWindow: 100, breakdown: { systemTokens: 20, toolsTokens: 10, messageTokens: 20 } } },
  } })))
  const model = page.getByRole('combobox', { name: '模型', exact: true })
  const meter = page.getByRole('button', { name: '对话容量 50%' })
  const send = page.getByRole('button', { name: '发送', exact: true })
  expect((await model.boundingBox())!.x).toBeLessThan((await meter.boundingBox())!.x)
  expect((await meter.boundingBox())!.x).toBeLessThan((await send.boundingBox())!.x)
  await expect(page.getByText('/tmp/workspace', { exact: true })).toHaveCount(0)

  await toggle.press('Enter')
  const reopen = page.getByRole('button', { name: '展开侧边栏' })
  await expect(reopen).toBeFocused()
  await expect(sidebar).toBeHidden()
  const reopenBox = (await reopen.boundingBox())!
  expect((await page.getByRole('heading', { name: longName, exact: true }).boundingBox())!.x).toBeGreaterThanOrEqual(reopenBox.x + reopenBox.width)
  await expect(editor).toHaveText('侧栏收起前的草稿')
  await expect(meter).toBeVisible()
  await page.setViewportSize({ width: 390, height: 700 })
  await expect(reopen).toHaveAttribute('aria-haspopup', 'dialog')
  const title = (await page.getByRole('heading', { name: longName, exact: true }).boundingBox())!
  const exportButton = (await page.getByRole('button', { name: '导出对话' }).boundingBox())!
  expect(title.x + title.width).toBeLessThanOrEqual(exportButton.x)
  await page.setViewportSize({ width: 1280, height: 800 })
  await expect(reopen).not.toHaveAttribute('aria-haspopup', 'dialog')
  await reopen.press('Enter')
  await expect(sidebar.getByRole('button', { name: longName })).toHaveAttribute('aria-current', 'page')
  await sidebar.getByRole('button', { name: '会话 2' }).click()
  await expect(page.getByRole('heading', { name: '会话 2' })).toBeVisible()
  await expect(editor).toHaveText('')
})

test('新会话居中，键盘打开草稿，工作区入口共用一份草稿且首次发送才出现历史', async ({ mount, page }) => {
  const original = `  保留原文\n${'说明首条消息的背景。\n'.repeat(40)}第二行  `
  let view = { workspaces: [] as typeof workspace[] }
  const otherWorkspace = { ...workspace, id: 'workspace-2', path: '/tmp/白榆', name: '白榆' }
  const sessions: typeof sessionA[] = []
  const starts: StartSessionRequest[] = []
  let pickerCalls = 0
  let emptySessionRequests = 0
  await page.route('**/api/workspaces', route => route.fulfill({ json: view }))
  await page.route('**/api/workspaces/pick', route => {
    if (++pickerCalls === 1) return route.fulfill({ json: { cancelled: true } })
    const chosen = pickerCalls === 2 ? workspace : otherWorkspace
    view = { workspaces: [...view.workspaces, chosen] }
    return route.fulfill({ json: { cancelled: false, workspaceId: chosen.id, created: true, view } })
  })
  await page.route('**/api/sessions', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { sessions } })
    emptySessionRequests++
    return route.fulfill({ status: 405 })
  })
  await page.route('**/api/sessions/start', route => {
    const input: StartSessionRequest = route.request().postDataJSON()
    starts.push(input)
    const session = { ...sessionA, id: input.clientMessageId, workspaceId: input.workspaceId }
    sessions.push(session)
    return route.fulfill({ status: 202, json: {
      session,
      accepted: { kind: 'message', sessionId: session.id, clientMessageId: input.clientMessageId, userMessageId: 'first-user', acceptedSeq: 1 },
    } })
  })
  await mount(<ChatPageHarness messages={[original]} modelConfigured useWorkspaceApi />)
  const heading = page.getByRole('heading', { name: '今天想做什么？', exact: true })
  const workspaceSelect = page.getByRole('combobox', { name: '工作区', exact: true })
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const add = page.getByRole('button', { name: '添加工作区', exact: true })
  const newSession = page.getByRole('button', { name: '新会话', exact: true })
  const draftRow = page.getByRole('button', { name: '未发送的新会话', exact: true })
  const groupA = page.getByRole('group', { name: '青禾', exact: true })
  const groupB = page.getByRole('group', { name: '白榆', exact: true })
  const model = page.getByRole('combobox', { name: '模型', exact: true })
  await expect(heading).toBeVisible()
  await expect(heading).toHaveCSS('font-family', /^system-ui/)
  await expect(heading).toHaveCSS('font-size', '24px')
  await expect(heading).toHaveCSS('line-height', '32px')
  await expect(heading).toHaveCSS('font-weight', '400')
  await expect(workspaceSelect).toHaveCSS('font-size', '13px')
  const composer = page.locator('.message-input')
  await expect(composer).toHaveCSS('border-radius', '20px')
  await expect(composer).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  const addControl = composer.getByRole('button', { name: '添加', exact: true })
  await expect(addControl).toHaveCSS('width', '32px')
  await expect(addControl).toHaveCSS('height', '32px')
  await expect(addControl).toHaveCSS('border-radius', '50%')
  await expect(addControl.locator('svg')).toHaveCSS('width', '16px')
  await expect(addControl).toHaveCSS('border-top-width', '0px')
  await expect(addControl).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  for (const control of [composer.getByRole('combobox', { name: '权限', exact: true }), model]) {
    await expect(control).toHaveCSS('height', '32px')
    await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(control).toHaveCSS('border-top-width', '0px')
    await expect(control).toHaveCSS('box-shadow', 'none')
    await expect(control).toHaveCSS('font-size', '13px')
  }
  await expect(page.locator('.composer-stack img')).toHaveCount(0)
  await expect(workspaceSelect.locator('.new-session-folder')).toHaveCSS('width', '16px')
  const headingBox = (await heading.boundingBox())!
  const composerBox = (await composer.boundingBox())!
  const workspaceBox = (await page.locator('.new-session-workspace').boundingBox())!
  const contentBox = (await page.locator('.chat-main').boundingBox())!
  const modelBox = (await model.boundingBox())!
  const sendBox = (await send.boundingBox())!
  expect(composerBox.x + composerBox.width / 2).toBeCloseTo(contentBox.x + contentBox.width / 2, 0)
  expect((headingBox.y + composerBox.y + composerBox.height) / 2).toBeCloseTo(contentBox.y + contentBox.height / 2, -1)
  expect(headingBox.x + headingBox.width / 2).toBeCloseTo(composerBox.x + composerBox.width / 2, 0)
  expect(workspaceBox.x).toBe(composerBox.x)
  await expect(heading).toHaveCSS('text-align', 'center')
  expect(headingBox.y + headingBox.height).toBeLessThan(workspaceBox.y)
  expect(composerBox.y - (workspaceBox.y + workspaceBox.height)).toBe(8)
  expect(modelBox.x + modelBox.width).toBeLessThan(sendBox.x)
  expect(modelBox.y + modelBox.height / 2).toBeCloseTo(sendBox.y + sendBox.height / 2, 0)

  await editor.fill(original)
  await expect(send).toBeDisabled()
  const chooseWorkspace = async (name: string) => {
    await workspaceSelect.click()
    await page.getByRole('option', { name, exact: true }).click()
  }
  await chooseWorkspace('添加工作区…')
  await expect.poll(() => pickerCalls).toBe(1)
  await expect(workspaceSelect).toBeEnabled()
  await expect(workspaceSelect).toHaveText('选择工作区')
  await expect(groupA).toHaveCount(0)
  await chooseWorkspace('添加工作区…')
  await expect(workspaceSelect).toHaveText(workspace.name)
  await add.click()
  await expect(workspaceSelect).toHaveText(otherWorkspace.name)
  await expect(groupB.getByRole('button', { name: '未发送的新会话' })).toHaveCount(1)
  await groupA.getByRole('button', { name: '新建会话', exact: true }).press('Enter')
  await expect(workspaceSelect).toHaveText(workspace.name)
  await expect(groupA.getByRole('button', { name: '未发送的新会话' })).toHaveCount(1)
  await expect(draftRow).toHaveAttribute('aria-current', 'page')
  await expect(newSession).not.toHaveAttribute('aria-current')
  await newSession.press('Enter')
  await expect(newSession).toHaveAttribute('aria-current', 'page')
  await expect(draftRow).not.toHaveAttribute('aria-current')
  await draftRow.click()
  await expect(draftRow).toHaveAttribute('aria-current', 'page')
  await expect(newSession).not.toHaveAttribute('aria-current')
  await newSession.press('Enter')
  await expect(draftRow).toHaveCount(1)
  await expect(draftRow).toHaveText('新会话')
  await expect.poll(() => editor.evaluate(el => Array.from(el.children, node => node.textContent).join('\n'))).toBe(original)
  const readDraft = () => page.evaluate(key => localStorage.getItem(key), draftKey(newSessionDraft))
  await expect.poll(readDraft).toBe(original)
  expect(starts).toHaveLength(0)
  expect(emptySessionRequests).toBe(0)

  await chooseWorkspace(otherWorkspace.name)
  await expect(send).toBeEnabled()
  await expect(send).toHaveCSS('background-color', 'rgb(26, 26, 26)')
  await editor.press('Enter')
  const history = groupB.getByRole('button', { name: '会话 1', exact: true })
  await expect(history).toHaveAttribute('aria-current', 'page')
  expect(starts).toEqual([{ permissionMode: 'normal', workspaceId: otherWorkspace.id, provider: 'deepseek', modelId: 'deepseek-flash', clientMessageId: expect.any(String), text: original }])
  await expect(draftRow).toHaveCount(0)
  await expect(heading).toHaveCount(0)
  await expect.poll(readDraft).toBeNull()
  await page.evaluate(input => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      sessionId: input.clientMessageId, connection: 'ready', slow: false, error: null,
      snapshot: {
        seq: 1, running: null, compactions: [], contextUsage: null, activeContent: [],
        messages: [{ id: 'first-user', clientMessageId: input.clientMessageId, message: { role: 'user', content: input.text, timestamp: 1 } }],
      },
    } }))
  }, starts[0])
  await expect(page.getByRole('region', { name: '消息列表' }).locator('.message-text')).toHaveText(original)
  const scroll = page.locator('.chat-main')
  expect(await scroll.evaluate(el => el.scrollHeight - el.clientHeight)).toBeGreaterThan(100)
  await expect.poll(() => scroll.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThanOrEqual(1)

  await newSession.press('Enter')
  await expect(workspaceSelect).toHaveText(otherWorkspace.name)
  await expect(editor).toHaveText('')
  await editor.fill('下一段草稿')
  await history.click()
  await expect(history).toHaveAttribute('aria-current', 'page')
  await expect(editor).toHaveText('')
  await groupB.getByRole('button', { name: '新建会话', exact: true }).press('Enter')
  await expect(editor).toHaveText('下一段草稿')
  await expect(draftRow).toHaveCount(1)
  expect(starts).toHaveLength(1)
})

test('窄屏草稿仍可选择工作区和模型，发送按钮完整可见', async ({ mount, page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await mount(<ChatPageHarness modelConfigured sessions={[]} />)
  const workspaceSelect = page.getByRole('combobox', { name: '工作区', exact: true })
  const model = page.getByRole('combobox', { name: '模型', exact: true })
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const heading = page.getByRole('heading', { name: '今天想做什么？', exact: true })
  await expect(heading).toBeInViewport({ ratio: 1 })
  await expect(heading).toHaveCSS('font-size', '22px')
  const sidebarToggle = page.getByRole('button', { name: '展开侧边栏' })
  await sidebarToggle.press('Enter')
  const sidebar = page.getByRole('dialog', { name: '侧栏' })
  await expect(sidebar).toBeVisible()
  const section = sidebar.getByRole('combobox', { name: '内容区' })
  await section.click()
  await expect(page.getByRole('option', { name: '定时任务', exact: true })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(section).toBeFocused()
  const settings = sidebar.getByRole('button', { name: '设置' })
  await settings.click()
  const settingsDialog = page.getByRole('dialog', { name: '设置' })
  await expect(settingsDialog).toBeVisible()
  await expect(page.getByRole('dialog', { name: '侧栏', includeHidden: true })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(settingsDialog).toBeHidden()
  await expect(sidebarToggle).toBeFocused()
  await sidebarToggle.click()
  await settings.click()
  await settingsDialog.getByRole('button', { name: '模型', exact: true }).click()
  await settingsDialog.getByRole('button', { name: '编辑', exact: true }).click()
  const key = settingsDialog.getByLabel('API 密钥')
  await key.fill('unsaved-test-key')
  await page.setViewportSize({ width: 844, height: 390 })
  await expect(key).toHaveValue('unsaved-test-key')
  await page.setViewportSize({ width: 390, height: 700 })
  await expect(key).toHaveValue('unsaved-test-key')
  await page.keyboard.press('Escape')
  await expect(settingsDialog).toBeHidden()
  await expect(sidebarToggle).toBeFocused()
  await sidebarToggle.click()
  await sidebar.getByRole('button', { name: '新会话', exact: true }).click()
  await expect(sidebar).toBeHidden()
  await workspaceSelect.click()
  await page.getByRole('option', { name: 'workspace', exact: true }).click()
  await editor.fill('手机草稿\n第二行')
  await expect(workspaceSelect).toBeInViewport({ ratio: 1 })
  await expect(model).toBeInViewport({ ratio: 1 })
  await expect(editor).toBeInViewport({ ratio: 1 })
  await expect(send).toBeInViewport({ ratio: 1 })
  await expect(send).toBeEnabled()
  const composer = page.locator('.message-input')
  const add = composer.getByRole('button', { name: '添加', exact: true })
  const permission = composer.getByRole('combobox', { name: '权限', exact: true })
  await expect(add).toHaveCSS('width', '44px')
  await expect(add).toHaveCSS('height', '44px')
  await expect(permission).toHaveCSS('height', '44px')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth && document.documentElement.scrollHeight <= innerHeight)).toBe(true)
})

test('切换会话时从顶部阅读，并恢复草稿的空格和换行', async ({ mount, page }) => {
  const messages = Array.from({ length: 20 }, (_, i) => `历史消息 ${i}`)
  await mount(<ChatPageHarness messages={messages} modelConfigured sessions={[sessionA, sessionB]} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const scroll = page.locator('.chat-main')
  const a = page.getByRole('button', { name: '会话 1', exact: true })
  const b = page.getByRole('button', { name: '会话 2', exact: true })
  const text = '  先跑测试\n再整理结果  '
  const readDraft = () => editor.evaluate(el => Array.from(el.children, node => node.textContent).join('\n'))
  await a.click()
  await editor.fill(text)
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), draftKey(sessionA.id))).toBe(text)
  expect(await scroll.evaluate(el => (el.scrollTop = 350, el.scrollTop))).toBeGreaterThan(0)
  await b.click()
  await expect(editor).toHaveText('')
  expect(await scroll.evaluate(el => el.scrollTop)).toBe(0)
  await editor.fill('检查 README')
  await a.click()
  await expect.poll(readDraft).toBe(text)
  await b.click()
  await expect(editor).toHaveText('检查 README')
  await expect.poll(() => page.evaluate(key => localStorage.getItem(key), recentSessionKey)).toBe(sessionB.id)
})

test('浏览器存储不可用时来回切换仍可继续编辑本页草稿', async ({ mount, page }) => {
  await page.evaluate(() => {
    const deny = () => { throw new DOMException('拒绝', 'SecurityError') }
    Storage.prototype.getItem = deny
    Storage.prototype.setItem = deny
    Storage.prototype.removeItem = deny
  })
  await mount(<ChatPageHarness modelConfigured sessions={[sessionA, sessionB]} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const a = page.getByRole('button', { name: '会话 1', exact: true })
  const b = page.getByRole('button', { name: '会话 2', exact: true })
  await a.click()
  await editor.fill('本页保留')
  await b.click()
  await expect(editor).toHaveText('')
  await a.click()
  await expect(editor).toHaveText('本页保留')
  await expect(page.getByText('浏览器存储不可用，草稿可在本页保留，重新打开后无法恢复。')).toBeVisible()
})

test('02 首发保存被拒绝时，输入区保留草稿和提示', async ({ mount, page }) => {
  await page.clock.install()
  await page.route('**/api/workspaces', route => route.fulfill({ json: { workspaces: [workspace] } }))
  await page.route('**/api/sessions', route => route.fulfill({ json: { sessions: [] } }))
  await page.route('**/api/sessions/start', route => route.fulfill({
    status: 507, json: { code: 'save_rejected', error: '磁盘空间不足，未保存' },
  }))
  await mount(<ChatPageHarness useWorkspaceApi modelConfigured />)
  await page.getByRole('combobox', { name: '工作区', exact: true }).click()
  await page.getByRole('option', { name: workspace.name, exact: true }).click()
  const permission = page.locator('.composer-actions').getByRole('combobox', { name: '权限', exact: true })
  await permission.click()
  await page.getByRole('option', { name: '只读', exact: true }).click()
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill('读取 README.md')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  const notice = page.locator('.message-input').getByRole('alert')
  await expect(notice).toHaveText('会话保存失败 · 磁盘空间不足，未保存')
  await expect(editor).toHaveText('读取 README.md')
  await expect(permission).toHaveText('只读')
  await expect(page.getByRole('button', { name: '会话 1', exact: true })).toHaveCount(0)
  await page.clock.runFor(3000)
  await expect(notice).toBeVisible()
  await expect(editor).toHaveText('读取 README.md')
  await expect(permission).toHaveText('只读')
})

test('28 历史读取失败时保留已有消息和草稿，收到完整快照后恢复', async ({ mount, page }) => {
  await mount(<ChatPageHarness messages={['已显示的历史']} modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await expect(page.locator('.chat-page')).toHaveAttribute('data-session-id', 'session-a')
  await editor.fill('继续')
  await expect(send).toBeEnabled()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', snapshot: null, slow: false, error: '无法读取完整会话历史，请重试',
    } }))
  })
  const historyError = page.locator('.chat-main > .region-feedback')
  await expect(historyError.getByRole('alert')).toContainText('无法读取完整会话历史')
  await expect(page.getByRole('region', { name: '消息列表' })).toContainText('已显示的历史')
  await expect(editor).toHaveText('继续')
  await expect(send).toBeDisabled()
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null,
      snapshot: { seq: 1, running: null, activeContent: [], compactions: [], contextUsage: null,
        messages: [{ id: 'saved', message: { role: 'user', content: '完整原文', timestamp: 1 } }] },
    } }))
  })
  await expect(page.getByRole('region', { name: '消息列表' })).toContainText('完整原文')
  await expect(historyError).toHaveCount(0)
  await expect(send).toBeEnabled()
})

test('模型提供方配置异常只阻塞对应会话，恢复后保留草稿', async ({ mount, page }) => {
  const kimi = { id: 'kimi-k3', name: 'Kimi K3', provider: 'moonshotai-cn', api: 'openai-completions', contextWindow: 400_000, maxTokens: 100_000 }
  const deepSeek = { id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 100_000, maxTokens: 8_000 }
  let healthy = false
  await page.route('**/api/models', route => {
    const status = healthy ? { state: 'configured' } : { state: 'error', message: 'Kimi 密钥加载失败。' }
    return route.fulfill({ json: {
      configVersion: 'test-version',
      models: healthy ? [deepSeek, kimi] : [deepSeek],
      providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' } }, { id: kimi.provider, name: 'Moonshot AI', kind: 'builtin', authMethods: ['api_key'], status }],
      defaultSelection: { provider: 'deepseek', modelId: deepSeek.id },
    } })
  })
  await page.setViewportSize({ width: 390, height: 700 })
  await page.evaluate(key => localStorage.setItem(key, 'session-a'), recentSessionKey)
  await mount(<ChatPageHarness modelConfigured useModelApi sessions={[sessionA, sessionB]} modelSelections={{
    'session-a': { provider: kimi.provider, modelId: kimi.id },
    'session-b': { provider: 'deepseek', modelId: deepSeek.id },
  }} />)

  const feedback = page.locator('.composer-stack')
  const text = '无法读取或验证模型提供方的凭据，请检查模型设置。'
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await editor.fill('授权恢复后的原草稿')
  await expect(feedback.getByRole('alert')).toHaveText(text)
  await expect(feedback.getByText('Kimi 密钥加载失败。')).toHaveCount(0)
  await expect(send).toBeDisabled()
  await expect(feedback.getByRole('button', { name: '前往模型设置' })).toBeInViewport({ ratio: 1 })
  await feedback.getByRole('button', { name: '前往模型设置' }).click()
  await expect(page.getByRole('dialog').getByRole('button', { name: '模型', exact: true })).toHaveAttribute('aria-current', 'true')
  await page.keyboard.press('Escape')
  await expect(feedback.getByRole('alert')).toHaveText(text)

  await page.setViewportSize({ width: 1280, height: 800 })
  await page.getByRole('button', { name: sessionB.name, exact: true }).click()
  await expect(feedback.getByText(text)).toHaveCount(0)
  await expect(editor).toBeEmpty()
  await page.getByRole('button', { name: sessionA.name, exact: true }).click()
  await expect(editor).toHaveText('授权恢复后的原草稿')
  await expect(feedback.getByRole('alert')).toHaveText(text)
  await editor.focus()
  healthy = true
  await page.evaluate(() => window.dispatchEvent(new Event('chat-test-models')))
  await expect(feedback.getByText(text)).toHaveCount(0)
  await expect(editor).toBeFocused()
  await expect(editor).toHaveText('授权恢复后的原草稿')
  await expect(send).toBeEnabled()
})

test('超限压缩由页面状态显示，本轮详情在压缩和恢复时隐藏', async ({ mount, page }) => {
  await mount(<ChatPageHarness messages={['任务']} />)
  const messages = page.getByRole('region', { name: '消息列表' })
  await expect(messages).toContainText('任务')
  const status = page.locator('header').getByRole('status')
  for (const phase of ['compaction', 'model'] as const) {
    await page.evaluate(phase => {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: { connection: 'ready', slow: false, error: null,
        snapshot: { seq: 1, messages: [{ id: 'u', message: { role: 'user', content: '任务', timestamp: 1 } },
          { id: 'a', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
            timestamp: 2, stopReason: 'error', errorCode: 'context_overflow', content: [] } }],
        running: { kind: 'task', runId: 'u', assistantMessageId: 'a', phase, activeTools: [] }, compactions: [], contextUsage: null, activeContent: [] },
      } }))
    }, phase)
    await expect(status).toHaveText(phase === 'compaction' ? '正在压缩对话…' : '正在生成回答…')
    await expect(page.locator('[data-run-detail]')).toHaveCount(0)
    await expect(messages).not.toContainText('回答生成失败')
  }
})

test('截图或文件粘贴不接管普通文字，PDF 显示支持格式', async ({ mount, page }) => {
  await mount(<ChatPageHarness modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.focus()

  await editor.evaluate(root => {
    const data = new DataTransfer()
    data.setData('text/plain', '保留正文\n第二行')
    root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await expect(editor).toHaveText('保留正文第二行')
  await editor.evaluate(root => {
    const data = new DataTransfer()
    data.items.add(new File(['%PDF'], 'report.pdf', { type: 'application/pdf' }))
    root.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }))
  })
  await expect(page.getByRole('alert')).toContainText('支持 PNG、JPG、WebP 图片，以及 TXT、Markdown、CSV、JSON 和 UTF-8 源代码。')
  await expect(editor).toHaveText('保留正文第二行')
  await expect(page.getByText('report.pdf')).toHaveCount(0)
})

test('@ 候选优先显示同工作区，最多选择三个不同的会话', async ({ mount, page }) => {
  const session = (id: string, name: string, workspaceId = 'workspace-1') => ({ id, name, workspaceId, createdAt: '2026-11-18T08:00:00Z' })
  await page.evaluate(key => localStorage.setItem(key, 'session-a'), recentSessionKey)
  await mount(<ChatPageHarness modelConfigured sessions={[
    session('session-a', '当前会话'), session('session-e', '另一工作区', 'workspace-2'),
    session('session-b', '服务启动'), session('session-c', '测试结果'), session('session-d', '上线过程'),
  ]} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const menu = page.getByRole('listbox', { name: '引用会话' })
  const choose = async (name: string) => {
    await editor.pressSequentially('@')
    await menu.getByRole('option', { name: `Session · ${name}`, exact: true }).click()
  }
  await editor.pressSequentially('@')
  await expect(menu.getByRole('option').first()).toHaveText('Session · 服务启动')
  await expect(menu.getByRole('option', { name: 'Session · 当前会话' })).toHaveCount(0)
  await menu.getByRole('option', { name: 'Session · 服务启动', exact: true }).click()
  await choose('服务启动')
  await choose('测试结果')
  await choose('上线过程')
  await choose('另一工作区')
  await expect(page.getByRole('alert')).toContainText('一条消息最多引用 3 个会话')
  const references = page.getByRole('group', { name: '已引用会话' })
  await expect(references.getByRole('button')).toHaveCount(3)
  await expect(references).not.toContainText('另一工作区')
  await editor.pressSequentially('/')
  await expect(page.getByRole('option', { name: /compact/ })).toBeVisible()
})

test('待审计划来自服务端状态，继续讨论后聚焦输入框', async ({ mount, page }) => {
  await page.route('**/api/sessions/session-a/plan/review', async route => {
    expect(route.request().postDataJSON()).toEqual({ planId: 'assistant-plan', action: 'discuss' })
    await route.fulfill({ status: 200, json: {} })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const update = (state: 'review' | 'planning') => page.evaluate(state => {
    const plan = state === 'review' ? { state, assistantMessageId: 'assistant-plan', steps: ['查看日志', '复查错误'] } : { state }
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null, snapshot: {
        seq: state === 'review' ? 1 : 2, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [], permissionMode: 'normal', plan,
      },
    } }))
  }, state)
  await expect(page.getByRole('button', { name: '确认执行' })).toHaveCount(0)
  await update('review')
  const card = page.getByRole('region', { name: '待确认计划' })
  await expect(card.getByRole('listitem')).toHaveText(['查看日志', '复查错误'])
  await expect(card.getByRole('button')).toHaveCount(2)
  const discussed = page.waitForResponse('**/api/sessions/session-a/plan/review')
  await card.getByRole('button', { name: '去聊天里说' }).click()
  await discussed
  await update('planning')
  await expect(card).toBeHidden()
  await expect(editor).toBeFocused()
  await expect(page.getByRole('button', { name: '退出计划模式', exact: true })).toBeVisible()
})

test('移除上传中的文件后忽略晚到回执，失败附件重试成功后按有效 ID 发送', async ({ mount, page }) => {
  let releaseUpload!: () => void
  const delayedUpload = new Promise<void>(resolve => { releaseUpload = resolve })
  let attempts = 0
  await page.route('**/api/attachments?*', async route => {
    const name = route.request().headers()['x-attachment-name']
    expect(new URL(route.request().url()).searchParams.get('sessionId')).toBe('session-a')
    if (name === 'removed.png') {
      await delayedUpload
      await route.fulfill({ json: { id: 'removed', name, size: 9, mediaType: 'image/png' } }).catch(() => undefined)
      return
    }
    if (++attempts === 1) {
      await route.fulfill({ status: 500, json: { error: '上传暂时不可用' } })
      return
    }
    await route.fulfill({ json: { id: 'current', name, size: 24, mediaType: 'text/plain' } })
  })
  let sent: { clientMessageId: string; text: string; attachmentIds: string[] } | undefined
  let acceptSend!: () => void
  const delayedSend = new Promise<void>(resolve => { acceptSend = resolve })
  await page.route('**/api/messages', async route => {
    sent = route.request().postDataJSON()
    await delayedSend
    await route.fulfill({ status: 202, json: { sessionId: 'session-a', userMessageId: 'accepted', clientMessageId: sent!.clientMessageId, acceptedSeq: 1, kind: 'message' } })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  const drafts = page.getByRole('group', { name: '待发送附件' })
  await editor.fill('分析正文')
  await page.locator('input[type=file]').setInputFiles([
    { name: 'removed.png', mimeType: 'image/png', buffer: Buffer.from('mock-png') },
    { name: 'log.txt', mimeType: 'text/plain', buffer: Buffer.from('mock-log') },
  ])
  await expect(drafts.getByRole('img', { name: 'removed.png' })).toBeVisible()
  await drafts.getByRole('button', { name: '移除 removed.png' }).click()
  releaseUpload()
  const retry = drafts.getByRole('button', { name: '重试 log.txt' })
  await expect(retry).toBeVisible()
  await expect(retry).toHaveAccessibleDescription('上传暂时不可用')
  await expect(drafts.getByRole('alert')).toHaveText('log.txt上传失败 · 重试')
  await expect(send).toBeDisabled()
  await expect(editor).toHaveText('分析正文')
  await drafts.getByRole('link', { name: 'log.txt', exact: true }).press('Tab')
  await expect(retry).toBeFocused()
  await expect(retry).toHaveCSS('outline-style', 'none')
  expect(await retry.evaluate(button => getComputedStyle(button, '::after').opacity)).toBe('1')
  await retry.press('Enter')
  await expect(send).toBeEnabled()
  await expect(drafts.getByRole('alert')).toHaveCount(0)
  await expect(drafts.getByRole('img', { name: 'removed.png' })).toHaveCount(0)
  await send.click()
  await expect.poll(() => sent?.attachmentIds).toEqual(['current'])
  await expect(editor).toHaveText('分析正文')
  await expect(drafts).toBeVisible()
  acceptSend()
  await expect(editor).toBeEmpty()
  await expect(drafts).toHaveCount(0)
})

test('附件体积被拒绝时，原位显示具体限制', async ({ mount, page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  await page.route('**/api/attachments?*', route => route.fulfill({
    status: 413, json: { error: '单个附件最多 50 MiB' },
  }))
  await mount(<ChatPageHarness modelConfigured />)
  await page.locator('input[type=file]').setInputFiles({
    name: 'large.log', mimeType: 'text/plain', buffer: Buffer.from('test content'),
  })
  const card = page.getByRole('group', { name: '待发送附件' }).getByRole('alert')
  await expect(card.getByText('单个附件最多 50 MiB', { exact: true })).toBeVisible()
  await expect(card.getByText('上传失败', { exact: true })).toHaveCount(0)
})

test('引用读取失败时保留原草稿，未收到回执时用同一编号和引用重试', async ({ mount, page }) => {
  const sessions = [
    { id: 'session-a', name: '当前会话', workspaceId: 'workspace-1', createdAt: '2026-11-18T08:00:00Z' },
    { id: 'source', name: '源会话', workspaceId: 'workspace-1', createdAt: '2026-11-18T08:00:00Z' },
  ]
  const submissions: { clientMessageId: string; text: string; referenceSessionIds: string[] }[] = []
  await page.route('**/api/messages', async route => {
    const input = route.request().postDataJSON()
    submissions.push(input)
    if (submissions.length === 1) {
      await route.fulfill({ status: 400, json: { error: '无法读取引用会话，请重试或移除此引用' } })
    } else if (submissions.length === 2) {
      await route.abort('failed')
    } else {
      await route.fulfill({ status: 202, json: { kind: 'message', sessionId: 'session-a', userMessageId: 'accepted', clientMessageId: input.clientMessageId, acceptedSeq: 1 } })
    }
  })
  await page.evaluate(key => localStorage.setItem(key, 'session-a'), recentSessionKey)
  await mount(<ChatPageHarness modelConfigured sessions={sessions} />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.pressSequentially('@')
  await page.getByRole('option', { name: 'Session · 源会话' }).click()
  await editor.fill('服务是如何启动的？')
  await editor.press('Enter')
  await expect(page.getByRole('alert')).toContainText('无法读取引用会话')
  await expect(editor).toHaveText('服务是如何启动的？')
  await expect(page.getByRole('group', { name: '已引用会话' })).toContainText('源会话')

  await editor.press('Enter')
  await page.getByRole('button', { name: '重试发送', exact: true }).click()
  await expect(editor).toBeEmpty()
  await expect(page.getByRole('group', { name: '已引用会话' })).toHaveCount(0)
  expect(submissions).toHaveLength(3)
  expect(submissions[1]).toEqual(submissions[2])
  expect(submissions[2]).toMatchObject({ text: '服务是如何启动的？', referenceSessionIds: ['source'] })
})

test('草稿进入计划时复用已创建的会话，失败保留命令可重试', async ({ mount, page }) => {
  let creates = 0
  let submissions = 0
  await page.route('**/api/sessions', async route => {
    creates++
    await route.fulfill({ status: 201, json: {
      id: 'created-after-plan', name: '新会话', workspaceId: 'workspace-1', createdAt: '2026-11-18T08:00:00Z',
    } })
  })
  await page.route('**/api/model-selection', route => route.fulfill({ status: 200, json: { modelId: 'deepseek-flash', provider: 'deepseek' } }))
  await page.route('**/api/messages', route => {
    const input = route.request().postDataJSON()
    expect(input).toMatchObject({ text: '/plan', sessionId: 'created-after-plan' })
    submissions++
    return submissions === 1
      ? route.fulfill({ status: 500, json: { error: '请求失败，请重试' } })
      : route.fulfill({ status: 202, json: { kind: 'handled', sessionId: input.sessionId, clientMessageId: input.clientMessageId, notices: [] } })
  })
  await mount(<ChatPageHarness modelConfigured />)
  const workspace = page.getByRole('group', { name: 'workspace', exact: true })
  await workspace.getByRole('button', { name: '新建会话', exact: true }).click()
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  const send = page.getByRole('button', { name: '发送', exact: true })
  await editor.fill('/plan')
  await expect(send).toBeEnabled()
  await editor.press('Enter')
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(editor).toHaveText('/plan')
  await expect(send).toBeEnabled()
  await editor.press('Enter')
  await expect(page.locator('.chat-page')).toHaveAttribute('data-session-id', 'created-after-plan')
  expect(creates).toBe(1)
  expect(submissions).toBe(2)
})

test('定时任务记住所选会话，行尾菜单只显示管理操作', async ({ mount, page }) => {
  const owner = { id: 'session-a', workspaceId: 'workspace-1', name: '计划来源', createdAt: '2026-11-18T08:00:00Z' }
  const other = { ...owner, id: 'other-session', name: '其他会话' }
  let enabled = true
  await page.route('**/api/workspaces', route => route.fulfill({ json: {
    workspaces: [{ id: owner.workspaceId, name: 'workspace', path: '/tmp/workspace', available: true }],
  } }))
  await page.route('**/api/sessions', route => route.fulfill({ json: {
    sessions: [{ ...owner, hasScheduledTask: enabled }, other],
  } }))
  await page.route('**/api/schedules', route => route.fulfill({ json: { schedules: [{
    id: 'schedule-1', sessionId: owner.id, workspaceId: owner.workspaceId, prompt: '汇总项目结果',
    timezone: 'Asia/Shanghai', schedule: { kind: 'weekly', weekdays: [1, 3], time: '09:00' },
    status: enabled ? 'enabled' : 'paused', sessionMode: 'reuse',
    nextRunAt: enabled ? Date.parse('2026-11-23T01:00:00Z') : null,
  }] } }))
  await mount(<ChatPageHarness useWorkspaceApi modelConfigured />)
  const ownerRow = page.getByRole('button', { name: owner.name, exact: true })
  await expect(ownerRow).toHaveAccessibleDescription('有重复定时任务')
  const otherRow = page.getByRole('button', { name: other.name, exact: true })
  await expect(otherRow).not.toHaveAccessibleDescription('有重复定时任务')

  const section = page.getByRole('combobox', { name: '内容区' })
  await section.click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  const plans = page.getByRole('main', { name: '定时任务', exact: true })
  await expect(plans).toBeVisible()
  const task = page.getByRole('button', { name: /^计划来源/ })
  const actions = page.getByRole('button', { name: '管理定时任务：计划来源', exact: true })
  await expect(task).toContainText(owner.name)
  await expect(task).not.toContainText('汇总项目结果')
  const row = task.locator('..')
  await actions.hover()
  await expect(row).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(actions).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await actions.click()
  await expect(page.getByRole('menuitem', { name: '编辑', exact: true })).toBeVisible()
  await expect(plans).toBeVisible()
  await page.keyboard.press('Escape')
  await task.click()
  await expect(task).toHaveAttribute('aria-current', 'true')
  await expect(row).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()
  await expect(plans).toBeHidden()
  await actions.hover()
  await expect(actions).toHaveCSS('background-color', 'rgb(222, 222, 219)')
  await actions.click()
  await expect(page.getByRole('menuitem')).toHaveText(['暂停', '立即运行', '编辑', '删除'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()

  await expect(task).toHaveAttribute('aria-current', 'true')
  await section.click()
  await page.getByRole('option', { name: '首页', exact: true }).click()
  await otherRow.click()
  await expect(page.getByRole('heading', { name: other.name, exact: true })).toBeVisible()
  await section.click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  await expect(task).toHaveAttribute('aria-current', 'true')
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()
  await section.click()
  await page.getByRole('option', { name: '首页', exact: true }).click()
  await expect(page.getByRole('heading', { name: other.name, exact: true })).toBeVisible()
  enabled = false
  owner.name = '会话已改名'
  await page.evaluate(() => {
    for (const connection of ['disconnected', 'ready']) {
      window.dispatchEvent(new CustomEvent('chat-test-state', { detail: { connection, snapshot: null, slow: false, error: null } }))
    }
  })
  const renamedOwner = page.getByRole('button', { name: owner.name, exact: true })
  await expect(renamedOwner).toBeVisible()
  await expect(renamedOwner).not.toHaveAccessibleDescription('有重复定时任务')
  await renamedOwner.click()
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()

  await page.setViewportSize({ width: 375, height: 720 })
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await section.click()
  await page.getByRole('option', { name: '定时任务', exact: true }).click()
  await expect(page.getByRole('dialog', { name: '侧栏' })).toBeHidden()
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await page.getByRole('button', { name: '新建任务', exact: true }).click()
  const createDialog = page.getByRole('dialog', { name: '设置定时任务', exact: true })
  await expect(createDialog).toBeVisible()
  await expect(page.getByRole('dialog', { name: '侧栏' })).toBeHidden()
  await createDialog.getByRole('button', { name: '取消', exact: true }).click()
  await expect(createDialog).toBeHidden()
  await expect(page.getByRole('button', { name: '展开侧边栏' })).toBeFocused()
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await page.getByRole('region', { name: '已暂停', exact: true }).getByRole('button', { name: /^会话已改名/ }).click()
  await expect(page.getByRole('dialog', { name: '侧栏' })).toBeHidden()
  await expect(page.getByRole('heading', { name: owner.name, exact: true })).toBeVisible()
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await page.getByRole('button', { name: '管理定时任务：会话已改名', exact: true }).click()
  await expect(page.getByRole('menuitem', { name: '恢复', exact: true })).toBeVisible()
  await page.getByRole('menuitem', { name: '删除', exact: true }).click()
  const deleteDialog = page.getByRole('dialog', { name: '删除定时任务', exact: true })
  await deleteDialog.getByRole('button', { name: '关闭', exact: true }).click()
  await expect(deleteDialog).toBeHidden()
  await expect(page.getByRole('button', { name: '展开侧边栏' })).toBeFocused()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(375)
})

for (const method of ['Tab', '点击命令', 'Enter'] as const) {
  test(`忙碌会话用 ${method} 提交 /stop，正文不进入聊天或队列`, async ({ mount, page }) => {
    let stops = 0
    const submitted: unknown[] = []
    await page.route('**/api/messages', async route => {
      submitted.push(route.request().postDataJSON())
      await route.fulfill({ status: 500 })
    })
    await page.route('**/api/sessions/session-a/stop', async route => {
      expect(route.request().method()).toBe('POST')
      stops++
      await route.fulfill({ json: { stopped: 1, completed: 0, unconfirmed: 0 } })
    })
    await page.route('**/api/workspaces/workspace-1/skills', route => route.fulfill({ json: { complete: true, skills: [] } }))
    await mount(<ChatPageHarness messages={['在途任务']} modelConfigured />)
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null, snapshot: { seq: 1, permissionMode: 'normal', messages: [],
        running: { kind: 'task', runId: 'active-run', phase: 'requesting', activeTools: [] }, compactions: [], contextUsage: null, activeContent: [] },
    } })))
    await expect(page.getByRole('button', { name: '中止', exact: true })).toBeEnabled()
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    if (method === 'Enter') {
      await editor.fill('/stop 然后改 README')
      await editor.dispatchEvent('compositionstart')
      await editor.press('Enter')
      await expect(editor).toHaveText('/stop 然后改 README')
      expect(stops).toBe(0)
      await editor.dispatchEvent('compositionend')
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
      await editor.press('Enter')
    } else {
      await editor.pressSequentially('/st')
      const option = page.getByRole('option', { name: /\/stop/ })
      await expect(option).toHaveAttribute('aria-selected', 'true')
      if (method === 'Tab') await editor.press('Tab')
      else await option.click()
    }
    await expect(page.getByRole('status').filter({ hasText: '已停止 1 项' })).toBeVisible()
    await expect(editor).toHaveText('')
    expect(stops).toBe(1)
    expect(submitted).toEqual([])
    await expect(page.getByText('然后改 README')).toHaveCount(0)
  })
}

test('普通问题中提到 /stop 时把原文交给聊天', async ({ mount, page }) => {
  const submitted: unknown[] = []
  let stops = 0
  await page.route('**/api/messages', async route => {
    submitted.push(route.request().postDataJSON())
    await route.fulfill({ status: 500 })
  })
  await page.route('**/api/sessions/session-a/stop', async route => {
    stops++
    await route.fulfill({ json: { stopped: 0, completed: 0, unconfirmed: 0 } })
  })
  await mount(<ChatPageHarness messages={['历史']} modelConfigured />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await expect(page.getByText('历史', { exact: true })).toBeVisible()
  await editor.fill('解释 /stop 怎么用')
  await editor.press('Enter')
  await expect.poll(() => submitted).toMatchObject([{ sessionId: 'session-a', text: '解释 /stop 怎么用' }])
  expect(stops).toBe(0)
})

test('子 Agent 停止请求携带卡片所见轮次，等待服务端更新后显示已停止', async ({ mount, page }) => {
  let finishStop!: () => void
  const stopGate = new Promise<void>(resolve => { finishStop = resolve })
  let stopBody: unknown
  await page.route('**/api/sessions/session-a/subagents/child-a/stop', async route => {
    stopBody = route.request().postDataJSON()
    await stopGate
    await route.fulfill({ json: { status: 'aborted' } })
  })
  await page.route('**/api/sessions/session-a/jobs', route => route.fulfill({ json: { sessionId: 'session-a', jobs: [] } }))
  await mount(<ChatPageHarness messages={['历史']} modelConfigured />)
  const update = (status: 'running' | 'aborted') => page.evaluate(status => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: null, snapshot: { seq: status === 'running' ? 1 : 2, permissionMode: 'normal',
        messages: [], running: null, compactions: [], contextUsage: null, activeContent: [],
        subagents: [{ sessionId: 'child-a', runId: 'seen-run', name: 'A', status },
          { sessionId: 'child-b', runId: 'other-run', name: 'B', status: 'running' }] },
    } }))
  }, status)
  try {
    await update('running')
    await page.getByRole('button', { name: '任务', exact: true }).click()
    const panel = page.getByRole('region', { name: '任务', exact: true })
    const stopA = panel.getByRole('button', { name: '停止 A', exact: true })
    const stopB = panel.getByRole('button', { name: '停止 B', exact: true })
    await stopA.focus()
    await expect(page.getByRole('tooltip')).toHaveText('停止')
    await stopA.click()
    await expect.poll(() => stopBody).toEqual({ runId: 'seen-run' })
    await expect(stopA).toBeDisabled()
    await expect(stopB).toBeEnabled()
    const stopped = page.waitForResponse('**/api/sessions/session-a/subagents/child-a/stop')
    finishStop()
    await stopped
    await update('aborted')
    await expect(panel.getByText('已停止', { exact: true })).toBeVisible()
    await expect(stopB).toBeEnabled()
  } finally {
    finishStop()
  }
})
