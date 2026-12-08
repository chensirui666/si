import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionStore, type SessionSummary } from '@agent-learning/coding-agent'
import { expect, it, vi } from 'vitest'
import { deepseek, finish, fixture, stop, userTexts } from './collaboration-fixture.js'

const verdict = (decision: 'continue' | 'done', reason = '已核对本轮结果') =>
  JSON.stringify({ verdict: decision, reason, evidence: [] })

it('recovers a dispatched request and settles its logical step after SIGKILL', async () => {
  const { directory, start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'interrupted', 'Hold the streaming request.')
  const request = await requestNumber(1)
  request.delta({ content: 'First fragment before process exit.' })
  await vi.waitFor(async () => expect(JSON.stringify((await app.snapshot(id)).messages)).toContain('First fragment before process exit.'))
  expect(await stop(app.child, 'SIGKILL')).toEqual([null, 'SIGKILL'])
  const path = join(directory, 'sessions.sqlite')
  const persisted = new DatabaseSync(path, { readOnly: true })
  let requestId: unknown
  try {
    const row = persisted.prepare("SELECT * FROM model_requests WHERE session_id = ? AND purpose = 'main'").get(id)!
    expect(row).toMatchObject({ stop_reason: 'pending', step_settled: 0, first_output_at: expect.any(Number), input_tokens: 17, output_tokens: 0 })
    requestId = row.id
  } finally { persisted.close() }
  const reopened = await start()
  const state = await reopened.snapshot(id)
  expect(state.running).toBeNull()
  expect(state.modelUsage).toMatchObject({ turns: 1, steps: 1, requests: 1, inputTokens: 17 })
  await stop(reopened.child, 'SIGTERM')
  const completed = new DatabaseSync(path, { readOnly: true })
  try {
    expect(completed.prepare("SELECT id, stop_reason, step_settled, input_tokens FROM model_requests WHERE session_id = ? AND purpose = 'main'").all(id))
      .toEqual([{ id: requestId, stop_reason: 'interrupted', step_settled: 1, input_tokens: 17 }])
  } finally { completed.close() }
}, 20_000)

it('sends the objective and verification instructions in the Flash goal delta after a process interruption', async () => {
  const { start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  const objective = 'Verify the recovery fixture.'
  await app.accept(id, 'goal', '/goal ' + objective)
  const opened = await requestNumber(1)
  opened.delta({ content: 'Working before interruption.' })
  expect(await stop(app.child, 'SIGKILL')).toEqual([null, 'SIGKILL'])
  const reopened = await start()
  const resumed = await requestNumber(2)
  const systems = resumed.body.messages.filter(message => message.role === 'system')
  expect(systems[0]).toEqual(opened.body.messages.find(message => message.role === 'system'))
  expect(systems.at(-1)?.content).toContain(objective)
  expect(systems.at(-1)?.content).toMatch(/goalRound[\s\S]*The service was interrupted[\s\S]*Verify unknown outcomes/)
  const goal = (await reopened.snapshot(id)).goal!
  expect((await reopened.call(`/api/sessions/${id}/goal/control`, { action: 'pause', goalId: goal.id, expectedRevision: goal.revision })).status).toBe(200)
  finish(resumed)
}, 20_000)

it('20–22 目标开启、续轮、暂停、恢复与结束保留出站前缀，拒绝旧版本', async () => {
  const { start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  const idle = () => vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  const control = (action: string, goal: { id: string; revision: number }) =>
    app.call(`/api/sessions/${id}/goal/control`, { action, goalId: goal.id, expectedRevision: goal.revision })
  const system = (request: Awaited<ReturnType<typeof requestNumber>>) => request.body.messages.filter(message => message.role === 'system')
  await app.accept(id, 'old-1', 'First conversation.')
  finish(await requestNumber(1), 'First reply.')
  await idle()
  await app.accept(id, 'old-2', 'Second conversation.')
  const baseline = await requestNumber(2)
  finish(baseline, 'Second reply.')
  await idle()

  const objective = 'Verify the search fixture.'
  await app.accept(id, 'goal', '/goal ' + objective)
  const opened = await requestNumber(3)
  const opening = system(baseline)[0]
  expect(system(opened)[0]).toEqual(opening)
  expect(opened.body.tools).toEqual(baseline.body.tools)
  expect(opened.body.messages.slice(0, baseline.body.messages.length)).toEqual(baseline.body.messages)
  expect(system(opened).slice(1)).toEqual([expect.objectContaining({ content: expect.stringContaining('Active goal (user supplied): ' + JSON.stringify(objective)) })])
  finish(opened, 'Initial work.')
  finish(await requestNumber(4), verdict('continue', 'Perform the remaining check.'))
  const continued = await requestNumber(5)
  expect(system(continued).slice(0, -1)).toEqual(system(opened))
  expect(system(continued).at(-1)?.content).toMatch(/goalRound[\s\S]*Perform the remaining check/)
  expect(system(continued).at(-1)?.content).toContain(objective)
  expect(userTexts(continued).at(-1)).toContain('Continue the goal')
  const active = (await app.snapshot(id)).goal!
  expect((await control('pause', active)).status).toBe(200)
  finish(continued, 'Paused work completed.')
  await idle()
  await app.accept(id, 'paused-chat', 'Explain the history.')
  const pausedChat = await requestNumber(6)
  expect(system(pausedChat).slice(0, -1)).toEqual(system(continued))
  expect(system(pausedChat).at(-1)?.content).toContain('goal is paused')
  finish(pausedChat, 'The history stands.')
  await idle()

  const paused = (await app.snapshot(id)).goal!
  expect((await control('resume', paused)).status).toBe(200)
  expect((await control('resume', paused)).status).toBe(409)
  const resumed = await requestNumber(7)
  expect(system(resumed).slice(0, -1)).toEqual(system(pausedChat))
  expect(system(resumed).at(-1)?.content).toContain(objective)
  expect(system(resumed).at(-1)?.content).toMatch(/goalRound[\s\S]*Continue the goal/)
  expect((await app.snapshot(id)).runs?.filter(run => run.goal?.source === 'resume')).toHaveLength(1)
  expect((await control('clear', (await app.snapshot(id)).goal!)).status).toBe(200)
  finish(resumed, 'End this work.')
  await idle()
  await app.accept(id, 'after-clear', 'Continue with ordinary chat.')
  const cleared = await requestNumber(8)
  expect(system(cleared).slice(0, -1)).toEqual(system(resumed))
  expect(system(cleared).at(-1)?.content).toContain('goal is cleared')
  finish(cleared, 'Ordinary reply.')
  await idle()
}, 20_000)

it('removes unsafe goal assessment text from Flash requests and recovered compacted history when memory is disabled', async () => {
  const { start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  expect((await app.call('/api/settings/memory', { memoryEnabled: true }, 'PUT')).status).toBe(200)
  const id = await app.create(await app.pick())
  const idle = () => vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  const objective = 'Verify the workspace notes.'
  const privateReason = 'MEMORY-ONLY-REASON-X73'
  await app.accept(id, 'old-history', 'Older history. '.repeat(3500))
  finish(await requestNumber(1), 'Earlier reply.')
  await idle()
  await app.accept(id, 'goal', '/goal ' + objective)
  finish(await requestNumber(2), 'Initial evidence.')
  finish(await requestNumber(3), verdict('continue', privateReason))
  const continued = await requestNumber(4)
  expect(continued.body.messages.filter(message => message.role === 'system').at(-1)?.content).toMatch(new RegExp(`goalRound[\\s\\S]*${privateReason}`))
  const goal = (await app.snapshot(id)).goal!
  expect((await app.call(`/api/sessions/${id}/goal/control`, { action: 'pause', goalId: goal.id, expectedRevision: goal.revision })).status).toBe(200)
  finish(continued, 'Pause here.')
  await idle()
  expect((await app.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  await app.accept(id, 'plain', 'Continue the unrelated conversation.')
  const next = await requestNumber(5)
  expect(JSON.stringify(next.body.messages)).not.toContain(privateReason)
  finish(next, 'Safe public facts. '.repeat(4600))
  await idle()
  await app.accept(id, 'compact', '/compact')
  const summary = await requestNumber(6)
  expect(JSON.stringify(summary.body.messages)).not.toContain(privateReason)
  finish(summary, 'A memory-free summary.')
  await idle()
  expect((await app.snapshot(id)).compactions.at(-1)?.status).toBe('success')
  await app.accept(id, 'after-compact', 'Continue using the compacted history.')
  const after = await requestNumber(7)
  expect(JSON.stringify(after.body.messages)).toContain('A memory-free summary.')
  expect(JSON.stringify(after.body.messages)).not.toContain(privateReason)
  finish(after)
}, 20_000)

it('02–07/23/25 通过正式 HTTP 保存、重放和保护目标版本', async () => {
  const { start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'old', '已有聊天')
  finish(await requestNumber(1), '已有回答')
  await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  const accepted = await app.accept(id, 'A', '/goal 说明已有聊天')
  const a = await requestNumber(2)
  expect(userTexts(a)).toContain('已有聊天')
  expect(await app.accept(id, 'A', '/goal 说明已有聊天')).toEqual(accepted)
  const send = (text: string) => app.call('/api/messages', { ...deepseek, sessionId: id, clientMessageId: 'B', text })
  expect((await send('/goal 不应替换')).status).toBe(409)
  const control = (action: string, goal: { id: string; revision: number }) =>
    app.call(`/api/sessions/${id}/goal/control`, { action, goalId: goal.id, expectedRevision: goal.revision })
  const first = (await app.snapshot(id)).goal!
  expect((await control('pause', first)).status).toBe(200)
  finish(a)
  await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  const paused = (await app.snapshot(id)).goal!
  expect(paused).toMatchObject({ id: first.id, status: 'paused' })
  expect((await send('/goal resume')).status).toBe(409)
  expect((await control('clear', paused)).status).toBe(200)
  expect((await app.snapshot(id)).goal).toBeNull()
  await app.accept(id, 'B', '/goal 第二个目标')
  const b = await requestNumber(3)
  expect((await control('pause', first)).status).toBe(409)
  expect((await app.snapshot(id)).goal).toMatchObject({ objective: '第二个目标', status: 'active' })
  finish(b)
  finish(await requestNumber(4), verdict('done'))
  await vi.waitFor(async () => expect((await app.snapshot(id)).goal?.status).toBe('done'))
  await app.accept(id, 'C', '/goal 第三个目标')
  const c = await requestNumber(5)
  expect((await app.snapshot(id)).goal).toMatchObject({ objective: '第三个目标', status: 'active' })
  finish(c)
}, 20000)

it('16 待判定期间接受普通消息，用户消息先于目标续跑', async () => {
  const { start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'A', '/goal 整理项目说明')
  finish(await requestNumber(1), '已找到项目说明')
  const judging = await requestNumber(2)
  expect(judging.body.messages[0]?.content).toContain('GOAL_VERDICT')
  expect((await app.accept(id, 'B', '先核对 README 的运行方式')).kind).toBe('queued')
  finish(judging, verdict('continue', '下一步打开 README'))
  const next = await requestNumber(3)
  expect(userTexts(next).at(-1)).toBe('先核对 README 的运行方式')
  finish(next, '已核对运行方式')
  const afterUser = await requestNumber(4)
  expect(userTexts(afterUser).at(-1)).toContain('已核对运行方式')
  finish(afterUser, verdict('done'))
  await vi.waitFor(async () => expect((await app.snapshot(id)).goal).toMatchObject({ status: 'done', turnsUsed: 2 }))
}, 20000)

it('26/28/33 服务启动时接回待判定轮；待执行编号仅被领取一次', async () => {
  const { directory, provider, start, requestNumber } = await fixture()
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  const row = async (client: typeof app) => {
    const response = await client.request('/api/sessions')
    expect(response.status).toBe(200)
    return (await response.json() as { sessions: SessionSummary[] }).sessions.find(session => session.id === id)!
  }
  await app.accept(id, 'A', '/goal 整理项目说明')
  finish(await requestNumber(1), '已保存第一轮真实结果')
  await requestNumber(2)
  expect(await row(app)).toMatchObject({ activity: 'running' })
  expect((await row(app)).lastResult).toBeUndefined()
  expect(await stop(app.child, 'SIGKILL')).toEqual([null, 'SIGKILL'])

  const reopened = await start()
  const recoveredJudge = await requestNumber(3)
  expect(userTexts(recoveredJudge).at(-1)).toContain('已保存第一轮真实结果')
  expect((await reopened.snapshot(id)).goal).toMatchObject({ phase: 'judging', turnsUsed: 1 })
  expect((await row(reopened)).lastResult).toBeUndefined()
  expect(await stop(reopened.child, 'SIGKILL')).toEqual([null, 'SIGKILL'])

  const store = SessionStore.open(join(directory, 'sessions.sqlite'))
  const continuationId = 'same-persisted-goal-work'
  try {
    const state = store.loadSession(id)!
    expect(state.goalWork).toMatchObject({ kind: 'judge', sourceRunId: state.runs[0]!.id })
    expect(store.listSessions().find(session => session.id === id)?.lastResult).toBeUndefined()
    const { goalId, goalRevision, sourceRunId } = state.goalWork!
    store.save(id, { goalWork: { id: continuationId, kind: 'continue', goalId, goalRevision, sourceRunId } })
  } finally { store.close() }

  const recovered = await start()
  const work = await requestNumber(4)
  expect(userTexts(work).at(-1)).toContain('Continue the goal')
  const snapshots = await Promise.all([recovered.snapshot(id), recovered.snapshot(id)])
  for (const snapshot of snapshots) expect(snapshot.running).toMatchObject({ runId: continuationId })
  finish(work, '已整理并核对说明')
  const judging = await requestNumber(5)
  expect((await row(recovered)).lastResult).toMatchObject({ runId: snapshots[0]!.runs![0]!.id, status: 'completed' })
  expect((await row(recovered)).lastResult?.goalChecked).toBeUndefined()
  finish(judging, verdict('done'))
  await vi.waitFor(async () => {
    const snapshot = await recovered.snapshot(id)
    expect(snapshot.goal).toMatchObject({ status: 'done', turnsUsed: 2 })
    expect(snapshot.runs?.filter(run => run.id === continuationId)).toHaveLength(1)
    expect(await row(recovered)).toMatchObject({
      lastResult: { runId: continuationId, status: 'completed', finishedAt: expect.any(Number), goalChecked: true },
    })
    expect((await row(recovered)).activity).toBeUndefined()
  })
  expect(provider.exchanges).toHaveLength(5)
}, 20000)
