import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, test as base, type Page } from './chinese-fixture'
import { startModelServer } from './model-server'
import { addWorkspace, authorize, observe, saveKey, startBackend, stop } from './test-utils'

type Exchange = Awaited<ReturnType<typeof startModelServer>>['exchanges'][number]

const test = base.extend<{ harness: {
  workspace: string
  url: string
  observed: ReturnType<typeof observe>
  exchanges: Exchange[]
  exchange(index: number): Promise<Exchange>
} }>({
  harness: async ({ page }, use) => {
    const workspace = await mkdtemp(join(tmpdir(), 'si-goal-browser-'))
    const provider = await startModelServer()
    let backend: Awaited<ReturnType<typeof startBackend>> | undefined
    try {
      backend = await startBackend(join(workspace, 'browser-auth.json'), 0, provider.baseURL)
      const observed = observe(page)
      await authorize(page, backend.result.authUrl)
      await addWorkspace(page)
      await saveKey(page, 'controlled-stage3-key')
      await use({ workspace, url: backend.result.url, observed, exchanges: provider.exchanges,
        async exchange(index) {
          await expect.poll(() => provider.exchanges.length, { intervals: [15, 30, 60] }).toBeGreaterThan(index)
          return provider.exchanges[index]!
        } })
    } finally {
      await Promise.allSettled([stop(backend?.child), provider.close()])
      await rm(workspace, { recursive: true, force: true })
    }
  },
})

const goalBar = (page: Page) => page.getByRole('region', { name: '持续目标', exact: true })
const editor = (page: Page) => page.getByRole('textbox', { name: '消息', exact: true })
const sendButton = (page: Page) => page.getByRole('button', { name: '发送', exact: true })
const controlPath = (id: string) => `/api/sessions/${id}/goal/control`
const respond = (exchange: Exchange, content: string) => {
  exchange.delta({ content })
  exchange.finish()
}

async function send(page: Page, text: string) {
  await editor(page).fill(text)
  await expect(sendButton(page)).toBeEnabled()
  await sendButton(page).click()
}

test('目标 01/19/22：新会话补全并创建，暂停让在途 Bash 收尾，删除保留已排队的用户消息', async ({ page, context, harness }) => {
  const { exchange, exchanges, observed, workspace, url } = harness
  const objective = '修改一个样本文件，并确认内容为完成'
  await expect(page.locator('.chat-page')).toHaveAttribute('data-connection', 'ready')
  await editor(page).click()
  await editor(page).pressSequentially('/go')
  const goalOption = page.getByRole('option', { name: /^\/goal/ })
  await expect(goalOption).toBeVisible()
  await goalOption.click()
  await expect(editor(page)).toHaveText('/goal')
  await expect(sendButton(page)).toBeDisabled()
  expect(exchanges).toHaveLength(0)
  await expect(page.locator('.chat-page')).toHaveAttribute('data-new-session', 'true')
  const start = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/start')
  await send(page, `/goal ${objective}`)
  const firstReceipt = await start
  expect(firstReceipt.status()).toBe(202)
  const { session: { id: sessionId }, accepted: { userMessageId } } = await firstReceipt.json()
  const bar = goalBar(page)
  await expect(bar).toContainText(objective)
  await expect(bar.getByText('进行中', { exact: true })).toHaveCount(0)
  await expect(bar.getByText('已用 0 / 20 轮', { exact: true })).toHaveCount(0)
  await expect(bar.getByRole('button', { name: '暂停目标' })).toBeEnabled()
  await expect(bar.getByRole('button', { name: '删除目标' })).toBeEnabled()
  await expect.poll(() => observed.snapshots.find(item => item.sessionId === sessionId)?.snapshot).toMatchObject({
    goal: { status: 'active', objective, turnsUsed: 0 }, messages: expect.arrayContaining([expect.objectContaining({ id: userMessageId })]),
  })
  const first = await exchange(0)
  first.delta({ tool_calls: [{ index: 0, id: 'held-goal-tool', type: 'function', function: {
    name: 'bash', arguments: JSON.stringify({ command: "touch goal-tool-started; while [ ! -e goal-tool-release ]; do sleep 0.05; done; printf 完成 > result.txt; printf %s 已写入" }),
  } }] })
  first.finish('tool_calls')
  await expect.poll(() => readFile(join(workspace, 'goal-tool-started'), 'utf8').catch(() => undefined)).toBe('')

  const peer = await context.newPage()
  await peer.goto(url)
  await expect(goalBar(peer)).toContainText(objective)
  const paused = page.waitForResponse(response => new URL(response.url()).pathname === controlPath(sessionId))
  await bar.getByRole('button', { name: '暂停目标' }).click()
  const pauseReply = await paused
  expect(pauseReply.status()).toBe(200)
  const { goal: oldGoal } = await pauseReply.json()
  expect(pauseReply.request().postDataJSON()).toMatchObject({ action: 'pause', goalId: oldGoal.id, expectedRevision: oldGoal.revision - 1 })
  expect(oldGoal).toMatchObject({ status: 'paused' })
  await expect(bar.getByRole('button', { name: '继续目标' })).toBeEnabled()
  await expect(goalBar(peer).getByRole('button', { name: '继续目标' })).toBeEnabled()
  await expect(page.getByRole('button', { name: '中止', exact: true })).toBeEnabled()
  await writeFile(join(workspace, 'goal-tool-release'), '')
  const afterTool = await exchange(1)
  expect(afterTool.body.messages.filter(message => message.role === 'tool').at(-1)).toMatchObject({ tool_call_id: 'held-goal-tool', content: expect.stringContaining('已写入') })
  expect(afterTool.body.messages.at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('goal is paused') })
  expect(await readFile(join(workspace, 'result.txt'), 'utf8')).toBe('完成')
  respond(afterTool, '暂停前已启动的轮次正常结束。')
  const messages = page.getByRole('region', { name: '消息列表' })
  await expect(messages).toContainText('暂停前已启动的轮次正常结束。')
  await expect(sendButton(page)).toBeVisible()
  await expect(bar.getByRole('button', { name: '继续目标' })).toBeEnabled()
  expect(exchanges).toHaveLength(2)

  await peer.reload()
  await expect(goalBar(peer).getByRole('button', { name: '继续目标' })).toBeEnabled()
  await bar.getByRole('button', { name: '继续目标' }).click()
  const resumed = await exchange(2)
  await expect(bar.getByRole('button', { name: '暂停目标' })).toBeEnabled()
  const queued = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
  await send(page, '这是用户排队的普通消息。')
  expect(await (await queued).json()).toMatchObject({ kind: 'queued' })
  const deleted = page.waitForResponse(response => new URL(response.url()).pathname === controlPath(sessionId))
  await bar.getByRole('button', { name: '删除目标' }).click()
  const deleteReply = await deleted
  expect(deleteReply.status()).toBe(200)
  expect(deleteReply.request().postDataJSON()).toMatchObject({ action: 'clear', goalId: oldGoal.id })
  expect(await deleteReply.json()).toMatchObject({ goal: null })
  await expect(bar).toHaveCount(0)
  await expect(goalBar(peer)).toHaveCount(0)
  const stale = await peer.request.post(url + controlPath(sessionId), {
    headers: { Origin: url }, data: { action: 'resume', goalId: oldGoal.id, expectedRevision: oldGoal.revision },
  })
  expect(stale.status()).toBe(409)
  expect(resumed.closed).toBe(false)
  respond(resumed, '删除前已启动的轮次正常结束。')
  const user = await exchange(3)
  expect(user.body.messages.filter(message => message.role === 'user').at(-1)?.content).toBe('这是用户排队的普通消息。')
  expect(user.body.messages.at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('goal is cleared') })
  respond(user, '普通消息已处理。')
  await expect(messages).toContainText('删除前已启动的轮次正常结束。')
  await expect(messages).toContainText('普通消息已处理。')
  await expect(sendButton(page)).toBeVisible()
  expect(exchanges).toHaveLength(4)
})

test('目标 21：用满 20 轮后点击 Run，沿用原目标并从零计数', async ({ page, harness }) => {
  const { exchange, observed } = harness
  await send(page, '/goal 完成一组多步骤检查')
  const original = () => observed.snapshots.find(entry => entry.snapshot.goal)?.snapshot.goal
  await expect.poll(original).toMatchObject({ status: 'active', turnsUsed: 0 })
  const goal = original()!
  const latestGoal = () => observed.updates.flatMap(({ update: { change } }) =>
    change.type === 'goal' && change.goal?.id === goal.id ? [change.goal] : [],
  ).at(-1)
  for (let round = 1; round <= 20; round++) {
    const work = await exchange((round - 1) * 2)
    respond(work, `第 ${round} 轮检查结束`)
    const judge = await exchange(round * 2 - 1)
    expect(judge.body.messages.some(message => message.role === 'system' && String(message.content).includes('GOAL_VERDICT'))).toBe(true)
    respond(judge, JSON.stringify({ verdict: 'continue', reason: '继续检查余项', evidence: [] }))
  }
  const bar = goalBar(page)
  await expect.poll(latestGoal).toMatchObject({ status: 'paused', turnsUsed: 20 })
  await expect(bar.getByRole('button', { name: '继续目标' })).toBeEnabled()
  await expect(bar).toContainText('已用完 20 轮')
  await editor(page).fill('/go')
  await expect(page.getByRole('option', { name: '/goal 创建持续目标' })).toBeVisible()
  await editor(page).fill('')

  const continuation = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/goal/control'))
  await bar.getByRole('button', { name: '继续目标' }).click()
  const receipt = await continuation
  expect(receipt.status()).toBe(200)
  expect(receipt.request().postDataJSON()).toMatchObject({ action: 'resume', goalId: goal.id })
  expect(await receipt.json()).toMatchObject({ goal: { id: goal.id, status: 'active', turnsUsed: 0 } })
  const work = await exchange(40)
  expect(JSON.stringify(work.body.messages)).toContain('第 20 轮检查结束')
  work.delta({ tool_calls: [{ index: 0, id: 'final-goal-check', type: 'function', function: {
    name: 'bash', arguments: JSON.stringify({ command: 'printf goal-verification' }),
  } }] })
  work.finish('tool_calls')
  respond(await exchange(41), '检查全部完成。')
  const judge = await exchange(42)
  const { results } = JSON.parse(String(judge.body.messages.at(-1)?.content)) as { results: { id: string; output: string }[] }
  const evidence = results.find(result => result.output.includes('goal-verification'))?.id
  expect(evidence).toBeTruthy()
  respond(judge, JSON.stringify({ verdict: 'done', reason: '所有检查完成', evidence: [evidence] }))
  await expect.poll(latestGoal).toMatchObject({ status: 'done', turnsUsed: 1 })
  await expect(bar).toHaveCount(0)
  const messages = page.getByRole('region', { name: '消息列表' })
  const conclusion = messages.getByText('目标已完成。', { exact: true })
  const finalCheck = messages.locator('details.process-group .goal-check').filter({ hasText: '所有检查完成' })
  await expect(conclusion).toBeVisible()
  await expect(finalCheck).toContainText('goal-verification')
  await expect(messages.getByText('继续执行目标', { exact: true })).toHaveCount(0)
  await page.reload()
  await expect(conclusion).toBeVisible()
  await expect(finalCheck).toContainText('goal-verification')
  await expect(bar).toHaveCount(0)
})

test('自动续跑的阶段总结与判定留在执行过程，完成后只复制最终答复和结论', async ({ page, context, harness }) => {
  const { exchange } = harness
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const firstSummary = '工作区已经核对。'
  const secondSummary = '浏览器已启动，准备检查渲染。'
  const finalAnswer = '浏览器渲染正常，检查已经完成。'
  const completion = '目标已完成。'
  const initialReason = '工作区已核对，还需要检查浏览器。'
  const secondReason = '还需要确认渲染结果。'
  const finalReason = '工作区与渲染记录满足目标条件。'
  await send(page, '/goal 核对工作区并完成剩余检查')
  const first = await exchange(0)
  first.delta({ tool_calls: [{ index: 0, id: 'verify-workspace', type: 'function', function: {
    name: 'bash', arguments: JSON.stringify({ command: 'printf "%s" workspace-confirmed' }),
  } }] })
  first.finish('tool_calls')
  respond(await exchange(1), firstSummary)
  const judge = await exchange(2)
  const { results } = JSON.parse(String(judge.body.messages.at(-1)?.content)) as { results: { id: string; output: string }[] }
  const evidence = results.find(result => result.output.includes('workspace-confirmed'))?.id
  expect(evidence).toBeTruthy()
  respond(judge, JSON.stringify({ verdict: 'continue', reason: initialReason, evidence: [evidence] }))
  respond(await exchange(3), secondSummary)
  respond(await exchange(4), JSON.stringify({ verdict: 'continue', reason: secondReason, evidence: [] }))
  const finalWork = await exchange(5)
  const messages = page.getByRole('region', { name: '消息列表' })
  const copy = () => messages.getByRole('button', { name: '复制整条回复', exact: true })
  const processes = messages.locator('details.process-group')
  await expect(messages.getByText('继续执行目标', { exact: true })).toHaveCount(0)
  await expect(copy()).toHaveCount(0)

  async function openProcess(process: ReturnType<Page['locator']>) {
    await expect(process).toHaveCount(1)
    if (await process.getAttribute('open') === null) await process.locator(':scope > summary').click()
  }

  async function verifyStage(text: string) {
    const process = processes.filter({ hasText: text })
    await openProcess(process)
    await expect(process.getByText(text, { exact: true })).toBeVisible()
    await expect(messages.getByText(text, { exact: true })).toHaveCount(1)
  }

  async function verifyCheck(reason: string, output?: string) {
    const check = processes.locator('.goal-check').filter({ hasText: reason })
    await openProcess(processes.filter({ has: page.locator('.goal-check').filter({ hasText: reason }) }))
    const summary = check.locator(':scope > summary')
    await expect(summary).toContainText('检查目标')
    await expect(summary).toBeVisible()
    await expect(check.getByText(reason, { exact: true })).toBeHidden()
    await summary.click()
    await expect(check.getByText(reason, { exact: true })).toBeVisible()
    if (output) await expect(check.locator('pre').filter({ hasText: output })).toBeVisible()
  }

  await verifyStage(firstSummary)
  await verifyStage(secondSummary)
  await verifyCheck(initialReason, 'workspace-confirmed')
  await verifyCheck(secondReason)
  await expect(copy()).toHaveCount(0)

  respond(finalWork, finalAnswer)
  const finalJudge = await exchange(6)
  await expect(copy()).toHaveCount(0)
  respond(finalJudge, JSON.stringify({ verdict: 'done', reason: finalReason, evidence: [evidence] }))
  await expect(messages.getByText(finalAnswer, { exact: true })).toBeVisible()
  await expect(messages.getByText(completion, { exact: true })).toBeVisible()
  await expect(copy()).toHaveCount(1)
  await copy().click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(`${finalAnswer}\n\n${completion}`)
  await verifyCheck(finalReason, 'workspace-confirmed')

  const followUp = '这是用户主动发送的普通问题。'
  const followUpAnswer = '这是新的普通回复。'
  await send(page, followUp)
  const ordinary = await exchange(7)
  expect(ordinary.body.messages.filter(message => message.role === 'user').at(-1)?.content).toBe(followUp)
  expect(ordinary.body.messages.at(-1)).toMatchObject({ role: 'system', content: expect.stringContaining('goal is done') })
  respond(ordinary, followUpAnswer)
  await expect(messages.getByText(followUpAnswer, { exact: true })).toBeVisible()
  await copy().last().click()
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(followUpAnswer)

  await page.reload()
  await expect(copy()).toHaveCount(2)
  await expect(messages.getByText(finalAnswer, { exact: true })).toBeVisible()
  await expect(messages.getByText(followUpAnswer, { exact: true })).toBeVisible()
  await verifyStage(firstSummary)
  await verifyStage(secondSummary)
  await verifyCheck(initialReason, 'workspace-confirmed')
  await verifyCheck(finalReason, 'workspace-confirmed')
  await expect(messages.getByText('继续执行目标', { exact: true })).toHaveCount(0)
})
