import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test, type Page } from './chinese-fixture'
import { mcpTestServer, mcpTools, observeMcpModelRequests, openMcpSettings, returnToChat, runMcpTask, setupMcpChat, type McpModelRequest } from './mcp-test-utils'
import { authorize } from './test-utils'

test('Feature 14 插件目录显示全部应用和本地图标，浏览详情不会安装', async ({ page }) => {
  const backend = await mcpTestServer()
  try {
    await authorize(page, backend.authUrl)
    const writes: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (path.startsWith('/api/plugins/') && request.method() !== 'GET') writes.push(path)
    })
    const plugins = await openMcpSettings(page)
    const groups = [
      ['推荐', ['浏览器操控', 'Notion', 'Vercel']],
      ['网页验证与排错', ['浏览器操控', 'Sentry']],
      ['开发与部署', ['GitLab.com', 'Vercel', 'Cloudflare']],
      ['项目协作', ['Notion', 'Linear', 'ClickUp', 'Atlassian']],
      ['数据与支付', ['Supabase', 'Stripe']],
    ] as const
    const groupLabels = groups.map(([label]) => label)
    const lists = plugins.getByRole('list')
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
    await expect(plugins.getByRole('heading', { level: 2 })).toHaveText(groupLabels)
    await expect(lists).toHaveCount(groups.length)
    await expect(plugins.getByText('可安装', { exact: true })).toHaveCount(0)
    const coloredIcons = new Set(['浏览器操控', 'Sentry', 'Supabase', 'ClickUp', 'GitLab.com', 'Atlassian', 'Cloudflare', 'Stripe'])
    for (const [label, names] of groups) {
      const group = plugins.getByRole('list', { name: label, exact: true })
      const entries = group.getByRole('button')
      await expect(entries).toHaveCount(names.length)
      for (const [index, name] of names.entries()) {
        const entry = entries.nth(index)
        await expect(entry).toHaveAccessibleName(name)
        await expect(entry.locator('svg.lucide-plus')).toBeVisible()
        const logo = entry.locator('img')
        await expect.poll(() => logo.evaluate(img => (img as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
        if (coloredIcons.has(name)) {
          const hasBrandColor = await logo.evaluate(image => {
            const canvas = document.createElement('canvas')
            canvas.width = canvas.height = 32
            const context = canvas.getContext('2d')!
            context.drawImage(image as HTMLImageElement, 0, 0, 32, 32)
            const { data } = context.getImageData(0, 0, 32, 32)
            for (let i = 0; i < data.length; i += 4) {
              const [red, green, blue, alpha] = data.subarray(i, i + 4)
              if (alpha > 220 && Math.max(red, green, blue) - Math.min(red, green, blue) >= 28) return true
            }
            return false
          })
          expect(hasBrandColor, `${name} 图标应保留品牌色`).toBe(true)
        }
      }
    }
    const heights = await rows.evaluateAll(entries => entries.map(entry => entry.getBoundingClientRect().height))
    expect(heights).toEqual(Array(rowCount).fill(60))
    await expectSingleLineDescriptions()

    const recommended = plugins.getByRole('list', { name: '推荐', exact: true })
    const notion = recommended.getByRole('button', { name: 'Notion', exact: true })
    await expect(recommended.getByRole('button', { name: '浏览器操控', exact: true }))
      .toHaveAccessibleDescription('在 Chromium 中验证网页')
    await expect(notion).toHaveAccessibleDescription('搜索并读取页面')
    const notionRow = recommended.locator('.plugin-row').filter({
      has: page.getByRole('button', { name: 'Notion', exact: true }),
    })
    await expect(notionRow).toHaveCSS('border-top-width', '0px')
    await expect(notionRow).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await notion.hover()
    await expect(notionRow).toHaveCSS('background-color', 'rgb(240, 240, 238)')
    const addIcon = await notion.locator('svg.lucide-plus').boundingBox()
    if (!addIcon) throw new Error('推荐列表的 Notion 条目未显示加号')
    await page.mouse.click(addIcon.x + addIcon.width / 2, addIcon.y + addIcon.height / 2)
    const detail = plugins.getByRole('article', { name: 'Notion', exact: true })
    await expect(detail.getByText('搜索和读取获准的 Notion 工作区内容。', { exact: true })).toBeVisible()
    await expect(detail.getByRole('heading', { name: '使用示例', exact: true })).toBeVisible()
    await expect(detail.getByRole('heading', { name: '能力预览', exact: true })).toBeVisible()
    await expect(detail.getByRole('button', { name: '安装', exact: true })).toBeEnabled()
    await expect(detail.locator('img')).toHaveAttribute('src', '/plugins/notion.svg')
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
    await expect(plugins.getByRole('heading', { level: 2 })).toHaveText(groupLabels)
    expect(await plugins.evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(390)
    await expectSingleLineDescriptions()

    await expandSidebar.click()
    await returnToChat(page)
    await expect(sidebar).toHaveCount(0)
    await expect(plugins).toBeHidden()
    await expandSidebar.click()
    await expect(section).toHaveText('首页')
    await openMcpSettings(page)
    await expect(sidebar).toHaveCount(0)
    await expect(plugins.getByRole('heading', { level: 2 })).toHaveText(groupLabels)
    expect(writes).toEqual([])
  } finally { await backend.close() }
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
    const installed = page.getByRole('navigation', { name: '已安装' }).getByRole('button', { name: 'local_echo', exact: true })
    const toggle = detail.getByRole('switch', { name: '启用 local_echo', exact: true })
    await expect(toggle).toBeChecked()
    await expect(installed).toBeVisible()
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
    await expect(installed).toBeVisible()
    expect(await mcpTools(page, 'local_echo')).toEqual([])
    await detail.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    const deletion = page.getByRole('dialog', { name: '删除 local_echo？' })
    await deletion.getByRole('button', { name: '删除', exact: true }).click()
    await expect(deletion).toHaveCount(0)
    await expect(installed).toHaveCount(0)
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
