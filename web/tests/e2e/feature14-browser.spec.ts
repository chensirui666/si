import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readLiveKey } from './live-key'
import { expect, test, type Page } from './chinese-fixture'
import { installBrowserPlugin, mcpTestServer, setupMcpChat, type McpModelRequest } from './mcp-test-utils'
import type { observe } from './test-utils'

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const keyPath = process.env.DEEPSEEK_LIVE_KEY_FILE
const coldBrowser = process.env.SI_FEATURE14_COLD_BROWSER === '1'
const broken = '<!DOCTYPE html><html><head><meta charset="UTF-8"><title>SI Save Check</title></head><body>' +
  '<button id="save">保存</button><p id="status">READY</p><script>document.querySelector("#save").onclick = () => {' +
  'document.querySelector("#status").textContent = "SAVE_FAILED"; localStorage.setItem("si-save", "clicked");' +
  '};</script></body></html>'

async function testSite(path: string) {
  await writeFile(path, broken)
  const server = createServer(async (_request, response) => {
    try { response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(await readFile(path)) }
    catch { response.end() }
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address() as { port: number }
  return { url: `http://127.0.0.1:${port}/`, close: () => new Promise<void>(resolve => server.close(() => resolve())) }
}

const content = (parts: Array<{ type: string; text?: string }>) => parts.filter(part => part.type === 'text').map(part => part.text).join('\n')

async function run(page: Page, events: ReturnType<typeof observe>, prompt: string) {
  const first = events.updates.length
  await page.getByRole('textbox', { name: '消息', exact: true }).fill(prompt)
  const accepted = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  expect((await accepted).status()).toBe(202)
  await expect.poll(() => events.updates.slice(first).some(({ update: { change } }) =>
    change.type === 'task' && change.running === null), { timeout: 155_000 }).toBe(true)
  const changes = events.updates.slice(first).map(event => event.update.change)
  const modelTurns = changes.flatMap(change => change.type === 'model' && change.event.type === 'done' ? [change.event.message] : [])
  const calls = new Map(modelTurns.flatMap(turn => turn.content.flatMap(part => part.type === 'toolCall' ? [[part.id, part.name] as const] : [])))
  const results = changes.flatMap(change => {
    if (change.type !== 'task' || change.message?.message.role !== 'toolResult') return []
    const outcome = change.message.message
    return [{ name: calls.get(outcome.toolCallId), id: outcome.toolCallId, text: content(outcome.content), error: outcome.isError }]
  })
  const error = changes.filter(change => change.type === 'model' && change.event.type === 'error').at(-1)
  return {
    results, answer: content(modelTurns.at(-1)?.content ?? []), stopReason: modelTurns.at(-1)?.stopReason,
    modelError: error?.type === 'model' && error.event.type === 'error' ? error.event.error.errorMessage : undefined,
  }
}

function controlledModel(url: () => string) {
  let stage = 0
  const steps = [
    ['tool_search', { query: 'browser_navigate', limit: 1 }],
    ['browser_navigate', {}],
    ['tool_search', { query: 'browser_click', limit: 1 }],
    ['browser_click', { element: '保存', target: 'button#save' }],
    ['tool_search', { query: 'browser_snapshot', limit: 1 }],
    ['browser_snapshot', {}],
    ['edit', { path: 'index.html', edits: [{ oldText: 'SAVE_FAILED', newText: 'SAVED_OK' }] }],
    ['browser_navigate', {}],
    ['browser_click', { element: '保存', target: 'button#save' }],
    ['browser_snapshot', {}],
  ] as const
  return async (_input: string | URL | Request, options?: RequestInit) => {
    const body = JSON.parse(String(options?.body)) as McpModelRequest
    if (body.messages.some(message => message.role === 'system' && message.content?.includes('你是会话标题生成器。'))) {
      return new Response('', { status: 400 })
    }
    const next = steps[stage++]
    const name = next && body.tools?.find(tool => tool.function.name === next[0] || tool.function.name.endsWith(`__${next[0]}`))?.function.name
    if (next && !name) return new Response(`Missing declared ${next[0]}`, { status: 500 })
    const delta = next ? { tool_calls: [{ index: 0, id: `browser-verification-${stage}`, type: 'function',
      function: { name, arguments: JSON.stringify(next[0] === 'browser_navigate' ? { url: url() } : next[1]) } }] }
      : { content: `页面复验：${body.messages.at(-1)?.content}` }
    const event = { id: 'browser-verification', model: 'deepseek-flash', created: 1,
      choices: [{ index: 0, delta, finish_reason: next ? 'tool_calls' : 'stop' }] }
    return new Response('data: ' + JSON.stringify(event) + '\n\ndata: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } })
  }
}

for (const live of [false, true]) {
  test(`Feature 14 保存按钮修复和独立 Chromium 复验（${live ? '真实模型' : '受控模型'}）`, async ({ page, context }, info) => {
    test.skip(live && !keyPath, '未提供 DEEPSEEK_LIVE_KEY_FILE')
    test.setTimeout(360_000)
    if (live) await context.tracing.stop().catch(() => {})
    let site: Awaited<ReturnType<typeof testSite>> | undefined
    const browserCache = coldBrowser ? await mkdtemp(join(tmpdir(), 'si-chromium-cold-')) : undefined
    const originalCache = process.env.PLAYWRIGHT_BROWSERS_PATH
    if (browserCache) process.env.PLAYWRIGHT_BROWSERS_PATH = browserCache
    let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
    try {
      backend = await mcpTestServer({
        browserPackageFixture: !live,
        ...(!live && { modelOptions: { fetch: controlledModel(() => site!.url) } }),
        ...(coldBrowser && { plugins: { refreshOnStart: false, findChrome: async () => undefined } }),
      })
      const path = join(backend.cwd, 'index.html')
      site = await testSite(path)
      const key = live ? await readLiveKey(keyPath!) : 'fixture-model-key'
      const events = await setupMcpChat(page, backend.authUrl, key)
      await installBrowserPlugin(page)
      const execution = await run(page, events, `使用已安装的浏览器操控在独立 Chromium 打开 ${site.url}，必须实际点「保存」并用浏览器快照或页面读取核对状态。先复现，再读项目 index.html，修复保存按钮点击后的错误，实际修改文件，将输出从 SAVE_FAILED 修为 SAVED_OK。修改后重新打开或刷新真实页面，再点保存，并通过浏览器读回最终状态。每次通过浏览器工具操作，浏览器工具可通过 tool_search 发现在工具列表里。只修改这个文件，并按实际结果报告。`)
      await info.attach('browser-check-results', { body: JSON.stringify(execution, null, 2), contentType: 'application/json' })
      expect(execution.stopReason, execution.modelError).toBe('stop')
      expect(await readFile(path, 'utf8')).toContain('SAVED_OK')
      const browser = execution.results.filter(result => result.name?.includes('__browser_') && !result.error)
      expect(browser.some(result => result.name?.endsWith('__browser_click') || result.name?.endsWith('__browser_run_code_unsafe'))).toBe(true)
      expect(browser.some(result => result.text.includes('SAVE_FAILED'))).toBe(true)
      const passing = browser.filter(result => result.text.includes('SAVED_OK'))
      expect(passing.length).toBeGreaterThan(0)
      expect(execution.answer).toContain('SAVED_OK')
    } finally {
      try { await backend?.close() }
      finally {
        await site?.close()
        if (browserCache) {
          if (originalCache === undefined) delete process.env.PLAYWRIGHT_BROWSERS_PATH
          else process.env.PLAYWRIGHT_BROWSERS_PATH = originalCache
          await rm(browserCache, { recursive: true, force: true })
        }
      }
    }
  })
}
