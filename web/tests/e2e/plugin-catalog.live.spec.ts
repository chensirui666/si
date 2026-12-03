import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebServer } from '@agent-learning/server'
import { expect, test } from './chinese-fixture'
import { readLiveKey } from './live-key'
import { openPluginCatalog, returnToChat } from './mcp-test-utils'
import { addWorkspace, authorize, observe, saveKey, seedSession } from './test-utils'

const keyFile = process.env.DEEPSEEK_LIVE_KEY_FILE
test.skip(!keyFile, '未提供 DEEPSEEK_LIVE_KEY_FILE')
test.setTimeout(420_000)

test('从正式目录下载 Superpowers，在聊天加载 Skill 并由 DeepSeek 按正文回答', async ({ page }) => {
  const home = await mkdtemp(join(tmpdir(), 'si-plugin-live-'))
  const server = new WebServer({
    port: 0, directoryPicker: async () => home, skillHome: home,
    modelAuthPath: join(home, 'auth.json'), browserSecretPath: join(home, 'browser-auth.json'),
    sessionPath: join(home, 'sessions.sqlite'), workspacePath: join(home, 'workspaces.json'),
    webSettingsPath: join(home, 'settings.json'), globalContextDirectory: join(home, 'global-context'),
    plugins: { refreshOnStart: false },
  })
  const observed = observe(page)
  try {
    await authorize(page, (await server.start()).authUrl)
    const workspace = await addWorkspace(page)
    await saveKey(page, await readLiveKey(keyFile!))
    await seedSession(page, observed, workspace)

    const plugins = await openPluginCatalog(page)
    await plugins.getByRole('button', { name: /^superpowers$/i }).click()
    const detail = plugins.getByRole('article', { name: /^superpowers$/i })
    await detail.getByRole('button', { name: '安装', exact: true }).click()
    await expect(detail.getByRole('switch', { name: /^启用 superpowers$/i })).toBeChecked({ timeout: 260_000 })
    await expect(detail.getByText('systematic-debugging', { exact: true })).toBeVisible()
    await expect(detail.getByTitle('981b02c0c44058b595f3b4180002c3ae3c806d40')).toBeVisible()

    await returnToChat(page)
    const send = page.getByRole('button', { name: '发送', exact: true })
    await page.getByRole('textbox', { name: '消息', exact: true }).fill(
      '/skill:systematic-debugging 只读本次加载的 Skill 正文，不执行工具。用英文逐字摘录 “The Iron Law” 下的一行，并简短解释先做哪一步。',
    )
    await expect(send).toBeEnabled()
    const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
    await send.click()
    expect((await accepted).status()).toBe(202)
    const messages = page.getByRole('region', { name: '消息列表' })
    await expect(messages.getByText('已加载 systematic-debugging · 插件', { exact: true })).toBeVisible()
    await expect(messages.locator('[data-response-text]').getByText('NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST', { exact: true }).first())
      .toBeVisible({ timeout: 120_000 })
    await expect.poll(() => observed.updates.some(({ update: { change } }) =>
      change.type === 'model' && change.event.type === 'done' && change.event.reason === 'stop',
    ), { timeout: 30_000 }).toBe(true)
  } finally {
    await server.close()
    await rm(home, { recursive: true, force: true })
  }
})
