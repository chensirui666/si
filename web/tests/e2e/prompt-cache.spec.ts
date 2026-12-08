import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, test } from './chinese-fixture'
import { eventStream, fixtureReply, fixtureRequest } from './model-wire'
import { cacheMetric, cachePanel, cacheSummary, cacheTestServer, readCacheUsage, setupCacheChat, submitCacheChat } from './prompt-cache-utils'
import { openSession, ready, seedSession } from './test-utils'
import type { RequestRow } from './prompt-cache-utils'

test('23/34/35/37/40/42/43 重试、工具续步、模型切换与重启连续记账', async ({ page }) => {
  const routes: { purpose: string; session: string | null }[] = []
  let goalAttempts = 0
  const app = await cacheTestServer({ fetch: async (url, init) => {
    const request = fixtureRequest(url, String(init?.body))
    const opening = String(request.messages[0]?.content)
    const headers = new Headers(init?.headers)
    const session = headers.get('x-deepseek-harness-session-id')
    const purpose = opening.startsWith('GOAL_VERDICT') ? 'goal-judge'
      : opening.startsWith('Write a short, single-line title') ? 'title'
      : opening.startsWith('You summarize conversation history for a coding agent.') ? 'compaction' : 'main'
    routes.push({ purpose, session })
    if (purpose === 'goal-judge') {
      const { results } = JSON.parse(String(request.messages.at(-1)?.content))
      expect(results).toContainEqual(expect.objectContaining({ tool: 'read', failed: false, output: expect.stringContaining('verified') }))
      return fixtureReply(url, { content: JSON.stringify({ verdict: 'done', reason: 'Verified.', evidence: [results[0].id] }) })
    }
    if (purpose !== 'main') return fixtureReply(url, { content: 'Fixture summary.' })
    if (request.model === 'deepseek-v4-pro') {
      const raw = JSON.parse(String(init?.body))
      expect(raw.messages[0].role).toBe('system')
      expect(raw.messages.slice(1).every((message: { role: string }) => message.role !== 'system')).toBe(true)
      expect(JSON.stringify(raw)).not.toMatch(/tool_addition|defer_loading/)
      expect(request.reasoning_effort).toBe('max')
      return fixtureReply(url, { content: 'Pro resumed the conversation.' }, 'stop', { model: request.model,
        usage: { prompt_tokens: 200, completion_tokens: 13, total_tokens: 213, prompt_cache_hit_tokens: 100 } })
    }
    if (String(request.messages.at(-1)?.content).includes('Second session')) {
      return fixtureReply(url, { content: 'Second reply.' }, 'stop', { usage: { prompt_tokens: 200, completion_tokens: 13, total_tokens: 213, prompt_cache_hit_tokens: 0 } })
    }
    goalAttempts++
    if (goalAttempts === 1) {
      const start = { type: 'message_start', message: { id: 'failed', type: 'message', role: 'assistant', model: request.model, content: [],
        usage: { input_tokens: 16, output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 4 } } }
      const error = { type: 'error', error: { type: 'api_error', message: 'Internal server error' } }
      return new Response([start, error].map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), eventStream)
    }
    if (goalAttempts === 2) return fixtureReply(url, { tool_calls: [{ index: 0, id: 'read-proof', type: 'function',
      function: { name: 'read', arguments: '{"path":"proof.txt"}' } }] }, 'tool_calls', {
      usage: { prompt_tokens: 80, completion_tokens: 20, total_tokens: 100, prompt_cache_hit_tokens: 60, cache_write_tokens: 0 },
    })
    return fixtureReply(url, { content: 'The file was read, and its proof is verified.' }, 'stop', {
      usage: { prompt_tokens: 50, completion_tokens: 30, total_tokens: 80 },
    })
  } })
  try {
    let disconnect: (() => Promise<void>) | undefined
    await page.routeWebSocket('**/api/events', socket => {
      socket.connectToServer()
      disconnect = () => socket.close()
    })
    await writeFile(join(app.cwd, 'proof.txt'), 'verified')
    const { observed, workspaceId } = await setupCacheChat(page, app.authUrl, 'controlled-stage3-key')
    const first = await seedSession(page, observed, workspaceId)
    await submitCacheChat(page, observed, '/goal Confirm proof.txt contains verified. ' + 'Historical note. '.repeat(280))
    const verdict = () => observed.updates.flatMap(({ update: { change } }) => change.type === 'goal' && change.goal ? [change.goal] : []).at(-1)
    await expect.poll(verdict).toMatchObject({ status: 'done', evidence: [expect.any(String)] })
    await submitCacheChat(page, observed, '/compact')
    await expect(page.getByRole('region', { name: '压缩记录' })).toContainText('已完成')
    let original: RequestRow[] = []
    const beforeAudit = observed.snapshots.length
    await app.restart(() => { original = app.requests(first) })
    await ready(page, observed, beforeAudit, false)
    expect(original).toHaveLength(6)
    expect(original.filter(row => row.purpose !== 'main').map(row => row.purpose).sort()).toEqual(['compaction', 'goal-judge', 'title'])
    const main = original.filter(row => row.purpose === 'main')
    expect(main.map(row => [row.stop_reason, row.input_tokens, row.output_tokens, row.cache_read_tokens, row.cache_write_tokens])).toEqual([
      ['error', 20, 3, 0, 4], ['toolUse', 80, 20, 60, 0], ['stop', 50, 30, null, null],
    ])
    expect(new Set(main.map(row => row.step_id)).size).toBe(2)
    expect(new Set(main.map(row => row.run_id)).size).toBe(1)
    expect(routes.filter(row => row.purpose === 'main').map(row => row.session)).toEqual([first, first, first])
    const auxiliary = routes.filter(row => row.purpose !== 'main').map(row => row.session)
    expect(auxiliary).not.toContain(first)
    expect(new Set(auxiliary).size).toBe(3)
    const usage = await readCacheUsage(observed, first)
    expect(usage).toMatchObject({ turns: 1, steps: 2, requests: 3, inputTokens: 150, outputTokens: 53, cacheReadTokens: 60,
      cacheWriteTokens: 4, cacheHitRate: 0.6, cacheCoverage: { requests: 2, inputTokens: 100 },
      cacheWriteCoverage: { requests: 2, inputTokens: 100 } })
    const verify = async () => {
      if (!await cachePanel(page).isVisible()) await cacheSummary(page).click()
      await expect(cacheSummary(page)).toContainText('1 轮 · 2 步')
      await expect(cacheMetric(page, '总输入 token')).toHaveText('150')
      await expect(cacheMetric(page, '输出 token')).toHaveText('53')
      await expect(cacheMetric(page, '缓存读取 token')).toHaveText('60')
      await expect(cacheMetric(page, '缓存写入 token')).toHaveText('4')
      await expect(cacheMetric(page, '缓存命中率')).toHaveText('60%')
      await expect(cachePanel(page).getByText('缓存统计覆盖 100 / 150 输入 token')).toBeVisible()
      await expect(cachePanel(page).getByText('缓存写入统计覆盖 100 / 150 输入 token')).toBeVisible()
      expect(await readCacheUsage(observed, first)).toEqual(usage)
    }
    await verify()
    const second = await seedSession(page, observed, workspaceId)
    await submitCacheChat(page, observed, 'Second session')
    expect(routes.filter(row => row.purpose === 'main').at(-1)?.session).toBe(second)
    await expect(cachePanel(page)).toBeVisible()
    await expect(cacheSummary(page)).toContainText('1 轮 · 1 步')
    await expect(cacheMetric(page, '总输入 token')).toHaveText('200')
    await expect(cacheMetric(page, '缓存命中率')).toHaveText('0%')
    await openSession(page, observed, first)
    await verify()

    const snapshotCount = observed.snapshots.length
    await page.reload()
    await ready(page, observed, snapshotCount, false)
    await verify()
    const reconnectCount = observed.snapshots.length
    const closes = observed.closed
    await disconnect!()
    await expect.poll(() => observed.closed).toBeGreaterThan(closes)
    await ready(page, observed, reconnectCount, false)
    await verify()

    const beforeRestart = observed.snapshots.length
    await app.restart(() => { expect(app.requests(first)).toEqual(original) })
    await ready(page, observed, beforeRestart, false)
    await verify()
    const selected = await page.request.put(app.url + '/api/model-selection', {
      data: { sessionId: first, provider: 'deepseek', modelId: 'deepseek-v4-pro', reasoningEffort: 'max' },
    })
    expect(selected.status()).toBe(200)
    await expect(page.getByRole('combobox', { name: '模型', exact: true })).toHaveText('DeepSeek V4 Pro')
    await submitCacheChat(page, observed, 'Resume the same conversation with a new model.')
    await expect(cacheMetric(page, '总输入 token')).toHaveText('350')
    await expect(cacheMetric(page, '输出 token')).toHaveText('66')
    expect(await readCacheUsage(observed, first)).toMatchObject({ turns: 2, steps: 3, requests: 4, inputTokens: 350 })
    await app.stop()
    expect(app.requests(first).filter(row => row.purpose === 'main').map(row => [row.model, row.api])).toEqual([
      ['deepseek-flash', 'anthropic-messages'], ['deepseek-flash', 'anthropic-messages'], ['deepseek-flash', 'anthropic-messages'],
      ['deepseek-v4-pro', 'openai-completions'],
    ])
  } finally { await app.close() }
})
