import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { GoalRecord, GoalWork } from '../src/goals.js'
import { SessionStore, type StoredRun } from '../src/session-store.js'
import type { ConversationMessage } from '../src/types.js'

const summary = { id: 'session', workspaceId: 'workspace', name: '目标会话', createdAt: new Date().toISOString() }
const goal: GoalRecord = {
  id: 'goal-1', sessionId: summary.id, revision: 1, status: 'active', objective: '修复搜索并通过测试',
  turnsUsed: 0, parseFailures: 0, requestFailures: 0,
}
const run: StoredRun = {
  id: 'run-1', sessionId: summary.id, clientMessageId: 'send', modelId: 'deepseek-flash',
  text: `/goal ${goal.objective}`, kind: 'task', status: 'running', startedAt: 1, acceptedSeq: 1,
  goal: { id: goal.id, revision: goal.revision, source: 'create' },
}
const user: ConversationMessage = {
  id: run.id, clientMessageId: run.clientMessageId, message: { role: 'user', content: run.text, timestamp: 1 },
}
const running: GoalWork = {
  id: 'work-1', goalId: goal.id, goalRevision: goal.revision, kind: 'running', sourceRunId: run.id,
}

it('rolls back the goal, work, and first submission together when the transaction fails', () => {
  const store = SessionStore.open(':memory:')
  const exec = DatabaseSync.prototype.exec
  try {
    const failCommit = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === 'COMMIT') throw new Error('synthetic commit rejection')
      exec.call(this, sql)
    })
    try {
      expect(() => store.save(summary.id, { summary, goal, goalWork: running, run, messages: [user] })).toThrow(/未保存/)
    } finally { failCommit.mockRestore() }
    expect(store.loadSession(summary.id)).toBeUndefined()
    expect(store.listGoalRecoverySessions()).toEqual([])

    store.save(summary.id, { summary, goal, goalWork: running, run, messages: [user] })
    expect(store.loadSession(summary.id)).toMatchObject({ summary, goal, goalWork: running, runs: [run], messages: [user] })
    expect(store.listGoalRecoverySessions()).toEqual([summary.id])
  } finally { store.close() }
})

it('reopens interrupted, cleared, and replacement goals while preserving each run’s original owner', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-goal-store-'))
  const path = join(directory, 'sessions.sqlite')
  let store = SessionStore.open(path)
  try {
    store.save(summary.id, { summary, goal, goalWork: running, run, messages: [user] })
    store.close()
    store = SessionStore.open(path)
    expect(store.listGoalRecoverySessions()).toEqual([summary.id])
    expect(store.loadSession(summary.id)?.goalWork).toEqual(running)

    const interrupted: StoredRun = { ...run, status: 'interrupted', finishedAt: 2 }
    const recovery: GoalWork = { ...running, id: 'recover', kind: 'recover' }
    store.save(summary.id, { run: interrupted, goalWork: recovery })
    expect(store.loadSession(summary.id)).toMatchObject({ runs: [interrupted], goalWork: recovery })

    const cleared: GoalRecord = { ...goal, revision: 2, status: 'cleared' }
    store.save(summary.id, { goal: cleared, goalWork: null })
    expect(store.listGoalRecoverySessions()).toEqual([])
    expect(store.loadSession(summary.id)?.goal).toEqual(cleared)
    expect(store.loadSession(summary.id)?.goalWork).toBeUndefined()

    const replacement = { ...goal, id: 'goal-2' }
    store.save(summary.id, { goal: replacement })
    expect(store.listGoalRecoverySessions()).toEqual([])
    expect(store.loadSession(summary.id)).toMatchObject({ goal: replacement, runs: [interrupted] })
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('rejects pending work for an earlier revision or nonactive goal', () => {
  const store = SessionStore.open(':memory:')
  try {
    store.save(summary.id, { summary, goal, goalWork: running, run, messages: [user] })
    const paused: GoalRecord = { ...goal, revision: 2, status: 'paused', turnsUsed: 2 }
    store.save(summary.id, { goal: paused, goalWork: null })
    expect(() => store.save(summary.id, { goalWork: running })).toThrow(/未保存/)
    const resumed: GoalRecord = { ...goal, revision: 3 }
    expect(() => store.save(summary.id, { goal: resumed, goalWork: running })).toThrow(/未保存/)
    expect(store.loadSession(summary.id)?.goal).toEqual(paused)
    expect(store.listGoalRecoverySessions()).toEqual([])
  } finally { store.close() }
})

it('does not turn an internal continuation into a user instruction in session references', () => {
  const store = SessionStore.open(':memory:')
  try {
    const completed: StoredRun = { ...run, status: 'completed', finishedAt: 2 }
    store.save(summary.id, { summary, goal, run: completed, messages: [user] })
    const continuation: StoredRun = {
      ...run, id: 'run-2', clientMessageId: 'goal:run-2', text: '根据已有进度继续目标', acceptedSeq: 2,
      goal: { id: goal.id, revision: goal.revision, source: 'continue', sourceRunId: run.id },
    }
    const internal: ConversationMessage = {
      id: continuation.id, clientMessageId: continuation.clientMessageId, goalContinuation: true,
      message: { role: 'user', content: continuation.text, timestamp: 3 },
    }
    store.save(summary.id, { run: continuation, messages: [internal] })
    expect(store.loadSession(summary.id)?.messages).toEqual([user, internal])
    expect(store.readReferenceSource(summary.id)?.messages).toEqual([{ role: 'user', text: run.text }])
  } finally { store.close() }
})

const answer = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: run.modelId,
  timestamp: 2, stopReason: 'stop', content: [{ type: 'text', text: '目标工作已做完。' }] } as const
const goalCall: ConversationMessage = { id: 'goal-call', message: { ...answer, stopReason: 'toolUse',
  content: [{ type: 'toolCall', id: 'goal-bash', name: 'bash', arguments: {} }] } }
const goalResult: ConversationMessage = {
  id: 'goal-result', toolCall: { assistantMessageId: goalCall.id, contentIndex: 0 },
  message: { role: 'toolResult', toolCallId: 'goal-bash', toolName: 'bash', content: [{ type: 'text', text: '目标验证通过' }],
    isError: false, timestamp: 3 },
}
const conclusionText = '目标已完成。\n\n目标通过核验。\n\n验证记录\n\n- bash · 目标验证通过（goal-result）'
const conclusion: ConversationMessage = { id: 'conclusion', runId: run.id,
  message: { ...answer, timestamp: 8, content: [{ type: 'text', text: conclusionText }] } }
const workAnswer: ConversationMessage = { id: 'goal-answer', message: { ...answer, timestamp: 4,
  content: [{ type: 'text', text: '目标工作已做完。' }] } }
const secondRun: StoredRun = { ...run, id: 'run-2', clientMessageId: 'ordinary', goal: undefined,
  text: '接着做普通任务', status: 'completed', startedAt: 5, finishedAt: 10, acceptedSeq: 2 }
const secondSteering: ConversationMessage = { id: 'ordinary-steering', clientMessageId: 'ordinary-hint', runId: secondRun.id,
  steering: true, message: { role: 'user', content: '保留之前的补充消息', timestamp: 5 } }
const secondUser: ConversationMessage = { id: secondRun.id, clientMessageId: secondRun.clientMessageId,
  message: { role: 'user', content: secondRun.text, timestamp: 5 } }
const secondCall: ConversationMessage = { id: 'ordinary-call', message: { ...answer, timestamp: 6, stopReason: 'toolUse',
  content: [{ type: 'toolCall', id: 'ordinary-bash', name: 'bash', arguments: {} }] } }
const secondResult: ConversationMessage = {
  id: 'ordinary-result', toolCall: { assistantMessageId: secondCall.id, contentIndex: 0 },
  message: { role: 'toolResult', toolCallId: 'ordinary-bash', toolName: 'bash', content: [{ type: 'text', text: '普通任务工具结果' }],
    isError: false, timestamp: 9 },
}
const secondAnswer: ConversationMessage = { id: 'ordinary-answer',
  message: { ...answer, timestamp: 10, content: [{ type: 'text', text: conclusionText }], usage: { input: 42 } } }

function saveLateConclusion(store: SessionStore, entry: ConversationMessage) {
  store.save(summary.id, { summary, goal, run: { ...run, status: 'completed', finishedAt: 4 },
    messages: [user, goalCall, goalResult, workAnswer] })
  store.save(summary.id, { run: secondRun, messages: [secondSteering, secondUser, secondCall] })
  store.save(summary.id, { run: { ...run, status: 'completed', finishedAt: 4,
    goalCheck: { outcome: 'done', reason: '目标通过核验。', evidence: [goalResult.id] } },
    goal: { ...goal, status: 'done', revision: 2, lastVerdict: 'done', reason: '目标通过核验。', evidence: [goalResult.id] },
    messages: [entry] })
  store.save(summary.id, { runId: secondRun.id, messages: [secondResult, secondAnswer] })
}

it('reopens a legacy goal conclusion written during a later run without moving its ordinary answer or changing SQLite rows', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-late-goal-conclusion-'))
  const path = join(directory, 'sessions.sqlite')
  let store: SessionStore | undefined = SessionStore.open(path)
  try {
    saveLateConclusion(store, conclusion)
    const legacyCompaction = { id: 'legacy-compaction', status: 'success', trigger: 'auto', startedAt: 7, finishedAt: 9, summary: '旧摘要',
      firstKeptMessageId: secondUser.id, contextLastMessageId: conclusion.id, estimatedBefore: 100, estimatedAfter: 20,
      followupMessageId: secondAnswer.id } as const
    store.save(summary.id, { runId: secondRun.id, compaction: legacyCompaction })

    const expected = [user, goalCall, goalResult, workAnswer, conclusion, secondSteering, secondUser, secondCall, secondResult, secondAnswer]
    expect(store.loadSession(summary.id)).toMatchObject({ messages: expected, compactions: [legacyCompaction] })
    const newCompaction = { ...legacyCompaction, id: 'new-compaction', firstKeptMessageId: conclusion.id,
      contextLastMessageId: secondCall.id }
    store.save(summary.id, { runId: secondRun.id, compaction: newCompaction })
    expect(store.loadSession(summary.id)).toMatchObject({ messages: expected, compactions: [legacyCompaction, newCompaction] })
    store.close()
    store = undefined

    const db = new DatabaseSync(path, { readOnly: true })
    try {
      expect(db.prepare('SELECT id FROM messages WHERE session_id = ? ORDER BY seq').all(summary.id).map(row => row.id))
        .toEqual([user, goalCall, goalResult, workAnswer, secondSteering, secondUser, secondCall, conclusion, secondResult, secondAnswer]
          .map(entry => entry.id))
    } finally { db.close() }
  } finally {
    store?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('still rejects an out-of-order message that does not match its saved goal acceptance', () => {
  const store = SessionStore.open(':memory:')
  try {
    saveLateConclusion(store, { ...conclusion, message: { ...answer, content: [{ type: 'text', text: '目标已完成。' }] } })
    expect(() => store.loadSession(summary.id)).toThrow(/无法读取完整会话历史/)
  } finally { store.close() }
})
