import { test, expect } from '@playwright/experimental-ct-react'
import { draftKey, recentSessionKey } from '../chat/drafts'
import { ChatPageHarness } from '../test/ChatPageHarness'

const hairline = /rgb\(222, 222, 219\) 0px 0px 0px 0\.5px inset/

test.beforeEach(async ({ page }) => {
  await page.route('**/api/settings/question-wait', route => route.fulfill({ json: { timeout: 120 } }))
  await page.route('**/api/web/settings', route => route.fulfill({
    json: {
      searchProvider: 'tavily', fetchProvider: 'tavily',
      providers: [{ id: 'tavily', name: 'Tavily', capabilities: ['search', 'fetch'], status: { state: 'missing' } }],
    },
  }))
})

test('桌面切换分类保持弹窗尺寸，窄屏铺满窗口且长内容独立滚动', async ({ mount, page }) => {
  await mount(<ChatPageHarness />)
  const home = page.getByRole('combobox', { name: '内容区', exact: true })
  await expect(home).toHaveCSS('box-shadow', hairline)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog', { name: '设置' })
  const nav = dialog.getByRole('navigation')
  const close = dialog.getByRole('button', { name: '关闭设置' })
  const frame = await dialog.boundingBox()
  const closePosition = await close.boundingBox()
  expect(frame).toMatchObject({ width: 800, height: 600 })
  await expect(dialog).toHaveCSS('border-radius', '12px')
  await expect(nav.getByRole('button').first()).toHaveCSS('height', '32px')
  await expect(nav.getByRole('button').first()).toHaveCSS('font-weight', '500')
  const title = await dialog.getByRole('heading', { name: '设置', exact: true }).boundingBox()
  const headerCenter = closePosition!.y + closePosition!.height / 2
  expect(title!.y + title!.height / 2).toBe(headerCenter)
  await expect(close).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await close.hover()
  await expect(close).toHaveCSS('background-color', 'rgb(240, 240, 238)')

  await expect(nav.getByRole('button').first()).toBeFocused()
  await expect(nav.getByRole('button').first()).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  const web = nav.getByRole('button', { name: '配置', exact: true })
  await web.hover()
  await expect(web).toHaveCSS('background-color', 'rgb(240, 240, 238)')

  const checkHeading = async (name: string) => {
    const heading = dialog.getByRole('heading', { name, exact: true })
    await expect(heading).toBeVisible()
    const box = (await heading.boundingBox())!
    expect(box.y + box.height / 2).toBe(headerCenter)
    return box.x
  }
  const headingStart = await checkHeading('通用设置')
  const general = dialog.getByRole('region', { name: '通用设置', exact: true }).getByRole('combobox')
  await expect(general).toHaveCount(3)
  const language = dialog.locator('#settings-language')
  await expect(language).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(language).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)')
  await expect(language).toHaveCSS('box-shadow', hairline)
  for (const control of [language, close]) await expect(control).toHaveCSS('border-radius', '8px')
  await expect(language).toHaveCSS('height', '36px')
  await expect(language).toHaveCSS('font-size', '13px')
  await expect(language).toHaveCSS('font-weight', '400')
  const generalChoice = (await general.first().boundingBox())!
  for (const choice of await general.all()) {
    expect(await choice.boundingBox()).toMatchObject({ x: generalChoice.x, width: generalChoice.width })
  }

  for (const name of ['配置', '个性化', '模型']) {
    await nav.getByRole('button', { name, exact: true }).click()
    expect(await checkHeading(name)).toBe(headingStart)
    expect(await dialog.boundingBox()).toEqual(frame)
    expect(await close.boundingBox()).toEqual(closePosition)
    if (name === '配置') {
      const webChoices = dialog.getByRole('region', { name, exact: true }).getByRole('combobox')
      await expect(webChoices).toHaveCount(2)
      for (const choice of await webChoices.all()) {
        expect(await choice.boundingBox()).toMatchObject({ x: generalChoice.x, width: generalChoice.width })
      }
    }
  }

  await page.setViewportSize({ width: 390, height: 360 })
  expect(await dialog.boundingBox()).toEqual({ x: 0, y: 0, width: 390, height: 360 })
  const first = await nav.getByRole('button').first().boundingBox()
  const last = await nav.getByRole('button').last().boundingBox()
  expect(first?.y).toBe(last?.y)
  await dialog.getByRole('button', { name: '添加提供方' }).click()
  await dialog.getByRole('combobox', { name: '提供方', exact: true }).click()
  await page.getByRole('option', { name: 'DeepSeek', exact: true }).click()
  const beforeScroll = await close.boundingBox()
  const content = dialog.getByRole('region', { name: '模型', exact: true })
  expect(await content.evaluate(element => {
    element.scrollTop = element.scrollHeight
    return element.scrollTop
  })).toBeGreaterThan(0)
  expect(await close.boundingBox()).toEqual(beforeScroll)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390)
})

test('设置弹窗约束键盘焦点，Escape 关闭后返回入口并清空 Key', async ({ mount, page }) => {
  await mount(<ChatPageHarness />)
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill('设置期间保留的草稿')
  const trigger = page.getByRole('button', { name: '设置', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: '设置', exact: true })
  await expect(dialog).toBeVisible()
  const heading = dialog.getByRole('heading', { name: '设置', exact: true })
  await expect(heading).toHaveCSS('font-family', /^system-ui,.*Noto Sans CJK SC/)
  await expect(heading).toHaveCSS('font-size', '16px')
  await expect(heading).toHaveCSS('line-height', '24px')
  await dialog.getByRole('button', { name: '模型', exact: true }).click()
  await page.getByRole('button', { name: '添加提供方', exact: true }).click()
  await dialog.getByRole('combobox', { name: '提供方', exact: true }).click()
  await page.getByRole('option', { name: 'DeepSeek', exact: true }).click()
  await expect(dialog.getByRole('combobox', { name: '提供方', exact: true })).toBeFocused()
  const key = page.getByLabel('API 密钥', { exact: true })
  await key.fill('fake-browser-private-key')
  await expect(key).toHaveAttribute('type', 'password')
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true)
  }
  for (let i = 0; i < 6; i++) {
    await page.keyboard.press('Shift+Tab')
    expect(await dialog.evaluate(el => el.contains(document.activeElement))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()
  await expect(editor).toHaveText('设置期间保留的草稿')
  await trigger.click()
  await dialog.getByRole('button', { name: '模型', exact: true }).click()
  await page.getByRole('button', { name: '添加提供方', exact: true }).click()
  await dialog.getByRole('combobox', { name: '提供方', exact: true }).click()
  await page.getByRole('option', { name: 'DeepSeek', exact: true }).click()
  await expect(key).toHaveValue('')
  expect(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)))).toEqual({
    [recentSessionKey]: 'session-a', [draftKey('session-a')]: '设置期间保留的草稿',
    'agent-learning:session-results-initialized': '1',
  })
  expect(await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)))).toEqual({
    'agent-learning:page-location': JSON.stringify({ section: 'home', homeSessionId: 'session-a' }),
  })
})

test('网页工具分别选择能力服务商，保存共用 Key 后再编辑没有旧 Key', async ({ mount, page }) => {
  const tavily = { id: 'tavily', name: 'Tavily', capabilities: ['search', 'fetch'], status: { state: 'missing' } }
  let view = { searchProvider: 'tavily', fetchProvider: 'tavily', providers: [tavily, { id: 'search-only', name: '测试搜索', capabilities: ['search'], status: { state: 'missing' } }] }
  let blockCheck = false
  let deletes = 0
  await page.route('**/api/web/settings', route => {
    if (route.request().method() === 'PUT') view = { ...view, ...route.request().postDataJSON() }
    if (blockCheck) return route.fulfill({ status: 503, json: { error: '暂时无法重新读取配置' } })
    return route.fulfill({ json: view })
  })
  await page.route('**/api/web/providers/tavily', route => {
    const deleting = route.request().method() === 'DELETE'
    if (!deleting) {
      expect(route.request().method()).toBe('PUT')
      expect(route.request().postDataJSON()).toEqual({ apiKey: 'example-tavily-key' })
    }
    view = { ...view, providers: [{ ...tavily, status: { state: deleting ? 'missing' : 'configured' } }, view.providers[1]] }
    if (deleting) {
      deletes++
      blockCheck = true
      return route.abort('connectionreset')
    }
    return route.fulfill({ json: view })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const tools = page.getByRole('button', { name: '配置', exact: true })
  await tools.click()
  const toolGroup = page.getByRole('region', { name: '工具', exact: true })
  const providerGroup = page.getByRole('region', { name: '服务商', exact: true })
  const search = toolGroup.getByRole('combobox', { name: '网页搜索' })
  const fetch = toolGroup.getByRole('combobox', { name: '网页获取' })
  const card = providerGroup.getByRole('article', { name: 'Tavily' })
  await fetch.click()
  await expect(page.getByRole('option')).toHaveCount(1)
  await page.keyboard.press('Escape')
  await search.click()
  await page.getByRole('option', { name: '测试搜索' }).click()
  await expect.poll(() => view.searchProvider).toBe('search-only')
  const toast = page.locator('.feedback-toast')
  await expect(toast).toHaveText('网页服务商选择已保存在本机')
  await expect(toast).toHaveCSS('z-index', '30')
  await expect(toast).toHaveCount(0, { timeout: 5000 })
  const edit = card.getByRole('button', { name: '编辑 Tavily' })
  await expect(edit).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  await expect(edit).toHaveCSS('color', 'rgb(26, 26, 26)')
  await expect(edit).toHaveCSS('font-size', '13px')
  await expect(edit).toHaveCSS('font-weight', '400')
  await edit.click()
  const key = page.getByLabel('API Key', { exact: true })
  await key.fill('example-tavily-key')
  await page.getByRole('button', { name: '保存', exact: true }).click()
  await expect(toast).toHaveText('已保存在本机，尚未验证远端有效性')
  await expect(card.getByRole('img', { name: '已配置' })).toHaveCSS('background-color', 'rgb(22, 117, 68)')
  await expect(card.getByText('已配置', { exact: true })).toHaveCount(0)
  await expect(key).toHaveValue('')
  await page.getByRole('button', { name: '模型', exact: true }).click()
  await tools.click()
  await edit.click()
  await expect(key).toHaveValue('')
  const remove = card.getByRole('button', { name: '删除', exact: true })
  await remove.click()
  const confirm = page.getByRole('dialog', { name: '删除 Tavily？' })
  await expect(confirm.getByRole('button', { name: '取消' })).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(confirm).toHaveCount(0)
  await expect(remove).toBeFocused()
  await remove.click()
  await confirm.getByRole('button', { name: '删除', exact: true }).click()
  const check = confirm.getByRole('button', { name: '重新核对', exact: true })
  await expect(check).toBeEnabled()
  await expect(confirm.getByRole('status')).toHaveText('设置变更未确认')
  await expect(page.locator('.settings-content .region-feedback').filter({ hasText: '暂时无法重新读取配置' })).toHaveCount(0)
  blockCheck = false
  await check.click()
  await expect(confirm).toHaveCount(0)
  await expect(toast).toHaveText('已删除本机配置')
  await expect(page.locator('.settings-dialog .configuration-success')).toHaveCount(0)
  expect(deletes).toBe(1)
  await expect(card.getByRole('img', { name: '未配置' })).toBeVisible()
  await expect(edit).toBeFocused()
  await expect(search).toHaveText('测试搜索')
  await expect(fetch).toHaveText('Tavily')
  expect(await page.evaluate(() => Object.fromEntries(Object.entries(localStorage)))).toEqual({
    [recentSessionKey]: 'session-a', 'agent-learning:session-results-initialized': '1',
  })
  expect(await page.evaluate(() => Object.fromEntries(Object.entries(sessionStorage)))).toEqual({
    'agent-learning:page-location': JSON.stringify({ section: 'home', homeSessionId: 'session-a' }),
  })
})

test('切换英文后，已有错误摘要更新并保留诊断原文', async ({ mount, page }) => {
  await page.route('**/api/settings/language', route => route.fulfill({
    json: { language: route.request().method() === 'GET' ? 'zh-CN' : 'en' },
  }))
  await mount(<ChatPageHarness />, { hooksConfig: { loadSavedLanguage: true } })
  await expect(page.locator('.chat-page[data-session-id]')).toHaveAttribute('data-session-id', 'session-a')
  await page.evaluate(() => {
    window.dispatchEvent(new CustomEvent('chat-test-state', { detail: {
      connection: 'ready', slow: false, error: 'Provider quota exceeded', snapshot: null,
    } }))
  })
  const error = page.getByRole('alert')
  await expect(error.getByText('无法读取会话', { exact: true })).toBeVisible()
  await expect(error.getByText('Provider quota exceeded', { exact: true })).toBeVisible()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('combobox', { name: '语言' }).click()
  await page.getByRole('option', { name: 'English' }).click()
  await expect(page.getByRole('combobox', { name: 'Language' })).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(error.getByText('Could not load the chat', { exact: true })).toBeVisible()
  await expect(error.getByText('Provider quota exceeded', { exact: true })).toBeVisible()
})

test('默认权限保存失败后，显示重读确认的原值', async ({ mount, page }) => {
  await page.route('**/api/settings/permission', route => route.request().method() === 'PUT'
    ? route.fulfill({ status: 500, json: { error: '写入失败' } })
    : route.fulfill({ json: { defaultPermissionMode: 'normal' } }))
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const mode = dialog.getByRole('combobox', { name: '权限', exact: true })
  await expect(mode).toHaveText('普通', { timeout: 2000 })
  await mode.click()
  await page.getByRole('option', { name: '只读', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('写入失败')
  await expect(mode).toHaveText('普通')
})

test('默认权限保存回执断开后，按重读结果显示已保存的值', async ({ mount, page }) => {
  let mode = 'normal'
  await page.route('**/api/settings/permission', route => {
    if (route.request().method() === 'PUT') {
      mode = route.request().postDataJSON().defaultPermissionMode
      return route.abort()
    }
    return route.fulfill({ json: { defaultPermissionMode: mode } })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const permission = dialog.getByRole('combobox', { name: '权限', exact: true })
  await expect(permission).toHaveText('普通')
  await permission.click()
  await page.getByRole('option', { name: '只读', exact: true }).click()
  await expect(permission).toHaveText('只读')
  await expect(dialog.getByRole('alert')).toHaveCount(0)
})

test('默认权限结果未确认时保留原值，重新核对只读取一次', async ({ mount, page }) => {
  let saved = 'normal'
  let temporarilyUnreadable = false
  let writes = 0
  await page.route('**/api/settings/permission', route => {
    if (route.request().method() === 'PUT') {
      writes++
      saved = route.request().postDataJSON().defaultPermissionMode
      temporarilyUnreadable = true
      return route.abort('connectionreset')
    }
    return temporarilyUnreadable ? route.abort('connectionreset') : route.fulfill({ json: { defaultPermissionMode: saved } })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const dialog = page.getByRole('dialog')
  const permission = dialog.getByRole('combobox', { name: '权限', exact: true })
  await expect(permission).toHaveText('普通')
  await permission.click()
  await page.getByRole('option', { name: '只读', exact: true }).click()
  await expect(permission).toBeDisabled()
  await expect(permission).toHaveText('普通')
  const notice = dialog.getByText('设置变更未确认', { exact: true })
  await expect(notice).toBeVisible()
  await expect(notice).toHaveCount(1)
  const check = dialog.getByRole('button', { name: '重新核对', exact: true })
  await expect(check).toBeEnabled()
  temporarilyUnreadable = false
  await check.click()
  await expect(permission).toHaveText('只读')
  await expect(notice).toHaveCount(0)
  expect(writes).toBe(1)
})

test('个性化开关等服务端确认，关闭后仍可编辑个人记忆且冲突保留草稿', async ({ mount, page }) => {
  let enable: () => void
  const pending = new Promise<void>(resolve => { enable = resolve })
  await page.route('**/api/settings/memory', async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { memoryEnabled: true } })
    expect(route.request().postDataJSON()).toEqual({ memoryEnabled: false })
    await pending
    await route.fulfill({ json: { memoryEnabled: false } })
  })
  const markdown = '## 沟通\n先说用户会看到什么。'
  const newest = '## 沟通\n另一会话写入的偏好。'
  let saved = { markdown, revision: 4 }
  await page.route('**/api/memory/user', route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: saved })
    const { markdown: draft, expectedRevision } = route.request().postDataJSON()
    if (saved.revision === 4) {
      expect(expectedRevision).toBe(4)
      saved = { markdown: newest, revision: 5 }
      return route.fulfill({ status: 409, json: { code: 'version_conflict', error: '版本冲突' } })
    }
    expect(expectedRevision).toBe(5)
    expect(draft).toBe('保留的编辑稿，合并了新偏好')
    saved = { markdown: draft, revision: 6 }
    return route.fulfill({ json: saved })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '个性化' }).click()
  const memorySwitch = page.getByRole('switch', { name: '启用记忆' })
  await expect(memorySwitch).toBeChecked()
  await memorySwitch.click()
  await expect(memorySwitch).toBeDisabled()
  await expect(memorySwitch).toBeChecked()
  enable!()
  await expect(memorySwitch).not.toBeChecked()

  const manage = page.getByRole('button', { name: '管理用户摘要' })
  await manage.click()
  const dialog = page.getByRole('dialog', { name: '用户摘要' })
  const draft = dialog.getByRole('textbox', { name: 'Markdown', exact: true })
  await expect(draft).toHaveValue(markdown)
  await draft.fill('保留的编辑稿')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  await expect(dialog.getByRole('alert')).toContainText('草稿已保留')
  await expect(draft).toHaveValue('保留的编辑稿')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  await dialog.getByRole('button', { name: '查看最新版' }).click()
  await expect(dialog.getByRole('textbox', { name: '已保存的 Markdown' })).toHaveValue(newest)
  await expect(draft).toHaveValue('保留的编辑稿')
  await draft.fill('保留的编辑稿，合并了新偏好')
  await dialog.getByRole('button', { name: '保存此草稿' }).click()
  await expect(dialog.getByRole('status')).toContainText('摘要已保存')
  await expect(draft).toHaveValue('保留的编辑稿，合并了新偏好')
  await expect(dialog.getByRole('textbox', { name: '已保存的 Markdown' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(manage).toBeFocused()
})

test('项目摘要展开显示笔记地址，最后一条删除成功后移除项目', async ({ mount, page, context }) => {
  const path = '/local/memory/projects/project-a/feedback.md'
  const project = {
    projectId: 'project-a', name: '集成测试', path: '/local/workspace',
    directoryPath: '/local/memory/projects/project-a/MEMORY.md',
    markdown: '- [测试数据库](feedback.md) — 先检查迁移\n', count: 1, bytes: 59,
    entries: [{ entryId: 'entry-a', revision: 2, title: '测试数据库', summary: '先检查迁移', path, line: '- [测试数据库](feedback.md) — 先检查迁移' }],
  }
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.route('**/api/settings/memory', route => route.fulfill({ json: { memoryEnabled: true } }))
  await page.route('**/api/memory/projects', route => route.fulfill({ json: { projects: [project] } }))
  await page.route('**/api/memory/projects/project-a/entries/entry-a', route => {
    expect(route.request().method()).toBe('DELETE')
    expect(route.request().postDataJSON()).toEqual({ expectedRevision: 2 })
    return route.fulfill({ json: { project: null } })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '个性化' }).click()
  await page.getByRole('button', { name: '管理项目摘要' }).click()
  const dialog = page.getByRole('dialog', { name: '项目摘要' })
  const list = dialog.getByRole('button', { name: /集成测试.*1 条/ })
  await expect(dialog.getByText(path)).toHaveCount(0)
  await list.click()
  await expect(dialog.getByText('先检查迁移', { exact: true })).toBeVisible()
  await expect(dialog.getByText(path, { exact: true })).toBeVisible()
  await dialog.getByRole('button', { name: '复制笔记地址' }).click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(path)
  await dialog.getByRole('button', { name: '删除测试数据库' }).click()
  await expect(list).toHaveCount(0)
  await expect(dialog.getByText('暂无项目记忆')).toBeVisible()
})

test('个性化读取失败可重试，保存失败保留已确认的开关值', async ({ mount, page }) => {
  let reads = 0
  let writes = 0
  let readable = true
  let enabled = true
  await page.route('**/api/settings/memory', route => {
    if (route.request().method() === 'GET') {
      if (++reads > 1 && readable) return route.fulfill({ json: { memoryEnabled: enabled } })
    } else if (++writes === 2) {
      enabled = false
      readable = false
      return route.abort()
    }
    return route.fulfill({ status: 500, json: { error: '本机记忆设置不可用' } })
  })
  await mount(<ChatPageHarness />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '个性化' }).click()
  const panel = page.getByRole('region', { name: 'SI 记忆' })
  const memorySwitch = panel.getByRole('switch')
  await expect(panel.getByRole('alert')).toContainText('无法加载记忆')
  await expect(memorySwitch).toBeDisabled()
  await panel.getByRole('button', { name: '重试' }).click()
  await expect(memorySwitch).toBeChecked()
  await memorySwitch.click()
  await expect(panel.getByRole('alert')).toContainText('无法保存记忆开关')
  await expect(memorySwitch).toBeChecked()
  await expect(memorySwitch).toBeEnabled()

  await memorySwitch.click()
  const recheck = panel.getByRole('button', { name: '重新核对', exact: true })
  await expect(recheck).toBeEnabled()
  await expect(memorySwitch).toBeChecked()
  await expect(memorySwitch).toBeDisabled()
  readable = true
  await recheck.click()
  await expect(memorySwitch).not.toBeChecked()
  await expect(memorySwitch).toBeEnabled()
  await expect(recheck).toHaveCount(0)
  expect(writes).toBe(2)
})

test('个人摘要保存未确认，关闭再打开仍可核对原草稿', async ({ mount, page }) => {
  let readable = true
  let saved = { markdown: '原摘要', revision: 4 }
  let writes = 0
  await page.route('**/api/memory/user', route => {
    if (route.request().method() === 'GET') return readable ? route.fulfill({ json: saved }) : route.abort()
    writes++
    expect(route.request().postDataJSON()).toEqual({ markdown: '本次编辑的内容', expectedRevision: 4 })
    saved = { markdown: '本次编辑的内容', revision: 5 }
    readable = false
    return route.abort()
  })

  await mount(<ChatPageHarness />)
  const manage = page.getByRole('button', { name: '管理用户摘要', exact: true })
  const dialog = page.getByRole('dialog', { name: '用户摘要', exact: true })
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '个性化', exact: true }).click()
  await manage.click()
  const editor = dialog.getByRole('textbox', { name: 'Markdown', exact: true })
  await editor.fill('本次编辑的内容')
  await dialog.getByRole('button', { name: '保存', exact: true }).click()
  const recheck = dialog.getByRole('button', { name: '重新核对', exact: true })
  await expect(recheck).toBeEnabled()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await manage.click()
  await expect(editor).toHaveValue('本次编辑的内容')
  await expect(dialog.getByRole('button', { name: '保存', exact: true })).toBeDisabled()
  readable = true
  await recheck.click()
  await expect(dialog.getByRole('status')).toContainText('摘要已保存')
  await expect(editor).toHaveValue('本次编辑的内容')
  expect(writes).toBe(1)
})

test('09/16 自定义表单保留探测失败与版本冲突前的草稿，刷新版本后可以保存', async ({ mount, page }) => {
  const provider = { id: 'lab', name: 'Lab', kind: 'custom', authMethods: ['api_key'], authSource: 'file', authType: 'api_key',
    status: { state: 'configured' }, definition: { baseUrl: 'http://localhost:9000/v1', api: 'openai-completions',
      models: [{ id: 'old-model', contextWindow: 128000, maxTokens: 16384 }] } }
  let version = 'first'
  const saves: unknown[] = []
  await page.route('**/api/models', route => route.fulfill({ json: { configVersion: version, models: [], providers: [provider] } }))
  await page.route('**/api/providers/discover-models', route => {
    expect(route.request().postDataJSON()).toEqual({ baseUrl: 'http://localhost:9000/v1', api: 'openai-completions', reuseCredentialFor: 'lab' })
    return route.fulfill({ status: 502, json: { error: 'Endpoint does not provide a model list.' } })
  })
  await page.route('**/api/custom-providers/lab', route => {
    const input = route.request().postDataJSON()
    saves.push(input)
    if (input.configVersion !== version) return route.fulfill({ status: 409, json: { error: 'Conflict' } })
    return route.fulfill({ json: { configVersion: version, models: [], providers: [provider] } })
  })
  await mount(<ChatPageHarness useModelApi />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  await page.getByRole('button', { name: '模型', exact: true }).click()
  const card = page.getByRole('article', { name: 'Lab' })
  await expect(card).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(card).toHaveCSS('border-inline-width', '0px')
  await card.getByRole('button', { name: '编辑' }).click()
  await expect(card).toHaveCSS('background-color', 'rgb(247, 247, 245)')
  await expect(card).toHaveCSS('border-width', '0px')
  await expect(card).toHaveCSS('border-radius', '12px')
  await expect(card).toHaveCSS('padding', '16px')
  await expect(card).toHaveCSS('gap', '12px')
  const form = card.getByRole('form', { name: '编辑自定义提供方' })
  await expect(form).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  const protocolLabel = form.getByText('协议', { exact: true })
  await expect(protocolLabel).toHaveCSS('font-size', '14px')
  await expect(protocolLabel).toHaveCSS('line-height', '20px')
  await expect(protocolLabel).toHaveCSS('font-weight', '400')
  await expect(protocolLabel).toHaveCSS('color', 'rgb(26, 26, 26)')
  const protocol = form.getByRole('combobox', { name: '协议' })
  await expect(protocol).toHaveAttribute('data-slot', 'select-trigger')
  await expect(protocol).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(protocol).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)')
  await expect(protocol).toHaveCSS('box-shadow', hairline)
  await expect(protocol).toHaveCSS('height', '36px')
  await expect(protocol).toHaveCSS('font-size', '13px')
  await expect(protocol).toHaveCSS('line-height', '20px')
  await expect(protocol).toHaveCSS('font-weight', '400')
  await protocol.click()
  await expect(page.getByRole('listbox')).toHaveCSS('z-index', '21')
  await page.getByRole('option', { name: 'openai-completions' }).click()
  await expect(form.getByLabel('提供方 ID')).toHaveAttribute('readonly', '')
  await expect(form.getByLabel('提供方 ID')).toHaveCSS('border-color', 'rgb(138, 138, 133)')
  await expect(form.getByRole('group', { name: '模型 1' })).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(form.getByRole('group', { name: '模型 1' })).toHaveCSS('border-radius', '12px')
  await expect(form.getByLabel('API 密钥', { exact: true })).toHaveCount(0)
  await form.getByLabel('模型 ID', { exact: true }).fill('manual-model')
  await form.getByLabel('API 地址').fill('http://LOCALHOST:9000/v1/')
  await form.getByRole('button', { name: '获取可用模型' }).click()
  await expect(form.getByRole('alert')).toContainText('Endpoint does not provide a model list.')
  await expect(form.getByLabel('模型 ID', { exact: true })).toHaveValue('manual-model')
  version = 'external'
  const save = form.getByRole('button', { name: '保存', exact: true })
  await save.click()
  await expect(form.getByRole('alert').filter({ hasText: '当前草稿会保留' })).toBeVisible()
  await expect(save).toBeDisabled()
  await form.getByRole('button', { name: '读取最新配置版本' }).click()
  await expect(form.getByLabel('模型 ID', { exact: true })).toHaveValue('manual-model')
  await save.click()
  await expect(page.locator('.feedback-toast')).toHaveText('自定义提供方已保存。')
  expect(saves).toEqual(['first', 'external'].map(configVersion => ({
    mode: 'edit', configVersion, key: { action: 'keep' },
    definition: { baseUrl: 'http://localhost:9000/v1', api: 'openai-completions',
      models: [{ id: 'manual-model', contextWindow: 128000, maxTokens: 16384 }] },
  })))
})

test('08 配置损坏时保留内置认证入口', async ({ mount, page }) => {
  await page.route('**/api/models', route => route.fulfill({ json: {
    configVersion: 'invalid', configError: 'models.json contains invalid JSON.', models: [],
    providers: [{ id: 'openai', name: 'OpenAI', kind: 'builtin', authMethods: ['api_key'], status: { state: 'missing' } }],
  } }))
  await mount(<ChatPageHarness useModelApi />)
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置' })
  await settings.getByRole('button', { name: '模型', exact: true }).click()
  await expect(settings.getByRole('alert')).toContainText('请先修复 models.json')
  await expect(settings.getByRole('button', { name: '添加自定义提供方' })).toBeDisabled()
  await settings.getByRole('button', { name: '添加提供方', exact: true }).click()
  await expect(settings.getByRole('searchbox')).toHaveCount(0)
  const providerChoice = settings.getByRole('combobox', { name: '提供方', exact: true })
  await expect(providerChoice).toHaveText('OpenAI')
  await expect(providerChoice).toHaveCSS('width', '240px')
  const providerLabel = settings.getByText('提供方', { exact: true })
  expect((await providerChoice.boundingBox())!.y).toBeGreaterThan((await providerLabel.boundingBox())!.y)
  const key = settings.getByLabel('API 密钥', { exact: true })
  await expect(key).toHaveCSS('background-color', 'rgb(255, 255, 255)')
  await expect(key).toHaveCSS('border-color', 'rgb(138, 138, 133)')
  await expect(settings.getByRole('button', { name: '使用浏览器登录' })).toHaveCount(0)
})

test('自定义模型候选列表滚动时，搜索与加入按钮留在弹窗可见区域', async ({ mount, page }) => {
  await page.setViewportSize({ width: 390, height: 360 })
  await page.route('**/api/models', route => route.fulfill({ json: { configVersion: 'missing', models: [], providers: [] } }))
  await page.route('**/api/providers/discover-models', route => route.fulfill({ json: {
    models: Array.from({ length: 40 }, (_, index) => ({ id: 'local/model-' + index, name: 'Candidate ' + index })),
  } }))
  await mount(<ChatPageHarness useModelApi />)
  await page.getByRole('button', { name: '展开侧边栏' }).click()
  await page.getByRole('button', { name: '设置', exact: true }).click()
  const settings = page.getByRole('dialog', { name: '设置' })
  await settings.getByRole('button', { name: '模型', exact: true }).click()
  await settings.getByRole('button', { name: '添加自定义提供方' }).click()
  const form = settings.getByRole('form', { name: '添加自定义提供方' })
  await expect(form).toHaveCSS('background-color', 'rgb(247, 247, 245)')
  await expect(form.locator('.custom-model-empty')).toHaveCSS('border-top-color', 'rgb(222, 222, 219)')
  await form.getByLabel('API 地址').fill('http://localhost:9000/v1')
  await form.getByRole('button', { name: '获取可用模型' }).click()
  const chooser = page.getByRole('dialog', { name: '选择模型' })
  const search = chooser.getByRole('searchbox')
  const list = chooser.locator('.discovered-models-list')
  await expect(search).toBeFocused()
  await expect(chooser.getByRole('button', { name: '加入所选 (0)' })).toBeInViewport({ ratio: 1 })
  const scroll = await list.evaluate(node => {
    node.scrollTop = node.scrollHeight
    return node.scrollTop
  })
  expect(scroll).toBeGreaterThan(0)
  await expect(search).toBeInViewport({ ratio: 1 })
  await search.fill('local/model-39')
  const checkbox = chooser.getByRole('checkbox', { name: /Candidate 39/ })
  await expect(checkbox).toHaveAttribute('data-slot', 'checkbox')
  await checkbox.focus()
  await checkbox.press('Space')
  await expect(checkbox).toBeChecked()
  await chooser.getByRole('button', { name: '加入所选 (1)' }).click()
  await expect(chooser).toHaveCount(0)
  await expect(form.getByLabel('模型 ID')).toHaveValue('local/model-39')
  await expect(form.getByRole('button', { name: '获取可用模型' })).toBeFocused()
})
