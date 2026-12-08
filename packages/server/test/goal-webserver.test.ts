import { join } from 'node:path'
import { SessionStore, type SessionSummary } from '@agent-learning/coding-agent'
import { expect, it, vi } from 'vitest'
import { deepseek, finish, fixture, stop, userTexts } from './collaboration-fixture.js'

const verdict = (decision: 'continue' | 'done', reason = '已核对本轮结果') =>
  JSON.stringify({ verdict: decision, reason, evidence: [] })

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
  expect(userTexts(work).at(-1)).toContain('Resume the goal')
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
