import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebServer } from '@agent-learning/server'
import { expect, test } from './chinese-fixture'
import { startModelServer } from './model-server'
import { readCacheUsage } from './prompt-cache-utils'
import { eventStream, fixtureRequest, fixtureStream } from './model-wire'
import { addWorkspace, authorize, observe, ready, saveKey, seedSession } from './test-utils'

function compactionServer(temporary: string, modelOptions: NonNullable<ConstructorParameters<typeof WebServer>[0]>['modelOptions'], port = 0) {
  return new WebServer({
    port,
    sessionPath: join(temporary, 'sessions.sqlite'),
    browserSecretPath: join(temporary, 'browser-auth.json'),
    modelAuthPath: join(temporary, 'auth.json'),
    workspacePath: join(temporary, 'workspaces.json'),
    webSettingsPath: join(temporary, 'settings.json'),
    skillHome: join(temporary, 'skill-home'),
    globalContextDirectory: join(temporary, 'global-context'),
    directoryPicker: async () => temporary,
    plugins: { refreshOnStart: false },
    compaction: { triggerTokens: 100_000, keepRecentTokens: 30 },
    modelOptions,
  })
}

test('44 手动压缩保留累计用量，容量重估并在刷新和服务重启后保留', async ({ page }) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-compaction-meter-'))
  const model = await startModelServer({ promptTokens: 8000 })
  const createServer = (port = 0) => compactionServer(temporary, { baseURL: model.baseURL }, port)
  let server = createServer()
  try {
    const observed = observe(page)
    const started = await server.start()
    await authorize(page, started.authUrl)
    const sessionId = await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-stage3-key')
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const readUsage = () => readCacheUsage(observed, sessionId)
    const summary = page.locator('.session-usage-summary')
    const detail = page.getByRole('region', { name: '主对话累计用量' })
    let beforeCompaction: Awaited<ReturnType<typeof readUsage>> | undefined
    let oldCapacity: number | undefined
    for (const [index, prompt] of ['过去的工作记录。'.repeat(300), '这是需要保留的近期工作。', '/compact'].entries()) {
      if (prompt === '/compact') {
        beforeCompaction = await readUsage()
        expect(beforeCompaction).toMatchObject({ turns: 2, steps: 2, requests: 2 })
        oldCapacity = observed.updates.filter(({ update }) => update.contextUsage?.tokens !== undefined).at(-1)?.update.contextUsage?.tokens
        await expect(summary).toContainText('2 轮 · 2 步')
      }
      const previousUpdates = observed.updates.length
      await editor.fill(prompt)
      await send.click()
      await expect.poll(() => model.exchanges.length).toBe(index + 1)
      const exchange = model.exchanges[index]!
      exchange.delta({ content: prompt === '/compact' ? '旧日志已整理为摘要。' : '工作已记录。' })
      exchange.finish()
      await expect.poll(() => observed.updates.slice(previousUpdates).some(({ update }) =>
        update.change.type === 'task' && update.change.running === null)).toBe(true)
    }
    await expect(page.getByRole('region', { name: '压缩记录' })).toContainText('已完成')
    const usage = observed.updates.filter(({ update }) =>
      update.change.type === 'task' && update.change.running === null).at(-1)?.update.contextUsage
    expect(usage?.tokens).toBeGreaterThan(0)
    expect(usage?.tokens).toBeLessThan(oldCapacity!)
    expect(await readUsage()).toEqual(beforeCompaction)
    await summary.click()
    await expect(detail).toBeVisible()
    await expect(summary).toContainText('2 轮 · 2 步')
    expect(usage?.contextWindow).toBeGreaterThan(0)
    const { systemTokens, toolsTokens, messageTokens } = usage!.breakdown
    expect(usage!.tokens).toBe(systemTokens! + toolsTokens! + messageTokens)
    const meter = page.getByRole('button', { name: '对话容量 ' + Math.round(usage!.tokens! / usage!.contextWindow! * 100) + '%' })
    const usedRing = meter.locator('circle.context-ring-used')
    await expect(usedRing).toBeVisible()
    await expect.poll(() => model.titleExchanges.length).toBe(1)

    const reload = async () => {
      const before = observed.snapshots.length
      await page.reload()
      await ready(page, observed, before, false)
      const opened = observed.snapshots.at(-1)!
      expect(opened.sessionId).toBe(sessionId)
      await expect(usedRing).toBeVisible()
      expect(opened.snapshot.contextUsage).toEqual(usage)
      expect(opened.snapshot.modelUsage).toEqual(beforeCompaction)
      await expect(summary).toContainText('2 轮 · 2 步')
      expect(observed.submissions).toHaveLength(3)
      expect(model.exchanges).toHaveLength(3)
      expect(model.titleExchanges).toHaveLength(1)
      return opened.snapshot
    }
    const warm = await test.step('立即刷新页面', reload)
    expect(warm.messages).toHaveLength(4)
    await test.step('重启服务后重新打开同一会话', async () => {
      await server.close()
      server = createServer(Number(new URL(started.url).port))
      await server.start()
      const cold = await reload()
      expect(cold.messages).toEqual(warm.messages)
      expect(cold.compactions).toEqual(warm.compactions)
    })
  } finally {
    await Promise.allSettled([server.close(), model.close()])
    await rm(temporary, { recursive: true, force: true })
  }
})

test('重开会话后发送短消息，在模型回复前沿用上次的上下文用量', async ({ page }) => {
  const temporary = await mkdtemp(join(tmpdir(), 'agent-compaction-meter-'))
  const promptTokens = 64_000
  const finishReply: ((content: string) => void)[] = []
  const controlledFetch: typeof fetch = async (url, init) => {
    const body = fixtureRequest(url, String(init?.body))
    const title = String(body.messages[0]?.content).startsWith('Write a short, single-line title')
    return new Response(new ReadableStream<Uint8Array>({ start(controller) {
      const upstream = fixtureStream(url, frame => controller.enqueue(new TextEncoder().encode(frame)), {
        id: 'meter-calibration', model: 'deepseek-flash', usage: { prompt_tokens: promptTokens, completion_tokens: 9, total_tokens: promptTokens + 9 },
      })
      const finish = (content: string) => {
        upstream.delta({ content })
        upstream.finish()
        controller.close()
      }
      if (title) finish('容量回归测试')
      else {
        finishReply.push(finish)
        init?.signal?.addEventListener('abort', () => controller.error(new DOMException('cancelled', 'AbortError')), { once: true })
      }
    } }), eventStream)
  }
  const createServer = (port = 0) => compactionServer(temporary, { fetch: controlledFetch }, port)
  let server = createServer()
  try {
    const observed = observe(page)
    const started = await server.start()
    await authorize(page, started.authUrl)
    const sessionId = await seedSession(page, observed, await addWorkspace(page))
    await saveKey(page, 'controlled-stage3-key')
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    const send = page.getByRole('button', { name: '发送', exact: true })
    const latestFinishedUsage = () => observed.updates.filter(({ update }) =>
      update.change.type === 'task' && update.change.running === null).at(-1)?.update.contextUsage
    await editor.fill('记录这段对话。')
    await send.click()
    await expect.poll(() => finishReply.length).toBe(1)
    finishReply[0]!('已记录。')
    await expect.poll(() => latestFinishedUsage()?.tokens).toBeGreaterThanOrEqual(promptTokens)

    const previousUsage = latestFinishedUsage()!
    const meter = page.getByRole('button', {
      name: '对话容量 ' + Math.round(previousUsage.tokens! / previousUsage.contextWindow! * 100) + '%',
      exact: true,
    })
    await expect(meter).toBeVisible()
    const beforeRestart = observed.snapshots.length
    await server.close()
    server = createServer(Number(new URL(started.url).port))
    await server.start()
    await page.reload()
    await ready(page, observed, beforeRestart, false)
    expect(observed.snapshots.at(-1)).toMatchObject({ sessionId, snapshot: { contextUsage: previousUsage } })
    await expect(meter).toBeVisible()

    const beforeSend = observed.updates.length
    await editor.fill('收到')
    await send.click()
    await expect.poll(() => finishReply.length).toBe(2)
    const acceptedTokens = () => observed.updates.slice(beforeSend).find(({ update }) =>
      update.change.type === 'accepted')?.update.contextUsage?.tokens
    await expect.poll(acceptedTokens).toBeDefined()
    expect(acceptedTokens()).toBeGreaterThanOrEqual(previousUsage.tokens!)
    expect(acceptedTokens()).toBeLessThan(previousUsage.tokens! + 100)
    await expect(meter).toBeVisible()
    finishReply[1]!('好的。')
    await expect.poll(() => observed.updates.slice(beforeSend).some(({ update }) =>
      update.change.type === 'task' && update.change.running === null)).toBe(true)
    expect(latestFinishedUsage()?.tokens).toBeGreaterThanOrEqual(promptTokens)
    expect(latestFinishedUsage()?.tokens).toBeLessThan(promptTokens + 100)
    await expect(meter).toBeVisible()
  } finally {
    await server.close()
    await rm(temporary, { recursive: true, force: true })
  }
})
