import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, ModelContext, ModelEventStream } from '@agent-learning/model'
import { expect, it, vi } from 'vitest'
import { Type } from 'typebox'
import { AgentSession } from '../src/agent-session.js'
import type { PendingSubmission } from '../src/collaboration.js'
import type { GoalRecord, GoalWork } from '../src/goals.js'
import { MemoryStore } from '../src/memory-store.js'
import { SessionStore, SessionWriteError, type StoredRun } from '../src/session-store.js'
import type { ConversationMessage } from '../src/types.js'

const summary = { id: 'goal-chat', workspaceId: 'work', name: '修复搜索', createdAt: new Date().toISOString() }
const initialGoal: GoalRecord = {
  id: 'goal', sessionId: summary.id, revision: 1, objective: '修复搜索并通过测试',
  status: 'active', turnsUsed: 0, parseFailures: 0, requestFailures: 0,
}
const firstRun: StoredRun = {
  id: 'first-run', sessionId: summary.id, clientMessageId: 'first-input', text: `/goal ${initialGoal.objective}`,
  modelId: 'deepseek-flash', kind: 'task', status: 'running', startedAt: 1, acceptedSeq: 1,
  goal: { id: initialGoal.id, revision: initialGoal.revision, source: 'create' },
}
const ended: StoredRun = { ...firstRun, status: 'completed', finishedAt: 3 }
const firstUser: ConversationMessage = { id: firstRun.id, clientMessageId: firstRun.clientMessageId,
  message: { role: 'user', content: firstRun.text, timestamp: 1 } }
const writeCall: ConversationMessage = { id: 'write-call', message: {
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 2, stopReason: 'toolUse',
  content: [{ type: 'toolCall', id: 'write-once', name: 'write', arguments: { path: 'written.txt' } }],
} }
const verificationCall: ConversationMessage = { id: 'verification-call', message: {
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 2, stopReason: 'toolUse',
  content: [{ type: 'toolCall', id: 'test-call', name: 'bash', arguments: { command: 'npm test' } }],
} }
const verificationResult: ConversationMessage = { id: 'verification-result',
  toolCall: { assistantMessageId: verificationCall.id, contentIndex: 0 }, message: {
    role: 'toolResult', toolCallId: 'test-call', toolName: 'bash', timestamp: 3, isError: false,
    content: [{ type: 'text', text: '退出码 0：所有搜索测试通过' }],
  } }

const input = (id: string) => ({ clientMessageId: id, modelId: 'deepseek-flash', text: id })
const work = (kind: GoalWork['kind']): GoalWork => ({
  id: 'pending-work', goalId: initialGoal.id, goalRevision: initialGoal.revision, kind, sourceRunId: firstRun.id,
})
const text = (value: string): AssistantMessage => ({ role: 'assistant', api: 'openai-completions', provider: 'deepseek',
  model: 'deepseek-flash', content: [{ type: 'text', text: value }], stopReason: 'stop', timestamp: Date.now() })
const verdict = (decision: 'done' | 'continue', evidence: string[] = []) =>
  text(JSON.stringify({ verdict: decision, reason: '已核对搜索测试', evidence }))

async function fixture({ goal = initialGoal, run = ended, goalWork, extra = [], pending, following, autoJudge, memoryEnabled, memorySettings }: {
  goal?: GoalRecord; run?: StoredRun; goalWork?: GoalWork; extra?: ConversationMessage[]; pending?: PendingSubmission[]
  following?: { run: StoredRun; messages: ConversationMessage[] }
  autoJudge?: 'continue' | 'done'; memoryEnabled?: boolean
  memorySettings?: () => Promise<{ enabled: boolean; generation: number }>
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-goal-recovery-'))
  const path = join(cwd, 'sessions.sqlite')
  const touchedFile = join(cwd, 'written.txt')
  const firstStore = SessionStore.open(path)
  try {
    firstStore.save(summary.id, { summary, goal: goal.status === 'active' ? goal : initialGoal,
      run, goalWork, pending, messages: [firstUser, ...extra] })
    if (following) firstStore.save(summary.id, following)
    if (goal.status !== 'active') firstStore.save(summary.id, { goal, goalWork: null })
  } finally { firstStore.close() }
  const store = SessionStore.open(path)
  const requests: { context: ModelContext; reply(message: AssistantMessage): void }[] = []
  const write = vi.fn(async () => {
    await appendFile(touchedFile, '已写入\n')
    return { content: [{ type: 'text' as const, text: '已写入' }] }
  })
  const session = new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd,
    ...((memorySettings || memoryEnabled !== undefined) && { memory: {
      store: new MemoryStore(join(cwd, 'memory')),
      settings: memorySettings ?? (async () => ({ enabled: memoryEnabled!, generation: 1 })),
    } }),
    persistence: { summary, store, history: store.loadSession(summary.id) },
    tools: () => [{ name: 'write', description: '记录写入', parameters: Type.Object({ path: Type.String() }), execute: write }],
    stream: (_model, context, options): ModelEventStream => {
      const signal = options?.signal
      const result = new Promise<AssistantMessage>(resolve => {
        const abort = () => resolve({ ...text('已停止'), stopReason: 'aborted' })
        signal?.addEventListener('abort', abort, { once: true })
        const reply = (message: AssistantMessage) => { signal?.removeEventListener('abort', abort); resolve(message) }
        requests.push({ context, reply })
        if (autoJudge && context.systemPrompt?.includes('GOAL_VERDICT')) reply(verdict(autoJudge))
        if (signal?.aborted) abort()
      })
      return {
        result: () => result,
        async *[Symbol.asyncIterator]() {
          const message = await result
          if (message.stopReason === 'aborted') yield { type: 'error', reason: 'aborted', error: message }
          else yield { type: 'done', reason: 'stop', message }
        },
      }
    },
  })
  return { touchedFile, session, store, write, requests,
    working: () => requests.filter(({ context }) => !context.systemPrompt?.includes('GOAL_VERDICT')),
    close: async () => {
      await session.close()
      store.close()
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

async function snapshot(session: AgentSession) {
  const controller = new AbortController()
  try {
    const { value } = await session.subscribe(controller.signal).next()
    if (value?.type !== 'snapshot') throw new Error('缺少会话快照')
    return value.snapshot
  } finally { controller.abort() }
}

it('26/33 claims one persisted continuation without a subscriber and gives both subscribers the same running ID', async () => {
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('continue'), autoJudge: 'done' })
  try {
    expect(f.store.listGoalRecoverySessions()).toEqual([summary.id])
    const firstScan = f.session.recoverGoalWork()
    const secondScan = f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    const views = await Promise.all([snapshot(f.session), snapshot(f.session)])
    for (const view of views) expect(view.running?.runId).toBe(work('continue').id)
    expect(f.store.loadSession(summary.id)?.runs.slice(1)).toMatchObject([
      { id: work('continue').id, goal: { id: initialGoal.id, source: 'continue', sourceRunId: firstRun.id } },
    ])
    f.working()[0].reply(text('继续轮结束'))
    await Promise.all([firstScan, secondScan])
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
    expect(f.working()).toHaveLength(1)
    expect(f.store.listGoalRecoverySessions()).toEqual([])
  } finally { await f.close() }
})

it('27 resumes an interrupted write with the original call and unknown result, without replaying the side effect', async () => {
  const f = await fixture({ run: firstRun, goalWork: work('running'), extra: [writeCall], autoJudge: 'done' })
  try {
    await appendFile(f.touchedFile, '已写入\n')
    const recovery = f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    const saved = f.store.loadSession(summary.id)!
    expect(saved.runs).toMatchObject([
      { id: firstRun.id, status: 'interrupted' },
      { status: 'running', goal: { id: initialGoal.id, source: 'recover', sourceRunId: firstRun.id } },
    ])
    expect(saved.messages).toContainEqual(writeCall)
    const context = f.working()[0].context
    expect(context.messages.filter(message => message.role === 'system').at(-1)).toMatchObject({ sections: {
      goalRound: expect.stringContaining(JSON.stringify(initialGoal.objective) + '.\nThe service was interrupted.'),
    } })
    expect(context.messages).toContainEqual(expect.objectContaining({ role: 'assistant',
      content: expect.arrayContaining([expect.objectContaining({ id: 'write-once', name: 'write' })]) }))
    expect(context.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'write-once',
      content: [expect.objectContaining({ text: expect.stringContaining('outcome is unknown') })] }))
    expect(f.write).not.toHaveBeenCalled()
    expect(await readFile(f.touchedFile, 'utf8')).toBe('已写入\n')
    f.working()[0].reply(text('已经核对工作区'))
    await recovery
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
  } finally { await f.close() }
})

it('records an interrupted goal before waiting for an unrelated scheduled round in the same session', async () => {
  const f = await fixture({ run: firstRun, goalWork: work('running'), autoJudge: 'done' })
  try {
    const plan = f.store.schedules.create({ id: 'scheduled-check', sessionId: summary.id, workspaceId: summary.workspaceId,
      creationRunId: firstRun.id, prompt: '定时检查', schedule: { kind: 'daily', time: '09:00' }, timezone: 'Asia/Shanghai',
      sessionMode: 'reuse', status: 'enabled', nextRunAt: 100 })
    const scheduled = f.store.schedules.claim(plan, 200, 100)!
    const selection = { modelId: 'deepseek-flash', provider: 'deepseek', reasoningEffort: 'high' } as const
    expect(f.store.schedules.prepare(scheduled.id, { ...scheduled.submission!, modelSelection: selection, permissionMode: 'normal' })).toBe(true)
    await f.session.submitScheduled({ ...selection, ...input(scheduled.id), text: plan.prompt })
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))

    f.session.recoverGoalWork()
    expect(f.store.loadSession(summary.id)).toMatchObject({
      runs: [{ id: firstRun.id, status: 'interrupted' }, { scheduledRunId: scheduled.id, status: 'running' }],
      goalWork: { kind: 'recover', sourceRunId: firstRun.id },
    })
    expect(f.working()).toHaveLength(1)
    f.working()[0].reply(text('定时检查完成'))
    await vi.waitFor(() => expect(f.working()).toHaveLength(2))
    expect(f.store.loadSession(summary.id)?.runs[2].goal).toMatchObject({ source: 'recover', sourceRunId: firstRun.id })
    f.working()[1].reply(text('接续工作完成'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
  } finally { await f.close() }
})

it('28 continues the interrupted judgement with the saved evidence and leaves the count unchanged', async () => {
  const goal = { ...initialGoal, turnsUsed: 6 }
  const f = await fixture({ goal, goalWork: work('judge'), extra: [verificationCall, verificationResult] })
  try {
    const recovery = f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0].context.systemPrompt).toContain('GOAL_VERDICT')
    expect(JSON.stringify(f.requests[0].context.messages)).toContain('所有搜索测试通过')
    expect(f.store.loadSession(summary.id)?.goal?.turnsUsed).toBe(6)
    f.requests[0].reply(verdict('done', [verificationResult.id]))
    await recovery
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal).toMatchObject({
      status: 'done', turnsUsed: 6, evidence: [verificationResult.id],
    }))
    expect(f.working()).toHaveLength(0)
    expect(f.store.loadSession(summary.id)?.runs).toEqual([{
      ...ended, goalCheck: { outcome: 'done', reason: '已核对搜索测试', evidence: [verificationResult.id] },
    }])
  } finally { await f.close() }
})

it.each([false, true])('uses the current memory setting (%s) when replaying saved edit evidence for goal judgment', async enabled => {
  const marker = 'previous-private-edit-preview'
  const oldAnswer: ConversationMessage = { id: 'old-assistant-summary', message: text('legacy-paraphrase-for-goal-judge') }
  const editCall: ConversationMessage = { ...verificationCall, message: {
    ...verificationCall.message as AssistantMessage,
    content: [{ type: 'toolCall', id: 'old-edit', name: 'edit', arguments: { path: 'old-alias.md' } }],
  } }
  const editResult: ConversationMessage = { ...verificationResult,
    toolCall: { assistantMessageId: editCall.id, contentIndex: 0, actualArguments: {
      path: 'old-alias.md', edits: [{ oldText: 'legacy-normalized-argument', newText: 'replacement' }],
    } }, message: {
      role: 'toolResult', toolName: 'edit', toolCallId: 'old-edit', isError: true, timestamp: 3,
      content: [{ type: 'text', text: `第 1 项未找到 oldText。候选行号：2。
原文片段（→ 表示 Tab，· 表示空格）
2: ${marker}` }],
    } }
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge'),
    extra: [editCall, editResult, oldAnswer], memoryEnabled: enabled })
  try {
    const recovery = f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0].context.systemPrompt).toContain('GOAL_VERDICT')
    const payload = JSON.stringify(f.requests[0].context.messages)
    expect(payload).toContain(editResult.id)
    expect(payload.includes(marker)).toBe(enabled)
    expect(payload.includes('legacy-paraphrase-for-goal-judge')).toBe(enabled)
    expect(payload.includes('legacy-normalized-argument')).toBe(enabled)
    f.requests[0].reply(verdict('done', [editResult.id]))
    await recovery
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
    const messages = f.store.loadSession(summary.id)!.messages
    expect(messages.find(entry => entry.id === editResult.id)?.message).toEqual(editResult.message)
    expect(messages.find(entry => entry.id === oldAnswer.id)?.message).toEqual(oldAnswer.message)
    expect(JSON.stringify(messages.at(-1)?.message.content).includes(marker)).toBe(enabled)
    expect(messages.at(-1)?.memoryExcluded).toBe(enabled ? undefined : true)
  } finally { await f.close() }
})

it.each([
  { enabled: false, marked: false, forwarded: false },
  { enabled: false, marked: true, forwarded: true },
  { enabled: true, marked: false, forwarded: true },
])('respects saved goal reason provenance on continuation ($enabled, $marked)', async ({ enabled, marked, forwarded }) => {
  const reason = 'old-judgment-or-verified-safe-reason'
  const goalWork = { ...work('continue'), reason, ...(marked && { memoryExcluded: true as const }) }
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork,
    memoryEnabled: enabled, autoJudge: 'done' })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.runs).toHaveLength(2))
    expect(f.store.loadSession(summary.id)?.runs[1]?.text.includes(reason)).toBe(forwarded)
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    expect(JSON.stringify(f.working()[0].context.messages).includes(reason)).toBe(forwarded)
    f.working()[0].reply(text('继续轮结束'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
  } finally { await f.close() }
})

it('keeps legacy evidence with unknown arguments distinct and still deduplicates known empty arguments', async () => {
  const calls = [{ id: 'read-a', name: 'read', arguments: { path: 'first-legacy-path' } },
    { id: 'read-b', name: 'read', arguments: { path: 'second-legacy-path' } },
    { id: 'ls-a', name: 'ls', arguments: {} }, { id: 'ls-b', name: 'ls', arguments: {} }] as const
  const extra = calls.flatMap((tool, index): ConversationMessage[] => {
    const assistantId = `${tool.id}-assistant`
    return [{ id: assistantId, ...(index >= 2 && { memoryExcluded: true }), message: {
      ...text(''), stopReason: 'toolUse', content: [{ type: 'toolCall', ...tool }],
    } }, { id: tool.id, toolCall: { assistantMessageId: assistantId, contentIndex: 0 },
      message: { role: 'toolResult', toolCallId: tool.id, toolName: tool.name, isError: false, timestamp: 3,
        content: [{ type: 'text', text: `evidence ${tool.id}` }] },
    }]
  })
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge'), extra, memoryEnabled: false })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    const [message] = f.requests[0].context.messages
    if (message.role !== 'user' || typeof message.content !== 'string') throw new Error('Expected a goal judge request')
    const { results } = JSON.parse(message.content)
    expect(results.map(({ id }: { id: string }) => id)).toEqual(['read-a', 'read-b', 'ls-b'])
    expect(results[0]).not.toHaveProperty('arguments')
    expect(results[1]).not.toHaveProperty('arguments')
    expect(results[2].arguments).toEqual({})
    expect(message.content).not.toMatch(/first-legacy-path|second-legacy-path/)
    f.requests[0].reply(verdict('done', ['read-a', 'read-b', 'ls-b']))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.evidence).toEqual(['read-a', 'read-b', 'ls-b']))
    expect(f.store.loadSession(summary.id)?.messages.find(entry => entry.id === extra[0].id)?.message).toEqual(extra[0].message)
  } finally { await f.close() }
})

it.each([true, false])('continues pending goal work when concurrent compaction is still active=%s', async compactionActive => {
  const enteredContinuation = Promise.withResolvers<void>()
  const enteredCompaction = Promise.withResolvers<void>()
  const settings = { enabled: false, generation: 1 }
  const continuationSettings = Promise.withResolvers<typeof settings>()
  const compactionSettings = Promise.withResolvers<typeof settings>()
  const memorySettings = vi.fn<() => Promise<typeof settings>>()
    .mockImplementationOnce(() => { enteredContinuation.resolve(); return continuationSettings.promise })
    .mockImplementationOnce(() => { enteredCompaction.resolve(); return compactionSettings.promise })
    .mockResolvedValue(settings)
  const goalWork = { ...work('continue'), reason: '旧续做理由' }
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork, memorySettings, autoJudge: 'done' })
  try {
    f.session.recoverGoalWork()
    await enteredContinuation.promise
    expect(await f.session.submit({ ...input('compact'), text: '/compact' })).toMatchObject({ kind: 'compaction' })
    await enteredCompaction.promise
    if (!compactionActive) {
      compactionSettings.resolve(settings)
      await vi.waitFor(() => expect(f.session.activeRunId).toBeUndefined())
    }
    continuationSettings.resolve(settings)
    if (compactionActive) {
      await new Promise<void>(done => setImmediate(done))
      expect(f.store.loadSession(summary.id)?.goalWork).toEqual(goalWork)
      expect(f.working()).toHaveLength(0)
      compactionSettings.resolve(settings)
    }
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    expect(f.store.loadSession(summary.id)?.runs.map(run => run.kind)).toEqual(['task', 'compaction', 'task'])
    f.working()[0].reply(text('目标已续做'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
    expect(f.working()).toHaveLength(1)
  } finally {
    continuationSettings.resolve(settings)
    compactionSettings.resolve(settings)
    await f.close()
  }
})

it('marks a new goal judgment reason after judging the memory-disabled view', async () => {
  const pending: PendingSubmission[] = [{ input: input('C'), text: 'C', status: 'queued', acceptedSeq: 2 }]
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge'), pending, memoryEnabled: false })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('continue'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goalWork)
      .toMatchObject({ kind: 'continue', reason: '已核对搜索测试', memoryExcluded: true }))
  } finally { await f.close() }
})

it('recovers a saved judgement without waiting for a paused queue or replaying tools', async () => {
  const pending: PendingSubmission[] = [{ input: input('C'), text: 'C', status: 'queued', acceptedSeq: 2 }]
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge'),
    extra: [verificationCall, verificationResult], pending })
  try {
    const before = (await snapshot(f.session)).interaction?.queue
    expect(before).toMatchObject({ paused: expect.any(String), items: [{ text: 'C' }] })
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0].context.systemPrompt).toContain('GOAL_VERDICT')
    f.requests[0].reply(verdict('continue', [verificationResult.id]))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goalWork?.kind).toBe('continue'))
    expect((await snapshot(f.session)).interaction?.queue).toEqual(before)
    expect(f.working()).toHaveLength(0)
    expect(f.write).not.toHaveBeenCalled()
    await f.session.submit(input('D'))
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    expect(f.store.loadSession(summary.id)?.runs[1].clientMessageId).toBe('C')
  } finally { await f.close() }
})

it('queues a new user message before recovery has started when a judgement is already saved', async () => {
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge') })
  try {
    await expect(f.session.submitScheduled(input('schedule'))).rejects.toMatchObject({ code: 'busy' })
    expect(await f.session.submit(input('C'))).toMatchObject({ kind: 'queued' })
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    expect(f.requests[0].context.systemPrompt).toContain('GOAL_VERDICT')
    f.requests[0].reply(verdict('done'))
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    const history = f.store.loadSession(summary.id)!
    expect(history.goal?.status).toBe('done')
    expect(history.runs[1].clientMessageId).toBe('C')
  } finally { await f.close() }
})

it('finishes the saved judgement once an ongoing session stop releases its hold', async () => {
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge') })
  try {
    await f.session.stopSessionWork()
    f.session.recoverGoalWork()
    expect(f.requests).toHaveLength(0)
    f.session.finishSessionStop()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('done'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal?.status).toBe('done'))
  } finally { await f.close() }
})

it('restores the conclusion before a later scheduled run that was already saved before the upgrade', async () => {
  const scheduled: StoredRun = { ...ended, id: 'later-run', clientMessageId: 'schedule', scheduledRunId: 'schedule',
    goal: undefined, text: '定时检查', acceptedSeq: 2 }
  const scheduledUser: ConversationMessage = { id: scheduled.id, clientMessageId: scheduled.clientMessageId,
    message: { role: 'user', content: scheduled.text, timestamp: 4 } }
  const scheduledReply: ConversationMessage = { id: 'schedule-reply', message: text('定时检查完成') }
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 1 }, goalWork: work('judge'),
    extra: [verificationCall, verificationResult], following: { run: scheduled, messages: [scheduledUser, scheduledReply] } })
  const controller = new AbortController()
  try {
    const events = f.session.subscribe(controller.signal)
    await events.next()
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('done', [verificationResult.id]))
    await vi.waitFor(async () => expect((await snapshot(f.session)).goal?.status).toBe('done'))
    const messages = (await snapshot(f.session)).messages
    expect(messages).toEqual([firstUser, verificationCall, verificationResult,
      expect.objectContaining({ runId: firstRun.id }), scheduledUser, scheduledReply])
    expect(f.store.loadSession(summary.id)?.messages).toEqual(messages)
    await events.next()
    expect((await events.next()).value).toMatchObject({ type: 'update', update: { change: {
      type: 'goal', goal: { status: 'done' }, conclusionBeforeId: scheduledUser.id,
    } } })
  } finally { controller.abort(); await f.close() }
})

it('keeps a failed judgement pending, shows it upon reconnection and saves a single conclusion on retry', async () => {
  const goal = { ...initialGoal, turnsUsed: 1 }
  const f = await fixture({ goal, goalWork: work('judge'), extra: [verificationCall, verificationResult] })
  const save = f.store.save.bind(f.store)
  let rejectJudgement = true
  vi.spyOn(f.store, 'save').mockImplementation((id, data) => {
    if (data.run?.goalCheck && rejectJudgement) throw new SessionWriteError('storage-full')
    return save(id, data)
  })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('done', [verificationResult.id]))
    await vi.waitFor(async () => expect((await snapshot(f.session)).goal?.judgeSaveFailure).toBe('storage-full'))
    expect(f.store.loadSession(summary.id)?.goalWork).toEqual(work('judge'))
    expect(f.session.hasActiveWork()).toBe(true)
    expect(await f.session.submit(input('C'))).toMatchObject({ kind: 'queued' })
    await expect(f.session.submitScheduled(input('schedule'))).rejects.toMatchObject({ code: 'busy' })
    expect(f.requests).toHaveLength(1)
    rejectJudgement = false
    f.session.controlGoal({ action: 'retry-judgement', goalId: goal.id, expectedRevision: goal.revision })
    await vi.waitFor(() => expect(f.requests).toHaveLength(2))
    expect(JSON.stringify(f.requests[1].context.messages)).toContain('所有搜索测试通过')
    f.requests[1].reply(verdict('done', [verificationResult.id]))
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    const history = f.store.loadSession(summary.id)!
    expect(history.goal).toMatchObject({ status: 'done', turnsUsed: 1 })
    expect(history.messages.filter(message => message.runId === firstRun.id)).toHaveLength(1)
    expect(history.runs[1].clientMessageId).toBe('C')
  } finally { await f.close() }
})

it('keeps judgement stopped for a restart when the commit state is uncertain', async () => {
  const goal = { ...initialGoal, turnsUsed: 1 }
  const f = await fixture({ goal, goalWork: work('judge') })
  const save = f.store.save.bind(f.store)
  vi.spyOn(f.store, 'save').mockImplementation((id, data) => {
    if (data.run?.goalCheck) throw new SessionWriteError('unconfirmed')
    return save(id, data)
  })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('done'))
    await vi.waitFor(async () => expect((await snapshot(f.session)).goal?.judgeSaveFailure).toBe('unconfirmed'))
    expect(() => f.session.controlGoal({ action: 'retry-judgement', goalId: goal.id, expectedRevision: goal.revision }))
      .toThrow(expect.objectContaining({ reason: 'unconfirmed' }))
    expect(f.requests).toHaveLength(1)
    expect(f.store.loadSession(summary.id)?.goalWork).toEqual(work('judge'))
  } finally { await f.close() }
})

it('records the judgement and evidence alongside a pause caused by the round limit', async () => {
  const f = await fixture({ goal: { ...initialGoal, turnsUsed: 20 }, goalWork: work('judge'), extra: [verificationCall, verificationResult] })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(verdict('continue', [verificationResult.id]))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.runs[0]?.goalCheck).toEqual({
      outcome: 'paused', reason: '已核对搜索测试', evidence: [verificationResult.id], pauseReason: '已用完 20 轮。',
    }))
    expect(f.working()).toHaveLength(0)
  } finally { await f.close() }
})

it('records a judge failure without citing evidence carried over from a prior judgement', async () => {
  const f = await fixture({
    goal: { ...initialGoal, turnsUsed: 3, parseFailures: 2, evidence: [verificationResult.id] },
    goalWork: work('judge'),
    extra: [verificationCall, verificationResult],
  })
  try {
    f.session.recoverGoalWork()
    await vi.waitFor(() => expect(f.requests).toHaveLength(1))
    f.requests[0].reply(text('不是有效的判定 JSON'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.runs[0]?.goalCheck).toEqual({
      outcome: 'paused', reason: '未能解析本轮目标判定。', evidence: [], pauseReason: '连续 3 轮无法解析目标判定。',
    }))
    expect(f.working()).toHaveLength(0)
  } finally { await f.close() }
})

it('29 waits when an active goal has no pending work and judges the next completed user round', async () => {
  const f = await fixture({ autoJudge: 'done' })
  try {
    await f.session.recoverGoalWork()
    expect(f.store.listGoalRecoverySessions()).toEqual([])
    expect((await snapshot(f.session)).goal).toMatchObject({ status: 'active', phase: 'waiting' })
    expect(f.requests).toHaveLength(0)

    await f.session.submit(input('继续核对搜索'))
    await vi.waitFor(() => expect(f.working()).toHaveLength(1))
    expect(f.requests).toHaveLength(1)
    f.working()[0].reply(text('完成本轮核对'))
    await vi.waitFor(() => expect(f.store.loadSession(summary.id)?.goal).toMatchObject({ status: 'done', turnsUsed: 1 }))
    expect(f.requests[1].context.systemPrompt).toContain('GOAL_VERDICT')
  } finally { await f.close() }
})

it.each(['paused', 'cleared'] as const)('30/31 keeps a %s goal inactive after reopening the database', async status => {
  const f = await fixture({ goal: { ...initialGoal, revision: 2, status, turnsUsed: 4 } })
  try {
    await f.session.recoverGoalWork()
    const view = await snapshot(f.session)
    if (status === 'paused') expect(view.goal).toMatchObject({ status, turnsUsed: 4 })
    else expect(view.goal ?? null).toBeNull()
    expect(f.store.loadSession(summary.id)).toMatchObject({ goal: { status, turnsUsed: 4 }, runs: [ended] })
    expect(f.store.listGoalRecoverySessions()).toEqual([])
    expect(f.requests).toHaveLength(0)
  } finally { await f.close() }
})

it('32 lets the paused user queue run in order before the next automatic goal round', async () => {
  const pending = ['B', 'C'].map((id, index): PendingSubmission => ({ input: input(id), text: id, status: 'queued', acceptedSeq: index + 2 }))
  const f = await fixture({ run: firstRun, pending, goalWork: work('running'), autoJudge: 'continue' })
  try {
    const recovery = f.session.recoverGoalWork()
    const view = await snapshot(f.session)
    expect(view.interaction?.queue).toMatchObject({ paused: expect.any(String), items: [{ text: 'B' }, { text: 'C' }] })
    expect(view.running).toBeNull()
    expect(f.requests).toHaveLength(0)

    await f.session.submit(input('D'))
    for (const [index, id] of ['B', 'C', 'D'].entries()) {
      await vi.waitFor(() => expect(f.working()).toHaveLength(index + 1))
      expect(f.working()[index].context.messages.filter(message => message.role === 'user').at(-1)?.content).toBe(id)
      f.working()[index].reply(text(`${id} 已完成`))
    }
    await recovery
    await vi.waitFor(() => expect(f.working()).toHaveLength(4))
    expect(f.store.loadSession(summary.id)?.runs.slice(1)).toMatchObject([
      { clientMessageId: 'B' }, { clientMessageId: 'C' }, { clientMessageId: 'D' },
      { goal: { id: initialGoal.id, source: 'continue' } },
    ])
  } finally { await f.close() }
})
