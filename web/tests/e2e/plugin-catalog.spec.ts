import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from './chinese-fixture'
import { mcpTestServer, mcpTools, observeMcpModelRequests, openMcpSettings, openPluginCatalog, returnToChat, runMcpTask, setupMcpChat, type McpModelRequest } from './mcp-test-utils'
import { siPluginSourceFixture } from './si-plugin-source'
import { authorize } from './test-utils'

test('Feature 14 插件目录显示全部应用和包内图标，浏览详情不会安装', async ({ page }) => {
  const siSource = await siPluginSourceFixture(['browser', 'gitlab', 'atlassian'])
  let finishIcons!: () => void
  const holdIcons = new Promise<void>(resolve => { finishIcons = resolve })
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADElEQVQImWP4z8AAAAMBAQCc479ZAAAAAElFTkSuQmCC', 'base64'))
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><circle cx="12" cy="12" r="9"/></svg>'
  let pendingIcons = 0
  let peakIcons = 0
  const backend = await mcpTestServer({ plugins: { fetch: async input => {
    const url = new URL(input instanceof Request ? input.url : input)
    const ownPackage = url.origin === 'https://raw.githubusercontent.com' && url.pathname.startsWith('/chensirui666/SI-plugin/')
    const ownResponse = ownPackage ? siSource.respond(url) ?? new Response(null, { status: 404 }) : undefined
    if (url.origin !== 'https://raw.githubusercontent.com' || !/\.(png|svg)$/.test(url.pathname)) {
      return ownResponse ?? new Response(null, { status: 404 })
    }
    pendingIcons++
    peakIcons = Math.max(peakIcons, pendingIcons)
    try {
      // Hold the upstream response while Chromium keeps its real same-origin connection open.
      await holdIcons
      return ownResponse ?? new Response(url.pathname.endsWith('.png') ? png : svg)
    } finally { pendingIcons-- }
  } } })
  try {
    await authorize(page, backend.authUrl)
    const writes: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/plugins/') && request.method() !== 'GET') writes.push(path)
    })
    const plugins = await openPluginCatalog(page)
    await expect.poll(() => pendingIcons).toBe(3)
    expect(await page.evaluate(async () =>
      (await fetch('/api/skills/personal', { signal: AbortSignal.timeout(2_000) })).status)).toBe(200)
    expect(pendingIcons).toBe(3)
    expect(peakIcons).toBe(3)
    finishIcons()
    const groups = [
      ['开发与部署', ['Superpowers', 'Vercel', 'Cloudflare', 'GitHub', 'GitLab.com']],
      ['项目协作', ['Notion', 'Linear', 'ClickUp', 'Atlassian']],
      ['网页验证与排错', ['Sentry', '浏览器操控']],
      ['数据与支付', ['Supabase', 'Stripe']],
    ] as const
    const groupLabels = groups.map(([label]) => label)
    const catalog = plugins.locator('.plugins-catalog')
    const lists = catalog.getByRole('list')
    const rows = lists.locator('.plugin-row')
    const rowCount = groups.reduce((count, [, names]) => count + names.length, 0)
    const expectSingleLineDescriptions = async () => {
      const lines = await rows.locator('.plugin-row-copy > span').evaluateAll(descriptions =>
        descriptions.map(description => {
          const style = getComputedStyle(description)
          return {
            oneLine: description.getBoundingClientRect().height === Number.parseFloat(style.lineHeight),
            whiteSpace: style.whiteSpace,
            overflow: style.textOverflow,
          }
        }))
      expect(lines).toHaveLength(rowCount)
      for (const line of lines) {
        expect(line).toEqual({ oneLine: true, whiteSpace: 'nowrap', overflow: 'ellipsis' })
      }
    }
    await expect.poll(async () => (await catalog.getByRole('heading', { level: 2 }).allTextContents()).sort()).toEqual([...groupLabels].sort())
    await expect(lists).toHaveCount(groups.length)
    await expect(plugins.getByText('可安装', { exact: true })).toHaveCount(0)
    for (const [label, names] of groups) {
      const group = plugins.getByRole('list', { name: label, exact: true })
      const entries = group.getByRole('button')
      await expect(entries).toHaveCount(names.length)
      for (const name of names) {
        const entry = entries.filter({ hasText: name })
        await expect(entry).toHaveAccessibleName(name)
        await expect(entry.locator('svg.lucide-plus')).toBeVisible()
        const logo = entry.locator('img')
        await expect(logo).toHaveAttribute('src', /^\/api\/plugins\/[^/]+\/assets\/logo\?v=/)
        await expect.poll(() => logo.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
      }
    }
    const heights = await rows.evaluateAll(entries => entries.map(entry => entry.getBoundingClientRect().height))
    expect(heights).toEqual(Array(rowCount).fill(56))
    await expectSingleLineDescriptions()

    const collaboration = plugins.getByRole('list', { name: '项目协作', exact: true })
    const notion = collaboration.getByRole('button', { name: 'Notion', exact: true })
    await expect(plugins.getByRole('button', { name: '浏览器操控', exact: true }))
      .toHaveAccessibleDescription('在 Chromium 中验证网页')
    await expect(notion).toHaveAccessibleDescription('搜索并读取页面')
    const notionRow = collaboration.locator('.plugin-row').filter({
      has: page.getByRole('button', { name: 'Notion', exact: true }),
    })
    await expect(notionRow).toHaveCSS('border-top-width', '0px')
    await expect(notionRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await notion.hover()
    await expect(notionRow).toHaveCSS('background-color', 'rgb(240, 240, 238)')
    const addIcon = await notion.locator('svg.lucide-plus').boundingBox()
    if (!addIcon) throw new Error('目录的 Notion 条目未显示加号')
    await page.mouse.click(addIcon.x + addIcon.width / 2, addIcon.y + addIcon.height / 2)
    const detail = plugins.getByRole('article', { name: 'Notion', exact: true })
    await expect(detail.getByText('搜索和读取获准的 Notion 工作区内容。', { exact: true })).toBeVisible()
    await expect(detail.getByRole('heading', { level: 2 })).toHaveText(['版本信息'])
    await expect(detail.getByRole('button', { name: '安装', exact: true })).toBeEnabled()
    await expect(detail.locator('img')).toHaveAttribute('src', /^\/api\/plugins\/notion\/assets\/logo\?v=/)
    await page.setViewportSize({ width: 390, height: 844 })
    await expect(detail.getByRole('heading', { name: 'Notion', exact: true })).toBeVisible()
    expect(await plugins.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(390)
    const expandSidebar = page.getByRole('button', { name: '展开侧边栏', exact: true })
    await expandSidebar.click()
    const sidebar = page.getByRole('dialog', { name: '侧栏', exact: true })
    const section = sidebar.getByRole('combobox', { name: '内容区', exact: true })
    await expect(section).toHaveText('插件')
    await sidebar.getByRole('button', { name: '官方插件', exact: true }).click()
    await expect(sidebar).toHaveCount(0)
    await expect.poll(async () => (await catalog.getByRole('heading', { level: 2 }).allTextContents()).sort()).toEqual([...groupLabels].sort())
    expect(await plugins.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(390)
    await expectSingleLineDescriptions()

    await expandSidebar.click()
    await returnToChat(page)
    await expect(sidebar).toHaveCount(0)
    await expect(plugins).toBeHidden()
    await expandSidebar.click()
    await expect(section).toHaveText('首页')
    await openPluginCatalog(page)
    await expect(sidebar).toHaveCount(0)
    await expect.poll(async () => (await catalog.getByRole('heading', { level: 2 }).allTextContents()).sort()).toEqual([...groupLabels].sort())
    await page.reload()
    await expect(plugins.getByRole('heading', { name: '项目协作', exact: true })).toBeVisible()
    expect(writes).toEqual([])
  } finally { finishIcons(); await backend.close() }
})

async function addStdio(page: Page, name: string, program: string, args: string[]) {
  const plugins = await openMcpSettings(page)
  await plugins.getByRole('button', { name: '添加自定义 MCP 服务器', exact: true }).click()
  const form = page.getByRole('dialog', { name: '添加自定义 MCP 服务器', exact: true })
  await form.getByRole('combobox', { name: '连接类型', exact: true }).click()
  await page.getByRole('option', { name: '本机（stdio）', exact: true }).click()
  await form.getByLabel('服务名称').fill(name)
  await form.getByLabel('启动程序').fill(program)
  for (const [index, argument] of args.entries()) {
    await form.getByRole('button', { name: '添加参数', exact: true }).click()
    await form.getByRole('textbox', { name: `参数 ${index + 1}`, exact: true }).fill(argument)
  }
  await form.getByRole('button', { name: '保存', exact: true }).click()
  return plugins.getByRole('article', { name, exact: true })
}

test('Feature 14 从网页注册真实 stdio 服务，自动读取工具并可停用和删除', async ({ page }) => {
  const backend = await mcpTestServer()
  const fixture = join(backend.cwd, 'mcp-fixture.cjs')
  const processLog = join(backend.cwd, 'mcp-pid.txt')
  try {
    await writeFile(fixture, `
      const fs = require('node:fs')
      const readline = require('node:readline')
      fs.writeFileSync(process.argv[2], String(process.pid))
      readline.createInterface({ input: process.stdin }).on('line', line => {
        const { id, method, params } = JSON.parse(line)
        if (id === undefined) return
        let result = {}
        if (method === 'initialize') result = {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} },
          serverInfo: { name: 'local fixture', version: '1' }
        }
        if (method === 'tools/list') result = { tools: [{
          name: 'echo', description: 'Echo a supplied message.',
          inputSchema: { type: 'object', properties: { message: { type: 'string' } }, required: ['message'] }
        }] }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\\n')
      })
    `)
    await authorize(page, backend.authUrl)
    const detail = await addStdio(page, 'local_echo', process.execPath, [fixture, processLog])
    const installed = page.getByRole('list', { name: '自定义 MCP', exact: true }).getByRole('button', { name: 'local_echo', exact: true })
    const toggle = detail.getByRole('switch', { name: '启用 local_echo', exact: true })
    await expect(toggle).toBeChecked()
    await expect(installed).toHaveCount(0)
    await detail.getByRole('button', { name: '工具（1）', exact: true }).click()
    await expect(detail.getByText('mcp__local_echo__echo', { exact: true })).toBeVisible()
    await expect(detail.getByText('Echo a supplied message.', { exact: true })).toBeVisible()
    const pid = Number(await readFile(processLog, 'utf8'))
    expect(pid).toBeGreaterThan(0)
    await expect.poll(() => {
      try { process.kill(pid, 0); return false }
      catch (error) { return (error as NodeJS.ErrnoException).code === 'ESRCH' }
    }).toBe(true)

    await toggle.click()
    await expect(toggle).not.toBeChecked()
    await expect(installed).toHaveCount(0)
    expect(await mcpTools(page, 'local_echo')).toEqual([])
    await detail.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    const deletion = page.getByRole('dialog', { name: '删除 local_echo？' })
    await deletion.getByRole('button', { name: '删除', exact: true }).click()
    await expect(deletion).toHaveCount(0)
    await expect(installed).toHaveCount(0)
    await expect(page.getByRole('button', { name: '添加自定义 MCP 服务器', exact: true })).toBeVisible()
    expect(await mcpTools(page, 'local_echo')).toBeUndefined()
  } finally { await backend.close() }
})

test('Feature 14 41：从页面注册 Everything MCP、调用上游 echo 并从另一个标签删除', async ({ page, context }) => {
  test.skip(process.env.MCP_EVERYTHING_LIVE !== '1', '需 MCP_EVERYTHING_LIVE=1，允许 npx 下载上游 Everything MCP')
  test.setTimeout(180_000)
  const version = '@modelcontextprotocol/server-everything@2.4.0'
  const serviceName = 'Everything 验收'
  const marker = 'si-stdio-e2e'
  let echoTool = ''
  const model = observeMcpModelRequests(async (_input, options) => {
    const body = JSON.parse(String(options?.body)) as McpModelRequest
    const last = body.messages.at(-1)
    const method = last?.tool_call_id === 'everything-search' ? echoTool
      : last?.role === 'user' && last.content?.includes(marker) ? 'tool_search' : undefined
    const delta = method ? {
      tool_calls: [{ index: 0, id: method === 'tool_search' ? 'everything-search' : 'everything-echo', type: 'function',
        function: { name: method, arguments: JSON.stringify(method === 'tool_search' ? { query: 'echo', limit: 1 } : { message: marker }) } }],
    } : { content: last?.tool_call_id === 'everything-echo' ? last.content : '已检查' }
    const response = { id: 'everything', model: 'deepseek-flash', created: 1,
      choices: [{ index: 0, delta, finish_reason: method ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(response) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  })
  const backend = await mcpTestServer({ modelOptions: { fetch: model.fetch } })
  try {
    const observed = await setupMcpChat(page, backend.authUrl, 'fixture-model-key')
    const detail = await addStdio(page, serviceName, 'npx', ['-y', version])
    await expect(detail.getByRole('switch', { name: `启用 ${serviceName}`, exact: true })).toBeChecked({ timeout: 90_000 })
    echoTool = (await mcpTools(page, serviceName))?.find(name => name.endsWith('__echo')) ?? ''
    expect(echoTool).toBeTruthy()
    await returnToChat(page)
    const task = await runMcpTask(page, observed, `用刚添加的 Everything 服务回显 ${marker}`, echoTool)
    expect(task.resultText).toBe(`Echo: ${marker}`)
    expect(task.answerText).toBe(`Echo: ${marker}`)

    const peer = await context.newPage()
    await peer.goto(backend.url)
    const plugins = await openMcpSettings(peer, serviceName)
    await plugins.getByRole('button', { name: '更多操作', exact: true }).click()
    await peer.getByRole('menuitem', { name: '删除', exact: true }).click()
    const deletion = peer.getByRole('dialog', { name: `删除 ${serviceName}？` })
    await deletion.getByRole('button', { name: '删除', exact: true }).click()
    await expect(deletion).toHaveCount(0)
    expect(await mcpTools(peer, serviceName)).toBeUndefined()
    await expect(page.getByText(`Echo: ${marker}`, { exact: true }).first()).toBeVisible()
  } finally { await backend.close() }
})
