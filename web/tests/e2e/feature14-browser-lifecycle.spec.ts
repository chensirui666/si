import { createServer } from 'node:http'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test } from './chinese-fixture'
import { installBrowserPlugin, mcpTestServer, openMcpSettings, runMcpTask, type McpModelRequest } from './mcp-test-utils'
import { addWorkspace, authorize, observe, openSession, saveKey, seedSession } from './test-utils'

test('Feature 14 Chromium per-session state survives a switch and resets after idle cleanup', async ({ page, context }) => {
  test.setTimeout(320_000)
  // The Playwright MCP worker opens a Unix socket below the temp directory.
  const temp = await mkdtemp(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'si-lc-'))
  const tempKey = process.platform === 'win32' ? 'TEMP' : 'TMPDIR'
  const previousTemp = process.env[tempKey]
  process.env[tempKey] = temp
  const profiles = async () => (await readdir(temp)).filter(name => name.startsWith('si-browser-'))
  const marker = 'BROWSER_STATE_PRIVATE_A'
  const empty = 'BROWSER_STATE_EMPTY'
  const site = createServer((_req, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(`<!doctype html>
      <title>Chromium session fixture</title><p id="status"></p><button id="seed">Set browser state</button>
      <script>
        function show() {
          document.querySelector('#status').textContent =
            document.cookie.includes('si_feature14=present') && localStorage.getItem('si_feature14') === 'present'
              ? '${marker}' : '${empty}';
        }
        document.querySelector('#seed').onclick = () => {
          document.cookie = 'si_feature14=present; Path=/; SameSite=Lax';
          localStorage.setItem('si_feature14', 'present');
          show();
        };
        show();
      </script>`)
  })
  let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
  try {
    await new Promise<void>((resolve, reject) => site.once('error', reject).listen(0, '127.0.0.1', resolve))
    const siteUrl = `http://127.0.0.1:${(site.address() as { port: number }).port}/`
    const seed = 'Seed browser state in the first chat'
    const reopen = 'Read browser state from the open tab'
    const navigate = 'Open browser page and read state'
    const steps = (prompt: string) => {
      const snapshot = [['tool_search', { query: 'browser_snapshot', limit: 1 }], ['browser_snapshot', {}]] as const
      if (prompt === reopen) return snapshot
      const beginning = [
        ['tool_search', { query: 'browser_navigate', limit: 1 }], ['browser_navigate', { url: siteUrl }],
      ] as const
      if (prompt !== seed) return [...beginning, ...snapshot]
      return [...beginning,
        ['tool_search', { query: 'browser_click', limit: 1 }],
        ['browser_click', { element: 'Set browser state', target: 'button#seed' }],
        ...snapshot] as const
    }
    backend = await mcpTestServer({
      sessionIdleMs: 900,
      modelOptions: { fetch: async (_url, init) => {
        const body = JSON.parse(String(init?.body)) as McpModelRequest
        if (body.messages.some(message => message.role === 'system' && message.content?.includes('你是会话标题生成器。'))) {
          return new Response('', { status: 400 })
        }
        const lastUser = body.messages.map(message => message.role).lastIndexOf('user')
        const turn = body.messages.slice(lastUser + 1).filter(message => message.role === 'tool').length
        const step = steps(body.messages[lastUser]?.content ?? '')[turn]
        const name = step && body.tools?.find(tool =>
          tool.function.name === step[0] || tool.function.name.endsWith(`__${step[0]}`))?.function.name
        if (step && !name) return new Response(`Missing declared ${step[0]}`, { status: 500 })
        const delta = step ? { tool_calls: [{ index: 0, id: `lifecycle-${lastUser}-${turn}`, type: 'function',
          function: { name, arguments: JSON.stringify(step[1]) } }] } : { content: 'Browser state checked.' }
        const event = { id: 'browser-lifecycle', model: 'deepseek-flash', created: 1,
          choices: [{ index: 0, delta, finish_reason: step ? 'tool_calls' : 'stop' }] }
        return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
      } },
    })

    const events = observe(page)
    await authorize(page, backend.authUrl)
    const workspace = await addWorkspace(page)
    await saveKey(page, 'controlled-browser-lifecycle-key')
    const a = await seedSession(page, events, workspace)
    await installBrowserPlugin(page)

    const servers = await (await page.request.get(new URL('/api/mcp/servers', backend.url).href)).json()
    const snapshotTool = servers.servers[0].tools.find((tool: { name: string }) => tool.name.endsWith('__browser_snapshot')).name
    async function runState(prompt: string) {
      const firstUpdate = events.updates.length
      try { return await runMcpTask(page, events, prompt, snapshotTool) }
      catch (error) {
        const results = events.updates.slice(firstUpdate).flatMap(({ update: { change } }) =>
          change.type === 'task' && change.message?.message.role === 'toolResult' ? [change.message.message] : [])
        throw new Error(JSON.stringify(results, null, 2), { cause: error })
      }
    }
    const first = await runState(seed)
    expect(first.resultText).toContain(marker)
    const [firstDirectory] = await profiles()
    expect(firstDirectory).toMatch(/^si-browser-/)

    const peer = await context.newPage()
    const peerEvents = observe(peer)
    await peer.goto(backend.url)
    await expect.poll(() => peerEvents.snapshots.at(-1)?.sessionId).toBe(a)
    const b = await seedSession(page, events, workspace)
    const independent = await runState(navigate)
    expect(independent.resultText).toContain(empty)
    expect(independent.resultText).not.toContain(marker)
    expect(await profiles()).toHaveLength(2)

    await openSession(page, events, a)
    const sameTab = await runState(reopen)
    expect(sameTab.resultText).toContain(marker)
    await openSession(page, events, b)
    await peer.close()
    await expect.poll(profiles, { timeout: 15_000 }).not.toContain(firstDirectory)
    expect(await profiles()).toHaveLength(1)

    const restored = await openSession(page, events, a)
    expect(restored.snapshot.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ message: expect.objectContaining({ role: 'user', content: seed }) }),
    ]))
    const fresh = await runState(navigate)
    expect(fresh.resultText).toContain(empty)
    expect(fresh.resultText).not.toContain(marker)

    const catalog = await openMcpSettings(page)
    await page.getByRole('button', { name: '官方插件', exact: true }).click()
    const toggle = (group: string) => catalog.getByRole('list', { name: group, exact: true })
      .getByRole('switch', { name: '启用 浏览器操控', exact: true })
    const recommendedToggle = toggle('推荐')
    const categoryToggle = toggle('网页验证与排错')
    await expect(recommendedToggle).toBeChecked()
    await expect(categoryToggle).toBeChecked()
    await expect(catalog.getByText('已安装', { exact: true })).toHaveCount(0)
    await recommendedToggle.click()
    await expect(recommendedToggle).not.toBeChecked()
    await expect(categoryToggle).not.toBeChecked()
    await categoryToggle.click()
    await expect(recommendedToggle).toBeChecked({ timeout: 20_000 })
    await expect(categoryToggle).toBeChecked()
    await expect(catalog.getByRole('article', { name: '浏览器操控', exact: true })).toHaveCount(0)
  } finally {
    try { await backend?.close() }
    finally {
      await new Promise<void>(resolve => site.close(() => resolve()))
      if (previousTemp === undefined) delete process.env[tempKey]
      else process.env[tempKey] = previousTemp
      await rm(temp, { recursive: true, force: true })
    }
  }
})
