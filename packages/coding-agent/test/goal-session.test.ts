import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { AssistantMessage, ModelContext, ModelEventStream } from '@agent-learning/model'
import { Type } from 'typebox'
import { expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import type { GoalRecord } from '../src/goals.js'
import { SessionStore, SessionWriteError } from '../src/session-store.js'

const runTest = promisify(execFile)
const summary = { id: 'goal-session', workspaceId: 'work', name: '搜索', createdAt: new Date().toISOString() }
const input = (id: string, text: string) => ({ clientMessageId: id, modelId: 'deepseek-flash', text })
const objective = '修复搜索并通过工作区测试'
const first = input('a', '/goal ' + objective)
const second = input('b', '/goal 修复另一个搜索问题')
const answer = (text: string): AssistantMessage => ({
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
  content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now(),
})
const verdict = (decision: 'continue' | 'done' | 'blocked', reason: string, evidence: string[] = []) =>
  answer(JSON.stringify({ verdict: decision, reason, evidence }))
const tool = (name: string, id = name): AssistantMessage => ({
  ...answer(''), stopReason: 'toolUse', content: [{ type: 'toolCall', id, name, arguments: {} }],
})

async function fixture({ lateJudge = false, beforeResolveDirectory }: { lateJudge?: boolean; beforeResolveDirectory?(): void | Promise<void> } = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-goal-session-'))
  const source = join(cwd, 'search.txt')
  await writeFile(source, 'wrong')
  await writeFile(join(cwd, 'search.test.cjs'), [
    "const { test } = require('node:test')",
    "const assert = require('node:assert/strict')",
    "const { readFileSync } = require('node:fs')",
    "test('search returns the current query', () => assert.equal(readFileSync('search.txt', 'utf8'), 'ready'))",
  ].join('\n'))
  const path = join(cwd, 'sessions.sqlite')
  const store = SessionStore.open(path)
  store.save(summary.id, { summary })
  const requests: { context: ModelContext; reply(message: AssistantMessage): void; signal?: AbortSignal }[] = []
  const session = new AgentSession({
    resolveDirectory: async () => { await beforeResolveDirectory?.(); return cwd },
    skillHome: cwd, persistence: { store, summary: { ...summary } },
    tools: () => [
      { name: 'verify', description: 'Run the real project tests', parameters: Type.Object({}), async execute() {
        try {
          const result = await runTest(process.execPath, ['--test', 'search.test.cjs'], { cwd })
          return '退出码 0\n' + result.stdout
        } catch (error) {
          const failure = error as Error & { code: number; stdout: string }
          throw new Error(`退出码 ${failure.code}\n${failure.stdout}`)
        }
      } },
      { name: 'read', description: 'Read search data', parameters: Type.Object({}), execute: () => readFile(source, 'utf8') },
      { name: 'repair', description: 'Repair search data', parameters: Type.Object({}), async execute() {
        await writeFile(source, 'ready')
        return '已修复搜索'
      } },
      { name: 'access', description: 'Check deployment access', parameters: Type.Object({}), async execute() {
        throw new Error('缺少部署访问权限')
      } },
    ],
    stream: (_model, context, options): ModelEventStream => {
      const signal = options?.signal
      const result = new Promise<AssistantMessage>(resolve => {
        const abort = () => reply({ ...answer('已中止'), stopReason: 'aborted' })
        const reply = (message: AssistantMessage) => { signal?.removeEventListener('abort', abort); resolve(message) }
        requests.push({ context, reply, signal })
        if (lateJudge && context.systemPrompt?.includes('GOAL_VERDICT')) return
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
      return {
        result: () => result,
        async *[Symbol.asyncIterator]() {
          const message = await result
          if (message.stopReason === 'aborted' || message.stopReason === 'error') yield { type: 'error', reason: message.stopReason, error: message }
          else yield { type: 'done', reason: message.stopReason === 'toolUse' ? 'toolUse' : 'stop', message }
        },
      }
    },
  })
  const history = () => store.loadSession(summary.id)!
  const get = async (index: number, judge = false) => {
    await vi.waitFor(() => expect(requests.length).toBeGreaterThan(index))
    expect(Boolean(requests[index].context.systemPrompt?.includes('GOAL_VERDICT'))).toBe(judge)
    return requests[index]
  }
  let closing: Promise<void> | undefined
  const stop = () => closing ??= (async () => {
    const done = session.close()
    for (const request of requests) request.reply(answer('结束测试'))
    try { await done }
    finally { store.close() }
  })()
  return {
    session, store, history, requests, source, get,
    reply: async (index: number, message: AssistantMessage) => (await get(index)).reply(message),
    reload: async () => {
      await stop()
      const reopened = SessionStore.open(path)
      try { return reopened.loadSession(summary.id)! }
      finally { reopened.close() }
    },
    close: async () => {
      try { await stop() }
      finally { await rm(cwd, { recursive: true, force: true }) }
    },
  }
}

function control(session: AgentSession, goal: GoalRecord, action: 'pause' | 'resume' | 'clear') {
  return session.controlGoal({ action, goalId: goal.id, expectedRevision: goal.revision })
}

it('02/03/05 creates a goal in the existing conversation and replays the same receipt during work', async () => {
  const f = await fixture()
  try {
    await f.session.submit(input('history', '已有消息描述搜索问题'))
    await f.reply(0, answer('原对话回复'))
    await vi.waitFor(() => expect(f.history().runs[0].status).toBe('completed'))
    const accepted = await f.session.submit(first)
    const original = f.history().goal!
    expect(await f.session.submit(first)).toEqual(accepted)
    await expect(f.session.submit(second)).rejects.toMatchObject({ code: 'busy' })
    const request = await f.get(1)
    expect(JSON.stringify(request.context.messages)).toContain('已有消息描述搜索问题')
    expect(JSON.stringify(request.context.messages) + request.context.systemPrompt).toContain(objective)
    expect(f.history().goal).toEqual(original)
    expect(f.history().runs).toMatchObject([{ sessionId: summary.id }, { sessionId: summary.id, goal: { id: original.id } }])
    expect(f.requests).toHaveLength(2)
  } finally { await f.close() }
})

it('04/20/25 keeps paused goals unchanged when creation is retried or regular chat continues', async () => {
  const f = await fixture()
  try {
    await f.session.submit(first)
    const working = await f.get(0)
    const original = f.history().goal!
    control(f.session, original, 'pause')
    working.reply(answer('原工作轮可以结束'))
    await vi.waitFor(() => expect(f.history().runs[0].status).toBe('completed'))
    for (const message of [second, input('resume', '/goal resume')]) {
      await expect(f.session.submit(message)).rejects.toMatchObject({ code: 'busy' })
    }
    await f.session.submit(input('regular', '解释刚才的测试结果'))
    await f.reply(1, answer('这是普通回复'))
    await vi.waitFor(() => expect(f.history().runs[1].status).toBe('completed'))
    expect(f.history().goal).toMatchObject({ id: original.id, status: 'paused', turnsUsed: 0 })
    expect(f.history().goalWork).toBeUndefined()
    expect(f.requests).toHaveLength(2)
  } finally { await f.close() }
})

it('08/09/06 uses the latest real test output through repair and retains the completed goal after replacement', async () => {
  const f = await fixture()
  const controller = new AbortController()
  try {
    await f.session.submit(first)
    await f.reply(0, tool('verify', 'verify-failed'))
    await f.reply(1, answer('阶段总结错误地声称测试通过。'))
    const firstJudge = await f.get(2, true)
    const failed = f.history().messages.find(entry => entry.message.role === 'toolResult')!
    expect(failed.message).toMatchObject({ isError: true, content: [expect.objectContaining({ text: expect.stringContaining('退出码 1') })] })
    expect(JSON.stringify(firstJudge.context.messages)).toContain('退出码 1')
    const updates = f.session.subscribe(controller.signal)
    await updates.next()
    firstJudge.reply(verdict('continue', '实际测试未通过，需要修复。', [failed.id]))
    const firstCheck = { outcome: 'continue', reason: '实际测试未通过，需要修复。', evidence: [failed.id] }
    expect((await updates.next()).value).toMatchObject({
      type: 'update', update: {
        change: { type: 'goal' },
        run: { id: f.history().runs[0].id, status: 'completed', goalCheck: firstCheck },
      },
    })
    const auto = await f.get(3)
    expect(JSON.stringify(auto.context.messages)).toContain('实际测试未通过，需要修复。')
    auto.reply(tool('repair'))
    await f.reply(4, tool('verify', 'verify-passed'))
    await f.reply(5, answer('修复完成，已复跑测试。'))
    const lastJudge = await f.get(6, true)
    const passed = f.history().messages.findLast(entry => entry.message.role === 'toolResult')!
    expect(passed.message).toMatchObject({ isError: false, content: [expect.objectContaining({ text: expect.stringContaining('退出码 0') })] })
    expect(JSON.stringify(lastJudge.context.messages)).toContain('退出码 0')
    expect(JSON.stringify(lastJudge.context.messages)).not.toContain(failed.id)
    lastJudge.reply(verdict('done', '修复并通过测试', [passed.id]))
    await vi.waitFor(() => expect(f.history().goal?.status).toBe('done'))
    const original = f.history().goal!
    expect(original).toMatchObject({ evidence: [passed.id], turnsUsed: 2 })
    expect(await readFile(f.source, 'utf8')).toBe('ready')
    expect(JSON.stringify(f.history().messages)).toContain('Goal complete.')
    expect(f.history().goalWork).toBeUndefined()
    expect(f.requests).toHaveLength(7)

    await f.session.submit(second)
    await f.get(7)
    expect(f.history().goal).toMatchObject({ status: 'active', objective: '修复另一个搜索问题' })
    expect(f.history().goal?.id).not.toBe(original.id)
    expect(f.history().runs[0].goal?.id).toBe(original.id)
    expect(JSON.stringify(f.history().messages)).toContain(passed.id)
    const restored = await f.reload()
    expect(restored.runs.slice(0, 2).map(run => run.goalCheck)).toEqual([
      firstCheck, { outcome: 'done', reason: '修复并通过测试', evidence: [passed.id] },
    ])
    expect(restored.messages).toEqual(expect.arrayContaining([failed, passed]))
  } finally { controller.abort(); await f.close() }
})

it('07/23 admits another goal after clearing and rejects controls from the older goal', async () => {
  const f = await fixture()
  try {
    await f.session.submit(first)
    const working = await f.get(0)
    const original = f.history().goal!
    control(f.session, original, 'clear')
    working.reply(answer('清除后原轮可以结束'))
    await vi.waitFor(() => expect(f.history().runs[0].status).toBe('completed'))
    expect(f.history().goal).toMatchObject({ id: original.id, status: 'cleared' })
    await f.session.submit(second)
    await f.get(1)
    const replacement = f.history().goal!
    expect(() => control(f.session, original, 'pause')).toThrow()
    expect(f.history().goal).toEqual(replacement)
    expect(f.history().runs[0].goal?.id).toBe(original.id)
  } finally { await f.close() }
})

it('10 publishes a paused goal and preserves the tool evidence when user intervention is required', async () => {
  const f = await fixture()
  try {
    await f.session.submit(first)
    await f.reply(0, tool('access'))
    await f.reply(1, answer('当前无法部署'))
    const judgment = await f.get(2, true)
    const evidence = f.history().messages.find(entry => entry.message.role === 'toolResult')!
    expect(JSON.stringify(judgment.context.messages)).toContain('缺少部署访问权限')
    judgment.reply(verdict('blocked', '请提供部署访问权限', [evidence.id]))
    await vi.waitFor(() => expect(f.history().goal).toMatchObject({
      status: 'paused', reason: '请提供部署访问权限', evidence: [evidence.id],
    }))
    const subscriber = new AbortController()
    try {
      expect((await f.session.subscribe(subscriber.signal).next()).value).toMatchObject({
        type: 'snapshot', snapshot: { goal: { status: 'paused', reason: '请提供部署访问权限' } },
      })
    } finally { subscriber.abort() }
    expect(f.history().messages).toContainEqual(evidence)
    expect(f.requests).toHaveLength(3)
  } finally { await f.close() }
})

it('16 runs a user message queued during judgement before any automatic work', async () => {
  const f = await fixture()
  try {
    await f.session.submit(first)
    await f.reply(0, answer('首轮完成'))
    const judging = await f.get(1, true)
    expect(await f.session.submit(input('queued', '先核对 README 的运行方式'))).toMatchObject({ kind: 'queued' })
    judging.reply(verdict('continue', '继续核对'))
    const queued = await f.get(2)
    expect(queued.context.messages.at(-1)?.content).toBe('先核对 README 的运行方式')
    queued.reply(answer('README 已经核对'))
    const nextJudge = await f.get(3, true)
    expect(JSON.stringify(nextJudge.context.messages)).toContain('README 已经核对')
    nextJudge.reply(verdict('done', '目标已核对'))
    await vi.waitFor(() => expect(f.history().goal?.status).toBe('done'))
    expect(f.history().runs.map(run => run.clientMessageId)).toEqual(['a', 'queued'])
  } finally { await f.close() }
})

it.each(['failed', 'aborted'] as const)('17/18 preserves tools and waits after a work round is %s', async status => {
  const f = await fixture()
  try {
    const received = await f.session.submit(first)
    if (received.kind !== 'message') throw new Error('目标首轮未接收')
    await f.reply(0, tool('read'))
    const working = await f.get(1)
    if (status === 'aborted') expect(await f.session.abort(received.userMessageId)).toBe(true)
    else working.reply({ ...answer('失败'), stopReason: 'error' })
    await vi.waitFor(() => expect(f.history().runs[0].status).toBe(status))
    expect(f.history().goal).toMatchObject({ status: 'active', turnsUsed: 0 })
    expect(f.history().goalWork).toBeUndefined()
    expect(f.history().messages.find(entry => entry.message.role === 'toolResult')?.message).toMatchObject({
      isError: false, content: [expect.objectContaining({ text: 'wrong' })],
    })
    expect(f.requests).toHaveLength(2)
  } finally { await f.close() }
})

it.each([['pause', 'paused'], ['clear', 'cleared']] as const)('24 discards a late decision from an uncooperative model after %s', async (action, status) => {
  const f = await fixture({ lateJudge: true })
  try {
    await f.session.submit(first)
    await f.reply(0, answer('首轮完成'))
    const judging = await f.get(1, true)
    const current = f.history().goal!
    control(f.session, current, action)
    expect(judging.signal?.aborted).toBe(true)
    await f.session.submit(input('regular', '仍然可以聊天'))
    const regular = await f.get(2)
    expect(regular.context.messages.filter(message => message.role === 'user').at(-1)?.content).toBe('仍然可以聊天')
    judging.reply(verdict('done', '这条完成结论不得发布'))
    regular.reply(answer('普通回复'))
    await vi.waitFor(() => expect(f.history().runs[1].status).toBe('completed'))
    expect(f.history().goal).toMatchObject({ id: current.id, status, turnsUsed: 1 })
    expect(f.history().runs[0].goalCheck).toBeUndefined()
    expect(JSON.stringify(f.history().messages)).not.toContain('这条完成结论不得发布')
    expect(f.requests).toHaveLength(3)
  } finally { await f.close() }
})

it('starts the new Run work after an earlier automatic admission becomes stale', async () => {
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const beforeResolveDirectory = vi.fn().mockImplementationOnce(() => undefined).mockImplementationOnce(() => gate)
  const f = await fixture({ beforeResolveDirectory })
  try {
    await f.session.submit(first)
    await f.reply(0, answer('首轮完成'))
    const judging = await f.get(1, true)
    judging.reply(verdict('continue', '继续核对'))
    await vi.waitFor(() => expect(beforeResolveDirectory).toHaveBeenCalledTimes(2))
    const previous = f.history().goalWork!
    expect(previous.kind).toBe('continue')

    control(f.session, f.history().goal!, 'pause')
    control(f.session, f.history().goal!, 'resume')
    const resumed = f.history().goalWork!
    expect(resumed.kind).toBe('resume')
    expect(resumed.id).not.toBe(previous.id)
    expect(f.requests).toHaveLength(2)
    release()

    await f.get(2)
    expect(f.history().runs).toMatchObject([
      { goal: { source: 'create' } }, { id: resumed.id, goal: { source: 'resume', revision: resumed.goalRevision } },
    ])
  } finally { release(); await f.close() }
})

it('records a failed goal run and waits when saving its terminal answer is rejected', async () => {
  const f = await fixture()
  const controller = new AbortController()
  try {
    await f.session.submit(first)
    const working = await f.get(0)
    const save = f.store.save.bind(f.store)
    vi.spyOn(f.store, 'save').mockImplementation((id, change) => {
      if (change.run?.status === 'completed' && change.messages?.some(entry => entry.message.role === 'assistant')) {
        throw new SessionWriteError('write-failed')
      }
      return save(id, change)
    })
    working.reply(answer('应被拒绝的最终答复'))
    await vi.waitFor(() => expect(f.session.activeRunId).toBeUndefined())
    const { value } = await f.session.subscribe(controller.signal).next()
    expect(f.history().runs[0].status).toBe('failed')
    expect(f.history().goalWork).toBeUndefined()
    expect(f.store.listGoalRecoverySessions()).toEqual([])
    expect(value).toMatchObject({ type: 'snapshot', snapshot: { goal: { status: 'active', phase: 'waiting', turnsUsed: 0 } } })
    expect(f.requests).toHaveLength(1)
  } finally { controller.abort(); await f.close() }
})
