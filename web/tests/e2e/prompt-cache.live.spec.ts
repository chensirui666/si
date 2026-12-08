import { randomBytes } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { TestInfo } from '@playwright/test'
import { expect, test, type Page } from './chinese-fixture'
import { readLiveKey } from './live-key'
import { fixtureRequest } from './model-wire'
import { mcpTools, openMcpSettings, registerMcpServer, returnToChat } from './mcp-test-utils'
import { cacheMetric, cachePanel, cacheSummary, cacheTestServer, readCacheUsage, setupCacheChat, submitCacheChat, type RequestRow } from './prompt-cache-utils'
import { seedSession } from './test-utils'

test.use({ trace: 'off', screenshot: 'off', video: 'off' })
test.setTimeout(900_000)
const keyFile = process.env.DEEPSEEK_LIVE_KEY_FILE
// Same short-tail allowance as the DeepSeek Harness dynamic tool cache test.
const cacheSuffixTokens = 256
test.skip(!keyFile, '未提供 DEEPSEEK_LIVE_KEY_FILE，跳过真实缓存与对账验收')

type RawUsage = { input_tokens?: number; output_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number }
type Wire = { model: string; system?: unknown; tools?: { name: string; defer_loading?: boolean; input_schema: object }[];
  messages: { role: string; content: unknown }[] }
type Exchange = {
  label: string; purpose: RequestRow['purpose']; path: string; body: Wire; status?: number
  outcome: string; usage: RawUsage; usageFrames: RawUsage[]
}

async function captureResponse(response: Response, exchange: Exchange, signal?: AbortSignal | null) {
  if (!response.body || !response.ok) return
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
  let buffered = ''
  let reportedStop: string | undefined
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      buffered += value
      const lines = buffered.split(/\r?\n/)
      buffered = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.startsWith('data: {')) continue
        const event = JSON.parse(line.slice(6))
        const usage = event.message?.usage ?? event.usage
        if (usage) {
          exchange.usageFrames.push(usage)
          Object.assign(exchange.usage, usage)
        }
        const reason = event.delta?.stop_reason
        if (reason) reportedStop = reason === 'tool_use' ? 'toolUse' : reason === 'max_tokens' ? 'length' : 'stop'
        if (event.type === 'message_stop') exchange.outcome = reportedStop ?? 'stop'
        if (event.type === 'error') exchange.outcome = 'error'
      }
    }
  } catch { exchange.outcome = signal?.aborted ? 'aborted' : 'error' }
  finally { reader.releaseLock() }
}

async function liveChat(page: Page, info: TestInfo, work: (live: Awaited<ReturnType<typeof startLiveChat>>) => Promise<void>) {
  const live = await startLiveChat(page)
  try { await work(live) } finally {
    try { await live.app.stop(); await live.finishEvidence() }
    finally {
      try {
        console.info(JSON.stringify(cacheReading(live.trace)))
        await info.attach('model-requests', { body: JSON.stringify(live.trace), contentType: 'application/json' })
      } finally { await live.app.close() }
    }
  }
}

async function startLiveChat(page: Page) {
  const key = await test.step('Load DeepSeek credentials', () => readLiveKey(keyFile!), { timeout: 15_000 })
  const trace: Exchange[] = []
  const pending: Promise<void>[] = []
  let label = 'setup'
  const app = await cacheTestServer({ fetch: async (url, init) => {
    const body = JSON.parse(String(init?.body)) as Wire
    const opening = String(fixtureRequest(url, String(init?.body)).messages[0]?.content)
    const purpose = opening.startsWith('GOAL_VERDICT') ? 'goal-judge'
      : opening.startsWith('You summarize conversation history for a coding agent.') ? 'compaction'
      : opening.startsWith('Write a short, single-line title') ? 'title' : 'main'
    const request: Exchange = {
      label, purpose, path: new URL(url instanceof Request ? url.url : String(url)).pathname, body,
      outcome: 'error', usage: {}, usageFrames: [],
    }
    trace.push(request)
    const response = await globalThis.fetch(url, init).catch(error => {
      if (init?.signal?.aborted) request.outcome = 'aborted'
      throw error
    })
    request.status = response.status
    pending.push(captureResponse(response.clone(), request, init?.signal))
    return response
  } })
  try {
    const { observed, workspaceId } = await setupCacheChat(page, app.authUrl, key)
    const id = await seedSession(page, observed, workspaceId)
    return {
      app, id, trace, observed, async finishEvidence() { await Promise.all(pending) },
      async turn(nextLabel: string, text: string) {
        label = nextLabel
        return submitCacheChat(page, observed, text)
      },
    }
  } catch (error) {
    await app.close()
    throw error
  }
}

type Live = Awaited<ReturnType<typeof startLiveChat>>
async function warm(live: Live, label: string) {
  const unique = randomBytes(12_000).toString('hex')
  await live.turn(label, 'Use the following unique reference only for this conversation. Ignore its content for this task and say Ready.\n' + unique)
  for (let i = 1; i <= 3; i++) await live.turn(label, `Keep the reference in context. Reply Check ${i} without using tools.`)
  await live.finishEvidence()
  return live.trace.filter(row => row.label === label && row.purpose === 'main').at(-1)!
}

function totalInput(usage: RawUsage) {
  return usage.input_tokens === undefined ? null : usage.input_tokens + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0)
}

function cacheReading(exchanges: Exchange[]) {
  return exchanges.map(({ label, purpose, path, body, status, usage }) => ({ label, purpose, path, model: body.model, status,
    input: totalInput(usage),
    output: usage.output_tokens ?? null, read: usage.cache_read_input_tokens ?? null, write: usage.cache_creation_input_tokens ?? null }))
}

function assertHit(exchanges: Exchange[]) {
  const reads = exchanges.flatMap(exchange => exchange.usage.cache_read_input_tokens === undefined ? [] : [exchange.usage.cache_read_input_tokens])
  if (!reads.length) console.info('缓存命中无法判定，服务商未报告缓存读取')
  else expect(Math.max(...reads)).toBeGreaterThan(0)
  return reads.some(read => read > 0)
}

function assertReuse(exchanges: Exchange[], warmed: boolean, request: Exchange, label: string) {
  const read = request.usage.cache_read_input_tokens
  if (read === undefined) {
    console.info(`${label}缓存命中未知，服务商未报告缓存读取`)
    return false
  }
  if (!warmed) return false
  const previous = exchanges.slice(0, exchanges.indexOf(request)).filter(row => row.purpose === 'main').at(-1)
  const input = previous ? totalInput(previous.usage) : null
  if (input === null) {
    console.info(`${label}缓存复用规模未知，服务商未报告上一笔输入`)
    return false
  }
  expect(input, `${label}的上一笔应有可对比的长前缀`).toBeGreaterThan(cacheSuffixTokens)
  expect(read, `${label}应复用上一笔的长前缀（${input} 输入，允许 ${cacheSuffixTokens} token 未命中）`)
    .toBeGreaterThanOrEqual(input - cacheSuffixTokens)
  return true
}

function assertWarmPrefix(exchanges: Exchange[], label: string) {
  const warmups = exchanges.filter(row => row.label === label && row.purpose === 'main')
  if (!assertHit(warmups)) return false
  const hit = warmups.slice(1).reverse().find(row => (row.usage.cache_read_input_tokens ?? 0) > 0)
  expect(hit, `${label}的后续预热请求应复用会话前缀`).toBeDefined()
  return assertReuse(exchanges, true, hit!, label)
}

async function testDirectory() {
  const streams = new Set<ServerResponse>()
  const calls: string[] = []
  const describe = (name: string) => ({ name, description: 'Return a fixture record.', inputSchema: { type: 'object', properties: {} } })
  let tools = [describe('issue_read'), describe('comment_read')]
  const server = createServer(async (request, response) => {
    if (request.method === 'GET') {
      streams.add(response)
      response.on('close', () => streams.delete(response))
      response.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n')
      return
    }
    let body = ''
    for await (const chunk of request) body += chunk
    const { id, method, params } = JSON.parse(body)
    if (id === undefined) { response.writeHead(202).end(); return }
    let result: object
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, serverInfo: { name: 'cache-fixture', version: '1' },
      capabilities: { tools: { listChanged: true } }, instructions: 'Read test issues from the cache fixture.' }
    else if (method === 'tools/list') result = { tools }
    else {
      calls.push(params.name)
      result = { content: [{ type: 'text', text: 'cache-fixture-result-42' }] }
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as { port: number }
  function refresh() {
    for (const stream of streams) stream.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
  }
  return {
    url: `http://127.0.0.1:${port}/mcp`, calls,
    reorder() { tools = [...tools].reverse(); refresh() },
    revise() {
      tools = tools.map(tool => tool.name === 'issue_read' ? { ...tool, description: 'Read an issue using the current record ID.',
        inputSchema: { type: 'object', properties: { issue_id: { type: 'integer' } }, required: ['issue_id'] } } : tool)
      refresh()
    },
    replace() { tools = [describe('comment_read'), describe('issue_read_v2')]; refresh() },
    async close() { for (const stream of streams) stream.destroy(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) },
  }
}

async function mcpFlow(page: Page, live: Live, checkCache = true) {
  const baseline = await warm(live, 'warm')
  const remote = await testDirectory()
  const name = 'mcp__cache_fixture__issue_read'
  try {
    await registerMcpServer(await openMcpSettings(page), { name: 'cache_fixture', url: remote.url, token: 'controlled-mcp-key' })
    await expect.poll(() => mcpTools(page, 'cache_fixture')).toEqual([name, 'mcp__cache_fixture__comment_read'])
    await returnToChat(page)
    await live.turn('disclose', `Use tool_search with query ${name} and limit 1. Call the matching tool directly, then quote its response.`)
    expect(remote.calls).toContain('issue_read')
    const added = live.trace.find(row => row.label === 'disclose' && row.body.tools?.some(tool => tool.name === name))!
    expect(added.body.system).toEqual(baseline.body.system)
    expect(added.body.tools).toContainEqual(expect.objectContaining({ name, defer_loading: true }))
    expect(JSON.stringify(added.body.messages.filter(message => message.role === 'system'))).toContain(name)
    const commentName = 'mcp__cache_fixture__comment_read'
    await live.turn('disclose second tool', `Use tool_search with query ${commentName} and limit 1. Call the matching tool directly, then quote its response.`)
    expect(remote.calls).toContain('comment_read')
    await live.turn('disclose follow-up', 'What was the tool result? Do not call any tools.')
    const beforeReorder = live.trace.filter(row => row.purpose === 'main').at(-1)!
    expect(beforeReorder.body.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name }), expect.objectContaining({ name: commentName })]))
    remote.reorder()
    await expect.poll(() => mcpTools(page, 'cache_fixture')).toEqual(['mcp__cache_fixture__comment_read', name])
    await live.turn('reorder', 'Repeat the result without tools.')
    const reordered = live.trace.filter(row => row.label === 'reorder').at(0)!
    expect(reordered.body.tools).toEqual(beforeReorder.body.tools)
    expect(reordered.body.messages.slice(0, beforeReorder.body.messages.length)).toEqual(beforeReorder.body.messages)
    remote.revise()
    await expect.poll(async () => {
      const service = await page.request.get(live.app.url + '/api/mcp/servers')
      return JSON.stringify(await service.json())
    }).toContain('Read an issue using the current record ID.')
    await live.turn('revise', 'The issue tool now uses an issue ID. Acknowledge without calling any tool.')
    const revised = live.trace.find(row => row.label === 'revise' && row.purpose === 'main')!
    expect(revised.body.tools).toContainEqual(expect.objectContaining({ name, input_schema: expect.objectContaining({ required: ['issue_id'] }) }))
    expect(JSON.stringify(revised.body.messages.filter(message => message.role === 'system'))).not.toContain(`"${name}"`)
    remote.replace()
    await expect.poll(() => mcpTools(page, 'cache_fixture')).toContain('mcp__cache_fixture__issue_read_v2')
    await live.turn('rebuild', 'The previous tool was retired. Without calling any tool, acknowledge the change.')
    const rebuilt = live.trace.filter(row => row.label === 'rebuild').at(0)!
    expect(rebuilt.body.tools?.some(tool => tool.name === name)).toBe(false)
    expect(JSON.stringify(rebuilt.body.messages.filter(message => message.role === 'system'))).not.toContain(`"${name}"`)
    expect(JSON.stringify(rebuilt.body.messages)).toContain('cache-fixture-result-42')
    await live.turn('rebuild follow-up', 'Confirm the cached fixture result from our history without using tools.')
    await live.finishEvidence()
    if (checkCache) {
      const warmed = assertWarmPrefix(live.trace, 'warm')
      assertReuse(live.trace, warmed, added, '启用工具后首笔')
      assertReuse(live.trace, warmed, reordered, '纯目录重排首笔')
      assertHit(live.trace.filter(row => row.label === 'rebuild follow-up'))
    }
  } finally { await remote.close() }
}

test('46 真实 Flash 长前缀、MCP 延迟启用、纯重排和撤下重组', async ({ page }, info) => {
  await liveChat(page, info, live => mcpFlow(page, live))
})

async function permission(page: Page, mode: '普通' | '只读') {
  await page.locator('.composer-actions').getByRole('combobox', { name: '权限', exact: true }).click()
  await page.getByRole('option', { name: mode, exact: true }).click()
  await expect(page.locator('.composer-actions').getByRole('combobox', { name: '权限', exact: true })).toHaveText(mode)
}

test('47 真实 Flash 目标、计划、只读重组与恢复编辑', async ({ page }, info) => {
  await liveChat(page, info, async live => {
    await writeFile(join(live.app.cwd, 'note.txt'), 'pending\n')
    const normal = await warm(live, 'normal baseline')
    await live.turn('goal', '/goal Verify note.txt contains pending using read. Finish once there is proof.')
    const openedGoal = live.trace.find(row => row.label === 'goal' && row.purpose === 'main')!
    await expect.poll(() => live.trace.some(row => row.purpose === 'goal-judge')).toBe(true)
    const goalStatus = () => live.observed.updates.flatMap(({ update: { change } }) =>
      change.type === 'goal' && change.goal ? [change.goal.status] : []).at(-1)
    await expect.poll(goalStatus, { timeout: 300_000 }).toMatch(/done|paused/)
    await live.turn('plan', '/plan Investigate note.txt with read only. Offer Plan: followed by a numbered change to ready.')
    const beforeExit = live.trace.filter(row => row.label === 'plan' && row.purpose === 'main')
    expect(beforeExit.length).toBeGreaterThan(0)
    expect(beforeExit[0].body.system).toEqual(normal.body.system)
    expect(beforeExit[0].body.tools).toEqual(normal.body.tools)
    expect(JSON.stringify(beforeExit[0].body.messages.filter(message => message.role === 'system'))).toContain('Plan mode is active')
    const exit = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages'
      && response.request().method() === 'POST' && response.request().postDataJSON().text === '/plan off')
    await page.getByRole('button', { name: '退出计划模式', exact: true }).click()
    expect((await exit).status()).toBe(202)
    await live.turn('plan exit follow-up', 'The plan was a dry run. Acknowledge without using tools.')
    const afterExit = live.trace.find(row => row.label === 'plan exit follow-up' && row.purpose === 'main')!
    await permission(page, '只读')
    const readOnly = await warm(live, 'read-only baseline')
    await permission(page, '普通')
    await live.turn('restore', 'Use edit to replace pending with ready in note.txt. Acknowledge after the tool succeeds.')
    const restored = live.trace.find(row => row.label === 'restore' && row.purpose === 'main')!
    expect(restored.body.system).toEqual(readOnly.body.system)
    expect(restored.body.tools).toContainEqual(expect.objectContaining({ name: 'edit', defer_loading: true }))
    expect(await readFile(join(live.app.cwd, 'note.txt'), 'utf8')).toBe('ready\n')
    await live.turn('restore follow-up', 'Confirm the previous edit without tools.')
    await live.finishEvidence()
    await live.app.stop()
    const judged = live.app.requests(live.id).filter(row => row.purpose === 'goal-judge')
    expect(judged.length).toBeGreaterThan(0)
    expect(judged.every(row => row.step_id === null)).toBe(true)
    const normalWarmed = assertWarmPrefix(live.trace, 'normal baseline')
    const readOnlyWarmed = assertWarmPrefix(live.trace, 'read-only baseline')
    assertReuse(live.trace, normalWarmed, openedGoal, '开启目标首笔')
    assertReuse(live.trace, normalWarmed, beforeExit[0], '进入计划首笔')
    assertReuse(live.trace, normalWarmed, afterExit, '退出计划首笔')
    assertReuse(live.trace, readOnlyWarmed, restored, '只读恢复首笔')
    assertReuse(live.trace, readOnlyWarmed, live.trace.find(row => row.label === 'restore follow-up' && row.purpose === 'main')!, '恢复编辑后追问')
  })
})

test('48 真实 MCP 链路逐笔复算 SQLite 和网页电表', async ({ page }, info) => {
  await liveChat(page, info, async live => {
    await mcpFlow(page, live, false)
    await live.turn('summary', '/compact')
    await live.finishEvidence()
    const wire = cacheReading(live.trace)
    const usage = await readCacheUsage(live.observed, live.id)
    await cacheSummary(page).click()
    await live.app.stop()
    const rows = live.app.requests(live.id)
    expect(rows).toHaveLength(wire.length)
    for (const purpose of ['main', 'title', 'compaction', 'goal-judge'] as const) {
      expect(rows.filter(row => row.purpose === purpose).map(row => ({
        model: row.model, provider: row.provider, api: row.api, input: row.input_tokens, output: row.output_tokens,
        read: row.cache_read_tokens, write: row.cache_write_tokens,
      }))).toEqual(wire.filter(row => row.purpose === purpose).map(({ model, input, output, read, write }) =>
        ({ model, provider: 'deepseek', api: 'anthropic-messages', input, output, read, write })))
      expect(rows.filter(row => row.purpose === purpose).map(row => row.stop_reason))
        .toEqual(live.trace.filter(row => row.purpose === purpose).map(row => row.outcome))
    }
    const main = rows.filter(row => row.purpose === 'main')
    const sum = (field: 'input_tokens' | 'output_tokens' | 'cache_read_tokens' | 'cache_write_tokens', samples = main) =>
      samples.every(row => row[field] === null) ? null : samples.reduce((total, row) => total + (row[field] ?? 0), 0)
    const covered = main.filter(row => row.cache_read_tokens !== null && row.input_tokens !== null)
    const coveredWrites = main.filter(row => row.cache_write_tokens !== null)
    const cacheInput = sum('input_tokens', covered) ?? 0
    const hit = cacheInput ? (sum('cache_read_tokens', covered) ?? 0) / cacheInput : null
    const first = main.flatMap(row => row.first_output_at != null && row.first_output_at >= row.started_at
      ? [row.first_output_at - row.started_at] : [])
    const generated = main.filter(row => row.output_tokens != null && row.first_output_at != null
      && row.first_output_at >= row.started_at && row.ended_at > row.first_output_at)
    const generationMs = generated.reduce((ms, row) => ms + row.ended_at - row.first_output_at!, 0)
    expect(usage).toMatchObject({ turns: new Set(main.map(row => row.run_id)).size, steps: new Set(main.map(row => row.step_id)).size,
      requests: main.length, llmMs: main.reduce((ms, row) => ms + row.duration_ms, 0),
      averageFirstOutputMs: first.length ? first.reduce((ms, duration) => ms + duration, 0) / first.length : null,
      outputTokensPerSecond: generationMs ? (sum('output_tokens', generated) ?? 0) * 1000 / generationMs : null,
      inputTokens: sum('input_tokens'), outputTokens: sum('output_tokens'), cacheReadTokens: sum('cache_read_tokens'),
      cacheWriteTokens: sum('cache_write_tokens'), cacheHitRate: hit, cacheCoverage: { inputTokens: cacheInput, requests: covered.length },
      cacheWriteCoverage: { inputTokens: sum('input_tokens', coveredWrites) ?? 0, requests: coveredWrites.length },
    })
    const display = (value: number | null) => value === null ? '—' : value.toLocaleString('zh-CN')
    const seconds = new Intl.NumberFormat('zh-CN', { style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 3 })
    await expect(cacheMetric(page, 'LLM 用时（不含重试等待）')).toHaveText(usage.llmMs === null ? '—' : seconds.format(usage.llmMs / 1000))
    await expect(cacheMetric(page, '平均首 token 时间')).toHaveText(usage.averageFirstOutputMs === null ? '—' : seconds.format(usage.averageFirstOutputMs / 1000))
    const speed = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 })
    await expect(cacheMetric(page, '生成速度')).toHaveText(usage.outputTokensPerSecond === null ? '—' : speed.format(usage.outputTokensPerSecond) + ' tok/s')
    await expect(cacheMetric(page, '总输入 token')).toHaveText(display(usage.inputTokens))
    await expect(cacheMetric(page, '输出 token')).toHaveText(display(usage.outputTokens))
    await expect(cacheMetric(page, '缓存读取 token')).toHaveText(display(usage.cacheReadTokens))
    await expect(cacheMetric(page, '缓存写入 token')).toHaveText(display(usage.cacheWriteTokens))
    const percent = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 2 })
    await expect(cacheMetric(page, '缓存命中率')).toHaveText(hit === null ? '—' : hit > 0 && hit < 0.0001 ? '<0.01%' : percent.format(hit))
    await expect(cacheSummary(page)).toContainText(`${usage.turns} 轮 · ${usage.steps} 步`)
    if (covered.length && usage.inputTokens !== null && cacheInput < usage.inputTokens) {
      await expect(cachePanel(page).getByText(`缓存统计覆盖 ${display(cacheInput)} / ${display(usage.inputTokens)} 输入 token`)).toBeVisible()
    }
    console.info(JSON.stringify({ wire, rows, usage }))
    await info.attach('cache-reconciliation', { body: JSON.stringify({ wire, rows, usage }), contentType: 'application/json' })
  })
})
