import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test, type Page } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, openSession, ready, saveKey, startBackend, stop } from './test-utils'

const picker = (page: Page) => page.getByRole('combobox', { name: '模型', exact: true })
const effort = (page: Page) => page.getByRole('combobox', { name: '推理强度', exact: true })
const editor = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true })
const send = (page: Page) => page.getByRole('button', { name: '发送', exact: true })

async function choose(page: Page, model: string) {
  await picker(page).click()
  const menu = page.getByRole('dialog', { name: '选择模型' })
  await menu.getByRole('searchbox').fill(model)
  await menu.getByRole('button', { name: model, exact: true }).click()
  await expect(picker(page)).toHaveText(model)
}

test('Feature 1 配置两家提供方、运行中预选、跨页同步、过期草稿和重启恢复', async ({ page, context }) => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-model-selection-'))
  const secret = join(directory, 'browser-auth.json')
  const model = await startModelServer()
  let backend: Awaited<ReturnType<typeof startBackend>> | undefined
  try {
    backend = await startBackend(secret, 0, model.baseURL)
    const origin = backend.result.url
    const observed = observe(page)
    await authorize(page, backend.result.authUrl)
    await writeFile(join(directory, 'note.txt'), '本机工具实际返回的内容')
    const workspaceId = await addWorkspace(page)
    await saveKey(page, 'controlled-stage3-key')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置', exact: true })
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    await settings.getByRole('button', { name: '添加提供方' }).click()
    await settings.getByRole('combobox', { name: '提供方', exact: true }).click()
    await expect(page.getByRole('option', { name: 'DeepSeek', exact: true })).toHaveCount(0)
    await page.getByRole('option', { name: 'Moonshot AI CN', exact: true }).click()
    const key = settings.getByLabel('API 密钥', { exact: true })
    const save = settings.getByRole('button', { name: '保存', exact: true })
    await key.fill('controlled-moonshot-key')
    const originalAuth = await readFile(join(directory, 'auth.json'), 'utf8')
    await chmod(directory, 0o500)
    try {
      await save.click()
      await expect(settings.getByRole('alert')).toContainText('请检查本机配置文件及其权限')
      await expect(key).toHaveValue('controlled-moonshot-key')
      expect(await readFile(join(directory, 'auth.json'), 'utf8')).toBe(originalAuth)
    } finally { await chmod(directory, 0o700) }
    await save.click()
    await expect(page.locator('.feedback-toast')).toContainText('已保存在本机')
    await page.keyboard.press('Escape')
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    const moonshot = settings.locator('.provider-row').filter({ hasText: 'Moonshot AI CN' })
    await moonshot.getByRole('button', { name: '编辑', exact: true }).click()
    await key.fill('controlled-moonshot-replacement')
    await save.click()
    await expect(key).toHaveCount(0)
    await page.keyboard.press('Escape')

    await picker(page).click()
    const menu = page.getByRole('dialog', { name: '选择模型' })
    await expect(menu.getByRole('group', { name: 'DeepSeek' })).toBeVisible()
    await expect(menu.getByRole('group', { name: 'Moonshot AI CN' })).toBeVisible()
    await page.keyboard.press('Escape')
    expect(model.exchanges).toHaveLength(0)

    await effort(page).click()
    await page.getByRole('option', { name: '低', exact: true }).click()
    await expect(effort(page)).toHaveText('低')
    await expect(page.locator('.workspace-conversation[data-session-id]')).toHaveCount(0)
    await editor(page).fill('第一条消息')
    await send(page).click()
    await expect.poll(() => model.exchanges.length).toBe(1)
    expect(model.exchanges[0].authorized).toBe(true)
    expect(model.exchanges[0].body).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'low' })
    await expect(page.getByRole('button', { name: '第一条消息', exact: true })).toBeVisible()

    const second = await context.newPage()
    const other = observe(second)
    await second.goto(origin)
    await ready(second, other, 0, false)
    const sessionId = other.snapshots.at(-1)!.sessionId
    expect(other.snapshots.at(-1)?.snapshot.modelSelection).toEqual({ provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'low', directoryVersion: 1 })
    const queue = page.getByRole('region', { name: '待发送消息' })
    for (const text of ['按队列接续', '再次接续']) {
      await editor(page).fill(text)
      await editor(page).press('Enter')
      await expect(queue.getByText(text, { exact: true })).toBeVisible()
      await expect(editor(page)).toHaveText('')
    }
    const beforeQueueReload = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeQueueReload, false)
    await expect(queue.getByRole('listitem')).toHaveCount(2)
    await editor(second).fill('另一页的草稿')
    await choose(page, 'Kimi K3')
    await expect(picker(second)).toHaveText('Kimi K3')
    await effort(page).click()
    await page.getByRole('option', { name: '高', exact: true }).click()
    await expect(effort(second)).toHaveText('高')
    await expect(editor(second)).toHaveText('另一页的草稿')
    await expect(page.getByText('本次任务使用 DeepSeek V4.1 Flash · 低', { exact: true })).toHaveCount(0)
    expect(model.exchanges).toHaveLength(1)
    model.exchanges[0].delta({ tool_calls: [{ index: 0, id: 'read-first', type: 'function', function: { name: 'read', arguments: '{"path":"note.txt"}' } }] })
    model.exchanges[0].finish('tool_calls')
    await expect.poll(() => model.exchanges.length).toBe(2)
    expect(model.exchanges[1].body).toMatchObject({ model: 'deepseek-flash', reasoning_effort: 'low' })
    expect(model.exchanges[1].body.messages.at(-1)).toMatchObject({ role: 'tool', content: expect.stringContaining('本机工具实际返回的内容') })
    model.exchanges[1].delta({ content: '原模型已完成' })
    model.exchanges[1].finish()
    await expect(second.getByText('原模型已完成', { exact: true })).toBeVisible()
    await expect(second.getByText('deepseek / deepseek-flash · 低', { exact: true })).toHaveCount(0)
    for (const [index, text] of ['按队列接续', '再次接续'].entries()) {
      await expect.poll(() => model.exchanges.length).toBe(index + 3)
      const exchange = model.exchanges[index + 2]!
      expect(exchange.body).toMatchObject({ model: 'kimi-k3', reasoning_effort: 'high' })
      expect(exchange.body.messages.at(-1)).toMatchObject({ role: 'user', content: text })
      exchange.delta({ content: text + '已完成' })
      exchange.finish()
    }
    await expect(queue).toHaveCount(0)
    await expect(second.getByRole('button', { name: '中止', exact: true })).toHaveCount(0)
    await expect(send(second)).toBeEnabled()
    await effort(page).click()
    await page.getByRole('option', { name: '低', exact: true }).click()
    await expect(effort(second)).toHaveText('低')

    let intercepted = false
    await second.route('**/api/messages', async route => {
      if (!intercepted) {
        intercepted = true
        const changed = await page.request.put(origin + '/api/model-selection', { data: {
          sessionId, provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'high',
        } })
        expect(changed.status()).toBe(200)
        await editor(page).fill('本页同步后的新草稿')
        await expect.poll(() => page.evaluate(id => localStorage.getItem('agent-learning:draft:' + id), sessionId)).toBe('本页同步后的新草稿')
      }
      await route.continue()
    })
    await send(second).click()
    await expect(second.getByText('模型设置已更新，请确认后再发送。')).toBeVisible()
    await expect(editor(second)).toHaveText('另一页的草稿')
    await expect(effort(second)).toHaveText('高')
    await expect(editor(page)).toHaveText('本页同步后的新草稿')
    expect(await page.evaluate(id => localStorage.getItem('agent-learning:draft:' + id), sessionId)).toBe('本页同步后的新草稿')
    expect(model.exchanges).toHaveLength(4)
    await send(second).click()
    await expect.poll(() => model.exchanges.length).toBe(5)
    expect(await page.evaluate(id => localStorage.getItem('agent-learning:draft:' + id), sessionId)).toBe('本页同步后的新草稿')
    expect(model.exchanges[4].authorization).toBe('Bearer controlled-moonshot-replacement')
    expect(model.exchanges[4].body).toMatchObject({ model: 'kimi-k3', reasoning_effort: 'high' })
    model.exchanges[4].delta({ content: '新模型已接续' })
    model.exchanges[4].finish()
    await expect(second.getByText('新模型已接续')).toBeVisible()

    model.rejectHistory()
    await editor(second).fill('服务商拒绝历史')
    await send(second).click()
    await expect(second.getByText('模型服务拒绝了请求，请检查请求参数', { exact: true })).toBeVisible()
    await expect(second.locator('[data-run-status="failed"]').last()).toBeVisible()
    await expect(second.getByText('新模型已接续')).toBeVisible()
    expect(model.rejected).toBe(1)
    await second.close()

    const created = await page.request.post(origin + '/api/sessions', { data: { workspaceId } })
    expect(created.status()).toBe(201)
    const independent = await created.json()
    const savedIndependent = await page.request.put(origin + '/api/model-selection', { data: {
      sessionId: independent.id, provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high',
    } })
    expect(savedIndependent.status()).toBe(200)
    const updatedDefault = await page.request.put(origin + '/api/model-selection', { data: {
      sessionId, provider: 'moonshotai-cn', modelId: 'kimi-k3', reasoningEffort: 'low',
    } })
    expect(updatedDefault.status()).toBe(200)
    await stop(backend.child)
    backend = await startBackend(secret, Number(new URL(origin).port), model.baseURL)
    const beforeReload = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeReload, false)
    const restored = observed.snapshots.at(-1)!
    expect(restored.snapshot.modelSelection).toMatchObject({ modelId: 'kimi-k3', reasoningEffort: 'low' })
    await expect(picker(page)).toHaveText('Kimi K3')
    const restoredIndependent = await openSession(page, observed, independent.id)
    expect(restoredIndependent.snapshot.modelSelection).toMatchObject({ modelId: 'deepseek-flash', reasoningEffort: 'high' })
    await page.locator('.chat-sidebar').getByLabel('新会话', { exact: true }).click()
    await expect(picker(page)).toHaveText('Kimi K3')
    expect(model.exchanges).toHaveLength(5)
    await openSession(page, observed, sessionId)
    await stop(backend.child)
    const { SessionStore } = await import('@agent-learning/coding-agent')
    const store = SessionStore.open(join(directory, 'sessions.sqlite'))
    try {
      store.saveModelSelection({ provider: 'google', modelId: 'gemini-3.5-flash-lite', reasoningEffort: 'medium' }, sessionId)
    } finally { store.close() }
    backend = await startBackend(secret, Number(new URL(origin).port), model.baseURL)
    const beforeLegacyReload = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeLegacyReload, false)
    expect(observed.snapshots.at(-1)?.snapshot.modelSelection?.modelId).toBe('gemini-3.5-flash-lite')
    await expect(page.getByText('新模型已接续')).toBeVisible()
    await expect(picker(page)).toHaveText('重新选择模型')
    await expect(page.getByText('当前模型不可用，请重新选择。')).toBeVisible()
    await editor(page).fill('切回后继续')
    await expect(send(page)).toBeDisabled()
    await choose(page, 'DeepSeek V4.1 Flash')
    await expect(send(page)).toBeEnabled()
    await send(page).click()
    await expect.poll(() => model.exchanges.length).toBe(6)
    expect(model.exchanges[5].body.model).toBe('deepseek-flash')
    model.exchanges[5].delta({ content: '重选后继续成功' })
    model.exchanges[5].finish()
    await expect(page.getByText('重选后继续成功')).toBeVisible()
  } finally {
    await Promise.allSettled([stop(backend?.child), model.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test('Feature 1 小模型容量不足后，从同一网页用大模型压缩，再切回继续', async ({ page }) => {
  const { WebServer } = await import('@agent-learning/server')
  const directory = await mkdtemp(join(tmpdir(), 'agent-model-capacity-'))
  // Limit this model while leaving the native provider and its transport intact.
  await writeFile(join(directory, 'models.json'), JSON.stringify({
    providers: { 'moonshotai-cn': { modelOverrides: { 'kimi-k3': { contextWindow: 9000, maxTokens: 128 } } } },
  }))
  const model = await startModelServer()
  const server = new WebServer({
    port: 0, directoryPicker: async () => directory, compaction: { triggerTokens: 24_000, keepRecentTokens: 100 },
    workspacePath: join(directory, 'workspaces.json'), sessionPath: join(directory, 'sessions.sqlite'),
    browserSecretPath: join(directory, 'browser-auth.json'), modelAuthPath: join(directory, 'auth.json'),
    webSettingsPath: join(directory, 'settings.json'), skillHome: join(directory, 'skill-home'), globalContextDirectory: join(directory, 'global'),
    modelOptions: { baseURL: model.baseURL },
  })
  try {
    const { url, authUrl } = await server.start()
    const observed = observe(page)
    await authorize(page, authUrl)
    await addWorkspace(page)
    await saveKey(page, 'controlled-stage3-key')
    const saved = await page.request.put(url + '/api/providers/moonshotai-cn', { data: { apiKey: 'controlled-test-key' } })
    expect(saved.status()).toBe(200)
    for (const index of [0, 1]) {
      // 只增大旧消息，使试验模型无法生成首份摘要，但能读完手动压缩保留的近期消息。
      await editor(page).fill('原有历史' + 'a'.repeat(index === 0 ? 38_000 : 1000))
      await send(page).click()
      await expect.poll(() => model.exchanges.length).toBe(index + 1)
      model.exchanges[index].delta({ content: '原回复' + 'b'.repeat(3000) })
      model.exchanges[index].finish()
      await expect(send(page)).toBeDisabled()
      await expect(page.getByRole('button', { name: '中止', exact: true })).toHaveCount(0)
    }
    await choose(page, 'Kimi K3')
    await editor(page).fill('请继续这个任务')
    await send(page).click()
    await expect(page.getByText('当前模型容量不足，无法继续这轮，请切换模型重新压缩。')).toBeVisible()
    await expect(page.getByText('摘要请求预计超出模型容量。')).toBeVisible()
    expect(model.exchanges).toHaveLength(2)

    await choose(page, 'DeepSeek V4.1 Flash')
    await editor(page).fill('/')
    await page.getByRole('option', { name: /compact/ }).click()
    await expect(editor(page)).toHaveText('')
    await expect.poll(() => model.exchanges.length).toBe(3)
    expect(model.exchanges[2].body.model).toBe('deepseek-flash')
    model.exchanges[2].delta({ content: '已整理的原任务事实' })
    model.exchanges[2].finish()
    await expect(page.getByText('手动压缩 · 已完成')).toBeVisible()

    await choose(page, 'Kimi K3')
    await editor(page).fill('请使用已有摘要继续')
    await send(page).click()
    await expect.poll(() => model.exchanges.length).toBe(4)
    expect(model.exchanges[3].body.model).toBe('kimi-k3')
    expect(JSON.stringify(model.exchanges[3].body.messages)).toContain('已整理的原任务事实')
    model.exchanges[3].delta({ content: '已用小模型继续' })
    model.exchanges[3].finish()
    await expect(page.getByText('已用小模型继续')).toBeVisible()
    expect(observed.updates.some(({ update }) => update.run?.status === 'failed' && update.run.provider === 'moonshotai-cn')).toBe(true)
  } finally {
    await Promise.allSettled([server.close(), model.close()])
    await rm(directory, { recursive: true, force: true })
  }
})

test('06/12/16 自定义模型保存到两份文件，另一页热同步，删除后原会话可重选继续', async ({ page, context }) => {
  const { WebServer } = await import('@agent-learning/server')
  const dir = await mkdtemp(join(tmpdir(), 'si-model-browser-'))
  const configPath = join(dir, 'models.json')
  const model = await startModelServer()
  let probes = 0
  const server = new WebServer({
    port: 0, directoryPicker: async () => dir,
    browserSecretPath: join(dir, 'browser-auth.json'), workspacePath: join(dir, 'workspaces.json'),
    sessionPath: join(dir, 'sessions.sqlite'), modelAuthPath: join(dir, 'auth.json'), modelsConfigPath: configPath,
    skillHome: join(dir, 'skills'), globalContextDirectory: join(dir, 'global'),
    webSettingsPath: join(dir, 'settings.json'), modelOptions: { baseURL: model.baseURL },
    modelDiscoveryFetch: async () => ++probes === 1 ? new Response('not found', { status: 404 })
      : Response.json({ data: [{ id: 'fixture-model' }] }),
  })
  try {
    const { url, authUrl } = await server.start()
    const observed = observe(page)
    await authorize(page, authUrl)
    await addWorkspace(page)
    await saveKey(page, 'controlled-stage3-key')
    const other = await context.newPage()
    await other.goto(url)
    await expect(picker(other)).toHaveText('DeepSeek V4.1 Flash')

    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    await settings.getByRole('button', { name: '添加自定义提供方' }).click()
    const form = settings.getByRole('form', { name: '添加自定义提供方' })
    await form.getByLabel('提供方 ID').fill('fixture-gateway')
    await form.getByLabel('API 地址').fill(model.baseURL)
    await form.getByLabel('API 密钥', { exact: true }).fill('controlled-custom-key')
    await expect(form.getByLabel('模型 ID', { exact: true })).toHaveCount(0)
    await form.getByRole('button', { name: '添加模型', exact: true }).click()
    await form.getByLabel('模型 ID', { exact: true }).fill('manual-draft')
    await form.getByRole('button', { name: '获取可用模型' }).click()
    await expect(form.getByRole('alert')).toContainText('HTTP 404')
    await expect(form.getByLabel('模型 ID', { exact: true })).toHaveValue('manual-draft')
    await form.getByRole('button', { name: '删除模型 1', exact: true }).click()
    await form.getByRole('button', { name: '获取可用模型' }).click()
    const chooser = page.getByRole('dialog', { name: '选择模型' })
    await chooser.getByRole('checkbox', { name: 'fixture-model' }).check()
    await chooser.getByRole('button', { name: '加入所选 (1)' }).click()
    await expect(form.getByLabel('模型 ID', { exact: true })).toHaveValue('fixture-model')
    await form.getByRole('button', { name: '保存', exact: true }).click()
    await expect(page.locator('.feedback-toast')).toHaveText('自定义提供方已保存。')
    await expect(settings.locator('.configuration-success')).toHaveCount(0)
    expect(JSON.parse(await readFile(configPath, 'utf8')).providers['fixture-gateway']).toEqual({
      baseUrl: model.baseURL, api: 'openai-completions',
      models: [{ id: 'fixture-model', name: 'fixture-model', contextWindow: 128000, maxTokens: 16384 }],
    })
    expect(JSON.parse(await readFile(join(dir, 'auth.json'), 'utf8'))['fixture-gateway']).toEqual({
      type: 'api_key', key: 'controlled-custom-key', endpoint: { api: 'openai-completions', baseUrl: model.baseURL },
    })
    const anonymous = await context.browser()!.newContext()
    try { expect((await anonymous.request.get(url + '/api/models')).status()).toBe(401) }
    finally { await anonymous.close() }

    await picker(other).click()
    await expect(other.getByRole('button', { name: 'fixture-model', exact: true })).toBeVisible()
    await other.reload()
    await picker(other).click()
    await expect(other.getByRole('button', { name: 'fixture-model', exact: true })).toBeVisible()
    await other.close()

    const card = settings.getByRole('article', { name: 'fixture-gateway' })
    await card.getByRole('button', { name: '编辑', exact: true }).click()
    const edit = card.getByRole('form', { name: '编辑自定义提供方' })
    await expect(edit.getByLabel('API 密钥', { exact: true })).toHaveCount(0)
    await edit.getByRole('combobox', { name: 'API Key 操作' }).click()
    await page.getByRole('option', { name: '替换 Key' }).click()
    await expect(edit.getByLabel('API 密钥', { exact: true })).toHaveValue('')
    await page.keyboard.press('Escape')

    await choose(page, 'fixture-model')
    await editor(page).fill('自定义模型的原消息')
    await send(page).click()
    await expect.poll(() => model.exchanges.length).toBe(1)
    expect(model.exchanges[0].authorization).toBe('Bearer controlled-custom-key')
    model.exchanges[0].delta({ content: '自定义模型的历史结果' })
    model.exchanges[0].finish()
    await expect(page.getByText('自定义模型的历史结果')).toBeVisible()
    await expect.poll(() => observed.snapshots.at(-1)?.sessionId).toBeTruthy()
    const id = observed.snapshots.at(-1)!.sessionId
    await page.getByRole('button', { name: '设置', exact: true }).click()
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    await card.getByRole('button', { name: '删除', exact: true }).click()
    await page.getByRole('dialog', { name: '删除 fixture-gateway？' }).getByRole('button', { name: '删除', exact: true }).click()
    await expect(card).toHaveCount(0)
    await page.keyboard.press('Escape')
    const beforeReload = observed.snapshots.length
    await page.reload()
    await ready(page, observed, beforeReload, false)
    expect(observed.snapshots.at(-1)?.sessionId).toBe(id)
    await expect(page.getByText('自定义模型的历史结果')).toBeVisible()
    await expect(page.getByText('当前模型不可用，请重新选择。')).toBeVisible()
    await editor(page).fill('改选后续聊')
    await editor(page).press('Enter')
    await expect(send(page)).toBeDisabled()
    await expect(editor(page)).toHaveText('改选后续聊')
    expect(model.exchanges).toHaveLength(1)
    await choose(page, 'DeepSeek V4.1 Flash')
    await send(page).click()
    await expect.poll(() => model.exchanges.length).toBe(2)
    expect(model.exchanges[1].body.model).toBe('deepseek-flash')
    model.exchanges[1].delta({ content: '续聊完成' })
    model.exchanges[1].finish()
    await expect(page.getByText('续聊完成', { exact: true })).toBeVisible()
  } finally {
    await Promise.allSettled([server.close(), model.close()])
    await rm(dir, { recursive: true, force: true })
  }
})

test('18 OpenAI 只显示 Key，Codex OAuth 掉线及刷新后恢复提示，改选后完成受控聊天', async ({ page }) => {
  const { Credentials } = await import('@agent-learning/credentials')
  const { ModelRegistry } = await import('@agent-learning/model')
  const { WebServer } = await import('@agent-learning/server')
  const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all')
  const dir = await mkdtemp(join(tmpdir(), 'si-model-oauth-browser-'))
  const credentials = new Credentials(join(dir, 'auth.json'))
  const account = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'controlled-account' } })).toString('base64')
  const access = `fixture.${account}.signature`
  const exchanges: string[] = []
  const answer = 'Codex controlled chat reply.'
  const providers = builtinProviders().map(provider => provider.id !== 'openai-codex' ? provider : {
    ...provider,
    // Use the Codex SDK with the controlled HTTP transport.
    streamSimple: (...[model, context, options]: Parameters<typeof provider.streamSimple>) =>
      provider.streamSimple(model, context, { ...options, transport: 'sse' }),
    auth: { ...provider.auth, oauth: {
      ...provider.auth.oauth!,
      async login(interaction: Parameters<NonNullable<NonNullable<typeof provider.auth.oauth>['login']>>[0]) {
        const method = await interaction.prompt({ type: 'select', message: 'Select OpenAI Codex login method:', options: [
          { id: 'browser', label: 'Browser login (default)' }, { id: 'device_code', label: 'Device code login (headless)' },
        ] })
        if (method !== 'browser') throw new Error('Expected browser authorization')
        interaction.notify({ type: 'auth_url', url: 'https://provider.test/authorize' })
        const answer = await interaction.prompt({ type: 'secret', message: 'Controlled authorization response' })
        if (answer !== 'controlled-answer') throw new Error('Unexpected controlled answer')
        return { type: 'oauth' as const, access, refresh: 'controlled-refresh', expires: Date.now() + 3_600_000 }
      },
    } },
  })
  const server = new WebServer({
    port: 0, directoryPicker: async () => dir, workspacePath: join(dir, 'workspaces.json'),
    browserSecretPath: join(dir, 'browser-auth.json'), sessionPath: join(dir, 'sessions.sqlite'),
    modelAuthPath: credentials.filename, modelRegistry: new ModelRegistry({ credentials, providers }),
    skillHome: join(dir, 'skills'), globalContextDirectory: join(dir, 'global'), webSettingsPath: join(dir, 'settings.json'),
    modelOptions: { fetch: async (url, init) => {
      const path = new URL(String(url)).pathname
      expect(path).toBe('/backend-api/codex/responses')
      expect(new Headers(init?.headers).get('authorization')).toBe(`Bearer ${access}`)
      exchanges.push(path)
      const item = { id: 'assistant-fixture', type: 'message', role: 'assistant' }
      const output = { type: 'output_text', text: answer, annotations: [] }
      const events = [
        { type: 'response.output_item.added', output_index: 0, item: { ...item, content: [], status: 'in_progress' } },
        { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { ...output, text: '' } },
        { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: answer },
        { type: 'response.output_item.done', output_index: 0, item: { ...item, status: 'completed', content: [output] } },
        { type: 'response.completed', response: { id: 'controlled-response', status: 'completed',
          usage: { input_tokens: 17, output_tokens: 5, total_tokens: 22 } } },
      ]
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      })
    } },
  })
  try {
    await page.addInitScript(() => {
      const sockets: WebSocket[] = []
      const NativeWebSocket = window.WebSocket
      window.WebSocket = class extends NativeWebSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols)
          if (new URL(url).pathname === '/api/events') sockets.push(this)
        }
      }
      window.addEventListener('close-model-socket', () => sockets.at(-1)?.close())
    })
    const { authUrl } = await server.start()
    await authorize(page, authUrl)
    await addWorkspace(page)
    await page.getByRole('button', { name: '设置', exact: true }).click()
    const settings = page.getByRole('dialog', { name: '设置' })
    await settings.getByRole('button', { name: '模型', exact: true }).click()
    await settings.getByRole('button', { name: '添加提供方', exact: true }).click()
    await expect(settings.getByRole('searchbox')).toHaveCount(0)
    const provider = settings.getByRole('combobox', { name: '提供方', exact: true })
    await provider.click()
    await page.getByRole('option', { name: 'OpenAI', exact: true }).click()
    await expect(settings.getByLabel('API 密钥', { exact: true })).toBeVisible()
    await expect(settings.getByRole('button', { name: '使用浏览器登录' })).toHaveCount(0)
    await provider.click()
    await page.getByRole('option', { name: 'OpenAI Codex', exact: true }).click()
    await expect(settings.getByLabel('API 密钥', { exact: true })).toHaveCount(0)
    await expect(settings.getByText('将在浏览器打开提供方的官方授权页面。')).toBeVisible()
    await settings.getByRole('button', { name: '使用浏览器登录' }).click()
    const dialog = page.getByRole('dialog', { name: /模型提供方授权/ })
    await expect(dialog.getByRole('link', { name: '打开授权页面' })).toHaveAttribute('href', 'https://provider.test/authorize')
    await expect(dialog.getByRole('combobox')).toHaveCount(0)
    const prompt = dialog.getByLabel('Controlled authorization response')
    await expect(prompt).toBeVisible()
    const reconnect = page.waitForEvent('websocket', socket => socket.url().endsWith('/api/events'))
    await page.evaluate(() => window.dispatchEvent(new Event('close-model-socket')))
    await reconnect
    await expect(prompt).toBeVisible()
    await page.reload()
    await expect(prompt).toBeVisible()
    await expect(prompt).toHaveAttribute('type', 'password')
    await prompt.fill('controlled-answer')
    await dialog.getByRole('button', { name: '提交答复' }).click()
    await expect(dialog.getByText('登录成功。')).toBeVisible()
    await expect(page.locator('.feedback-toast')).toHaveText('登录成功。')
    await expect(page.locator('.feedback-toast')).toHaveCSS('z-index', '30')
    expect(await credentials.read('openai-codex')).toMatchObject({ type: 'oauth', access })
    const stored = await page.evaluate(() => Object.entries(sessionStorage))
    expect(stored).toContainEqual(['model-oauth-login-id', expect.stringMatching(/^[a-f\d-]{36}$/)])
    expect(JSON.stringify(stored)).not.toMatch(/controlled-answer|controlled-refresh/)
    expect(JSON.stringify(stored)).not.toContain(access)
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    await picker(page).click()
    await expect(page.getByRole('dialog', { name: '选择模型' }).getByRole('group', { name: 'OpenAI Codex' })).toBeVisible()
    await page.keyboard.press('Escape')
    const nativeModels = providers.find(provider => provider.id === 'openai-codex')!.getModels().filter(model => model.input.includes('text'))
    const selected = nativeModels.find(model => model.name !== nativeModels[0].name)!
    await choose(page, selected.name)
    await editor(page).fill('Test the signed-in Codex model.')
    await send(page).click()
    await expect(page.getByText(answer, { exact: true })).toBeVisible()
    expect(exchanges).toContain('/backend-api/codex/responses')
  } finally {
    await server.close()
    await rm(dir, { recursive: true, force: true })
  }
})
