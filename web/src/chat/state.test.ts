import { describe, expect, it } from 'vitest'
import { applyFrame, initialState as disconnected } from './state'

const sessionId = 'session-a'
const initialState = { ...disconnected, sessionId }
const empty = { seq: 0, permissionMode: 'normal' as const, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] }
const ready = () => applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: empty }, 'current').state
const modelUsage = {
  turns: 1, steps: 2, requests: 3, llmMs: 6400, averageFirstOutputMs: 1000, outputTokensPerSecond: 45,
  inputTokens: 150, outputTokens: 53, cacheReadTokens: 60, cacheWriteTokens: 4, cacheHitRate: 0.6,
  cacheCoverage: { requests: 2, inputTokens: 100 },
}

describe('conversation state', () => {
  it('目标更新使用订阅序号，结束结论只追加一次，空值移除目标', () => {
    const goal = { id: 'goal-a', revision: 1, objective: '运行测试', status: 'active', phase: 'working', turnsUsed: 0 }
    const frame = { type: 'update', sessionId, subscriptionId: 'current' }
    const first = applyFrame(ready(), { ...frame, update: { seq: 1, change: { type: 'goal', goal } } }, 'current')
    expect(first).toMatchObject({ resubscribe: false, state: { snapshot: { seq: 1, goal } } })
    const invalid = { type: 'goal', goal: { ...goal, revision: '1' } }
    expect(applyFrame(first.state, { ...frame, update: { seq: 2, change: invalid } }, 'current').resubscribe).toBe(true)

    const conclusion = { id: 'summary', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek',
      model: 'deepseek-flash', timestamp: 1, stopReason: 'stop', content: [{ type: 'text', text: '测试通过' }] } }
    const done = { type: 'goal', goal: { ...goal, status: 'done', phase: 'waiting', revision: 2, turnsUsed: 1 }, conclusion }
    const second = applyFrame(first.state, { ...frame, update: { seq: 2, change: done } }, 'current')
    const third = applyFrame(second.state, { ...frame, update: { seq: 3, change: done } }, 'current')
    expect(third.state.snapshot?.messages).toEqual([conclusion])
    const cleared = applyFrame(third.state, { ...frame, update: { seq: 4, change: { type: 'goal', goal: null } } }, 'current')
    expect(cleared.state.snapshot).toMatchObject({ seq: 4, goal: null, messages: [conclusion] })
  })

  it('恢复旧轮次的验收时，实时更新按服务端位置放置结论', () => {
    const first = { id: 'run-a', message: { role: 'user', content: '目标任务', timestamp: 1 } }
    const next = { id: 'run-b', message: { role: 'user', content: '后来启动的任务', timestamp: 2 } }
    const state = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current',
      snapshot: { ...empty, messages: [first, next] } }, 'current').state
    const conclusion = { id: 'conclusion', runId: first.id, message: { role: 'assistant', api: 'openai-completions',
      provider: 'deepseek', model: 'deepseek-flash', timestamp: 3, stopReason: 'stop', content: [{ type: 'text', text: '目标已完成。' }] } }
    const goal = { id: 'goal-a', revision: 2, objective: '目标任务', status: 'done', phase: 'waiting', turnsUsed: 1 }
    const update = (conclusionBeforeId: string) => applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current',
      update: { seq: 1, change: { type: 'goal', goal, conclusion, conclusionBeforeId } } }, 'current')

    expect(update(next.id).state.snapshot?.messages).toEqual([first, conclusion, next])
    expect(update('missing').resubscribe).toBe(true)
  })

  it.each([
    { seq: -1, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] },
    { seq: 0.5, messages: [], running: null, compactions: [], contextUsage: null, activeContent: [] },
    { ...empty, running: {} },
    { ...empty, compactions: [], contextUsage: null, activeContent: [{}] },
    { ...empty, messages: [{ id: 'one', message: { role: 'user', content: [null], timestamp: 1 } }] },
  ])('不接受不完整快照 %j', snapshot => {
    const result = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot }, 'current')
    expect(result.state).toBe(initialState)
    expect(result.resubscribe).toBe(false)
  })

  it('旧编号、快照前更新和重复序号不改变已有状态', () => {
    const state = ready()
    expect(state.snapshot).toEqual(empty)
    expect(applyFrame(state, { type: 'snapshot', sessionId, subscriptionId: 'old', snapshot: { ...empty, seq: 20 } }, 'current').state).toBe(state)
    expect(applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 0 } }, 'current').state).toBe(state)
    expect(applyFrame(initialState, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1 } }, 'current').state).toBe(initialState)
  })

  it('连续 accepted 保留原文且不修改已有快照，跳号与模型块请求完整快照', () => {
    const state = ready()
    const user = { id: 'one', message: { role: 'user', content: '  原文\n', timestamp: 1 } }
    const running = { kind: 'task' as const, runId: 'one', assistantMessageId: 'two', phase: 'model', activeTools: [] }
    const accepted = { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1, change: { type: 'accepted', user, running } } }
    const result = applyFrame(state, accepted, 'current')
    expect(result.state.snapshot).toEqual({ ...empty, seq: 1, messages: [user], running })
    expect(state.snapshot).toEqual(empty)
    expect(applyFrame(state, { ...accepted, update: { ...accepted.update, seq: 2 } }, 'current').resubscribe).toBe(true)
    expect(applyFrame(state, { ...accepted, update: { seq: 1, change: { type: 'model', messageId: 'two', event: { type: 'text_delta', contentIndex: 0, delta: 'hello' } } } }, 'current').resubscribe).toBe(true)
  })
})

it('累计用量来自当前会话的快照和有序更新，重连采用累计原值', () => {
  const scope = { sessionId, subscriptionId: 'current' }
  const snapshot = { type: 'snapshot', ...scope, snapshot: { ...empty, modelUsage } }
  const state = applyFrame(initialState, snapshot, 'current').state
  expect(state.snapshot?.modelUsage).toEqual(modelUsage)

  const reported = { ...modelUsage, cacheReadTokens: 0, cacheWriteTokens: null, cacheHitRate: 0 }
  const frame = { type: 'update', ...scope, update: { seq: 1, modelUsage: reported, change: { type: 'task', running: null } } }
  expect(applyFrame(state, { ...frame, sessionId: 'session-b' }, 'current').state).toBe(state)
  expect(applyFrame(state, { ...frame, subscriptionId: 'old' }, 'current').state).toBe(state)
  const updated = applyFrame(state, frame, 'current').state
  expect(updated.snapshot?.modelUsage).toEqual(reported)
  expect(applyFrame(updated, frame, 'current').state).toBe(updated)

  const invalid = { ...frame, update: { ...frame.update, seq: 2, modelUsage: { ...reported, cacheHitRate: Infinity } } }
  expect(applyFrame(updated, invalid, 'current')).toEqual({ state: updated, resubscribe: true })
  const reconnect = { ...snapshot, subscriptionId: 'reconnected', snapshot: { ...snapshot.snapshot, modelUsage: reported } }
  const connected = applyFrame({ ...updated, connection: 'awaitingSnapshot' }, reconnect, 'reconnected').state
  expect(connected.snapshot?.modelUsage).toEqual(reported)
})

it('隐藏系统快照与增量不会被接收到展示历史', () => {
  const hidden = { id: 'sys', message: { role: 'system', content: 'Hidden system data', timestamp: 1, snapshot: true } }
  const user = { id: 'user', message: { role: 'user', content: '用户正文', timestamp: 2 } }
  const scope = { sessionId, subscriptionId: 'current' }
  const state = applyFrame(initialState, { type: 'snapshot', ...scope, snapshot: { ...empty, messages: [hidden, user] } }, 'current').state
  expect(state.snapshot?.messages).toEqual([user])
  const frame = { type: 'update', ...scope, update: { seq: 1, change: { type: 'task', running: null, message: hidden } } }
  expect(applyFrame(state, frame, 'current')).toEqual({ state, resubscribe: true })
})

it('完整应用三类块、块终值和最终回复，不提前读取或重复累积内容', () => {
  let state = ready()
  let seq = 0
  const push = (event: unknown) => {
    const result = applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: ++seq, change: { type: 'model', messageId: 'answer', event } } }, 'current')
    expect(result.resubscribe).toBe(false)
    state = result.state
  }
  const initial = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1 }
  push({ type: 'start', initial })
  push({ type: 'thinking_start', contentIndex: 0 })
  push({ type: 'thinking_delta', contentIndex: 0, delta: '想一想' })
  push({ type: 'thinking_end', contentIndex: 0, content: '完整思考' })
  push({ type: 'text_start', contentIndex: 1 })
  const before = state
  push({ type: 'text_delta', contentIndex: 1, delta: '**答' })
  expect(before.snapshot?.messages[0].message.content).toEqual([{ type: 'thinking', thinking: '完整思考' }, { type: 'text', text: '' }])
  push({ type: 'text_end', contentIndex: 1, content: '**答案**' })
  push({ type: 'toolcall_start', contentIndex: 2 })
  push({ type: 'toolcall_delta', contentIndex: 2, delta: '{"city":' })
  expect(state.snapshot?.activeContent).toEqual([{ messageId: 'answer', contentIndex: 2, type: 'toolCall', argumentsText: '{"city":' }])
  const toolCall = { type: 'toolCall', id: 'call', name: 'weather', arguments: {}, argumentsError: '无效 JSON: {"city":' }
  push({ type: 'toolcall_end', contentIndex: 2, toolCall })
  const message = { ...initial, content: [{ type: 'text', text: '最终校准' }, toolCall], stopReason: 'toolUse' }
  push({ type: 'done', reason: 'toolUse', message })
  expect(state.snapshot?.messages).toEqual([{ id: 'answer', message }])
  expect(state.snapshot?.activeContent).toEqual([])
  expect(state.snapshot?.running).toBeNull()
})

it('start 前的失败仍形成正式回复并结束运行', () => {
  const error = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, content: [], stopReason: 'error', errorMessage: '调用失败' }
  const result = applyFrame(ready(), { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1, change: { type: 'model', messageId: 'failed', event: { type: 'error', reason: 'error', error } } } }, 'current')
  expect(result.resubscribe).toBe(false)
  expect(result.state.snapshot?.messages).toEqual([{ id: 'failed', message: error }])
})

it.each([
  { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, content: [], stopReason: 'error', errorMessage: { unsafe: true } },
  { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, content: [{ type: 'toolCall', id: 'call', name: 'search', arguments: {}, argumentsError: { unsafe: true } }], stopReason: 'toolUse' },
])('不接受无法安全展示的错误字段 %j', message => {
  const state = initialState
  expect(applyFrame(state, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, messages: [{ id: 'answer', message }] } }, 'current').state).toBe(state)
})

it('模型回复结束后仍忙碌，任务更新带回结果并独立结束', () => {
  const assistant = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call', name: 'read', arguments: { path: 'note.txt' } }] }
  const running = { kind: 'task' as const, runId: 'u', assistantMessageId: 'a', phase: 'model', activeTools: [] }
  const user = { id: 'u', message: { role: 'user', content: '读取', timestamp: 0 } }
  let state = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, messages: [user], running } }, 'current').state
  const update = (seq: number, change: unknown) => { state = applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq, change } }, 'current').state }
  update(1, { type: 'model', messageId: 'a', event: { type: 'done', reason: 'toolUse', message: assistant } })
  expect(state.snapshot?.running).toEqual(running)
  const toolCall = { assistantMessageId: 'a', contentIndex: 0 }
  update(2, { type: 'task', running: { ...running, phase: 'tools', activeTools: [toolCall] } })
  expect(state.snapshot?.running).toMatchObject({ phase: 'tools', activeTools: [toolCall] })
  const message = { id: 'result', toolCall, fileOperation: { kind: 'read', path: '/work/note.txt' }, message: { role: 'toolResult', toolCallId: 'call', toolName: 'read', timestamp: 2, isError: false, content: [{ type: 'text', text: '青禾' }] } }
  update(3, { type: 'task', running: { ...running, phase: 'model', activeTools: [] }, message, messageIndex: 2 })
  expect(state.snapshot?.messages).toEqual([user, { id: 'a', message: assistant }, message])
  update(4, { type: 'task', running: null })
  expect(state.snapshot?.running).toBeNull()
})


describe('Feature6 乱序结果和进度校验', () => {
  const base = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: 'toolUse' }
  const calls = ['note.txt', 'status.txt'].map((path, i) => ({ type: 'toolCall', id: `call-${i}`, name: 'read', arguments: { path } }))
  const messages = [{ id: 'u', message: { role: 'user', content: '找项目', timestamp: 0 } }, { id: 'a', message: { ...base, content: calls } }]
  const locations = [0, 1].map(contentIndex => ({ assistantMessageId: 'a', contentIndex }))
  const running = { kind: 'task' as const, runId: 'u', assistantMessageId: 'a', phase: 'tools', activeTools: locations }
  const result = (i: number) => ({ id: `r${i}`, toolCall: locations[i], message: { role: 'toolResult', toolCallId: `call-${i}`, toolName: 'read', timestamp: 2, isError: false, content: [{ type: 'text', text: i ? '状态：测试中' : '项目名称：青禾' }] } })
  const start = () => applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, messages, running } }, 'current').state
  const task = (state: ReturnType<typeof start>, change: unknown, seq = 1) => applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq, change } }, 'current')

  it('W2 B 先到、A 后插入，增量与两次刷新快照相同', () => {
    const state = start()
    const first = task(state, { type: 'task', running: { ...running, activeTools: [locations[0]] }, message: result(1), messageIndex: 2 })
    expect(first.resubscribe).toBe(false)
    expect(first.state.snapshot?.messages).toEqual([...messages, result(1)])
    const firstRefresh = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: first.state.snapshot }, 'current').state
    expect(firstRefresh.snapshot).toEqual(first.state.snapshot)
    const second = task(first.state, { type: 'task', running: { ...running, activeTools: [] }, message: result(0), messageIndex: 2 }, 2)
    expect(second.resubscribe).toBe(false)
    expect(second.state.snapshot?.messages).toEqual([...messages, result(0), result(1)])
    expect(applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: second.state.snapshot }, 'current').state.snapshot).toEqual(second.state.snapshot)
    expect(state.snapshot?.messages).toEqual(messages)
  })

  it('W2.1 新一轮助手尚未 start 也接受 model 进度', () => {
    const state = start()
    const result = task(state, { type: 'task', running: { kind: 'task' as const, runId: 'u', assistantMessageId: 'next', phase: 'model', activeTools: [] } })
    expect(result.resubscribe).toBe(false)
    expect(result.state.snapshot?.running).toMatchObject({ kind: 'task', assistantMessageId: 'next' })
    expect(applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: result.state.snapshot }, 'current').state.connection).toBe('ready')
  })

  it.each([
    { message: result(0) },
    { messageIndex: 2 },
    { message: result(0), messageIndex: 100 },
    { message: result(0), messageIndex: -1 },
    { message: result(0), messageIndex: 0 },
    { message: { ...result(0), toolErrorCode: 'interrupted' }, messageIndex: 2 },
    { message: { ...result(0), fileOperation: { kind: 'modified', path: '/work/note.txt' } }, messageIndex: 2 },
    { message: { ...result(0), fileOperation: { kind: 'read', path: 42 } }, messageIndex: 2 },
    { message: { ...result(0), toolCall: { assistantMessageId: 'unknown', contentIndex: 0 } }, messageIndex: 2 },
    { message: { ...result(0), message: { ...result(0).message, toolCallId: 'wrong' } }, messageIndex: 2 },
  ])('W3.1—3.3 无效结果通知要求重新获取记录 %j', fields => {
    const state = start()
    const applied = task(state, { type: 'task', running: { ...running, activeTools: [] }, ...fields })
    expect(applied.resubscribe).toBe(true)
    expect(applied.state).toBe(state)
  })

  it.each([
    { kind: 'task' as const, runId: 'missing', assistantMessageId: 'a', phase: 'model', activeTools: [] },
    { kind: 'task' as const, runId: 'u', assistantMessageId: 'missing', phase: 'tools', activeTools: [] },
    { kind: 'task' as const, runId: 'u', assistantMessageId: 'u', phase: 'model', activeTools: [] },
  ])('任务进度必须对应实际用户和合法助手位置 %j', invalid => {
    const state = start()
    const applied = task(state, { type: 'task', running: invalid })
    expect(applied.resubscribe).toBe(true)
    expect(applied.state).toBe(state)
    const snapshot = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, messages, running: invalid } }, 'current')
    expect(snapshot.state).toBe(initialState)
  })

  it.each([
    [{ assistantMessageId: 'a', contentIndex: 6 }],
    [{ assistantMessageId: 'unknown', contentIndex: 0 }],
    [locations[0], locations[0]],
  ].map(activeTools => ({ activeTools })))('W3.4 不存在或重复的活动工具不能应用 %j', ({ activeTools }) => {
    const state = start()
    const applied = task(state, { type: 'task', running: { ...running, activeTools } })
    expect(applied.resubscribe).toBe(true)
    expect(applied.state).toBe(state)
  })
})

it('accepted 的任务编号不属于所收用户时重取快照', () => {
  const state = ready()
  const result = applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1, change: {
    type: 'accepted', user: { id: 'u', message: { role: 'user', content: 'hello', timestamp: 1 } },
    running: { kind: 'task' as const, runId: 'missing', assistantMessageId: 'a', phase: 'model', activeTools: [] },
  } } }, 'current')
  expect(result.resubscribe).toBe(true)
  expect(result.state).toBe(state)
})

it('独立压缩记录与容量按序更新，成功收尾仍忙碌，重复帧不产生第二条记录', () => {
  let state = applyFrame(initialState, {
    type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, modelUsage },
  }, 'current').state
  const running = { kind: 'compaction', runId: 'c1', phase: 'compaction' }
  const record = { id: 'c1', clientMessageId: 'draft', trigger: 'manual', status: 'running', startedAt: 1 }
  const push = (seq: number, change: unknown, contextUsage?: unknown) => applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq, change, ...(contextUsage === undefined ? {} : { contextUsage }) } }, 'current')
  let result = push(1, { type: 'compaction', record, running })
  expect(result.resubscribe).toBe(false)
  state = result.state
  const success = { ...record, status: 'success', finishedAt: 2, summary: '摘要', firstKeptMessageId: 'u1', contextLastMessageId: 'a1', estimatedBefore: 1000, estimatedAfter: 400 }
  const capacity = { tokens: 450, contextWindow: 10000, compactionTriggerTokens: 8000, breakdown: { systemTokens: 50, toolsTokens: 100, messageTokens: 250 } }
  const invalid = { ...success, fileOperations: { readFiles: [42], modifiedFiles: [] } }
  expect(push(2, { type: 'compaction', record: invalid, running }).resubscribe).toBe(true)
  const withFiles = { ...success, fileOperations: { readFiles: ['/work/note.txt'], modifiedFiles: [] } }
  result = push(2, { type: 'compaction', record: withFiles, running }, capacity)
  expect(result.resubscribe).toBe(false)
  state = result.state
  expect(state.snapshot?.compactions).toEqual([withFiles])
  expect(state.snapshot?.contextUsage).toEqual(capacity)
  expect(state.snapshot?.modelUsage).toEqual(modelUsage)
  expect(state.snapshot?.messages).toEqual([])
  expect(push(2, { type: 'compaction', record: success, running }).state).toBe(state)
  result = push(3, { type: 'task', running: null })
  expect(result.state.snapshot?.running).toBeNull()
})

it('恢复快照接收只计算了对话消息的容量', () => {
  const capacity = { tokens: 400, contextWindow: 10000, breakdown: { messageTokens: 400 } }
  const result = applyFrame({ ...ready(), connection: 'connecting' }, {
    type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: { ...empty, contextUsage: capacity },
  }, 'current')
  expect(result.state.snapshot?.contextUsage).toEqual(capacity)
})

it.each([
  { tokens: -1, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } },
  { tokens: 0, contextWindow: 0, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } },
  { tokens: 0, contextWindow: 10000, compactionTriggerTokens: 0, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } },
  { tokens: 0, contextWindow: 10000, compactionTriggerTokens: -1, breakdown: { systemTokens: 0, toolsTokens: 0, messageTokens: 0 } },
  { tokens: 10, breakdown: { systemTokens: 0, toolsTokens: '10', messageTokens: 0 } },
  { tokens: 10, breakdown: { systemTokens: 0 } },
])('无效容量更新请求重新同步，不污染已确认快照 %j', contextUsage => {
  const state = ready()
  const result = applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1, change: { type: 'task', running: null }, contextUsage } }, 'current')
  expect(result.resubscribe).toBe(true)
  expect(result.state).toBe(state)
})

it('恢复期间只接受当前 Run 的助手消息替换，并原子清除等待状态', () => {
  const user = { id: 'u', message: { role: 'user', content: '任务', timestamp: 1 } }
  const old = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
    timestamp: 2, stopReason: 'pending', content: [{ type: 'text', text: '旧片段' }] }
  const running = { kind: 'task', runId: 'u', assistantMessageId: 'a', phase: 'model', activeTools: [],
    retry: { mode: 'limited', phase: 'retrying', reason: 'http-error', status: 418, attempt: 3, maxAttempts: 5, incomplete: true } }
  const snapshot = { ...empty, seq: 10, messages: [user, { id: 'a', message: old }], running }
  const frame = { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot }
  const state = applyFrame(initialState, frame, 'current').state
  expect(state.snapshot).toEqual(snapshot)
  for (const retry of [{ ...running.retry, status: 399 }, { ...running.retry, attempt: 6 }, { ...running.retry, retryAt: 2 },
    { ...running.retry, mode: 'connection' }, { ...running.retry, reason: '__proto__' }]) {
    expect(applyFrame(initialState, { ...frame, snapshot: { ...snapshot, running: { ...running, retry } } }, 'current').state).toBe(initialState)
  }

  const message = { ...old, content: [{ type: 'text', text: '新正文' }] }
  const activeContent = [{ messageId: 'a', contentIndex: 0, type: 'text' }]
  const event = { type: 'replace', runId: 'u', message, activeContent }
  const update = (event: unknown, messageId = 'a', seq = 11) => applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current',
    update: { seq, change: { type: 'model', messageId, event } } }, 'current')
  expect(update({ ...event, runId: 'old' }).resubscribe).toBe(true)
  expect(update(event, 'old').resubscribe).toBe(true)
  expect(update(event, 'a', 12).resubscribe).toBe(true)
  expect(update({ ...event, activeContent: [{ ...activeContent[0], contentIndex: 1 }] }).resubscribe).toBe(true)
  expect(update(event).state.snapshot).toMatchObject({ seq: 11, messages: [user, { id: 'a', message }], activeContent,
    running: { retry: undefined } })
  expect(state.snapshot).toEqual(snapshot)
})

it('子任务更新替换状态和显示输出，保留原工具回执并拒绝异常位置', () => {
  const subagent = { sessionId: 'child-a', runId: 'child-run', name: 'scout', status: 'running' }
  const receipt = { id: 'receipt', toolCall: { assistantMessageId: 'a', contentIndex: 1 }, message: {
    role: 'toolResult', toolCallId: 'call', toolName: 'subagent', timestamp: 2, isError: false, content: [{ type: 'text', text: '已接单' }],
  } }
  const assistant = { id: 'a', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
    timestamp: 1, stopReason: 'toolUse', content: [{ type: 'text', text: '开始' }, { type: 'toolCall', id: 'call', name: 'subagent', arguments: {} }],
  } }
  const state = applyFrame(initialState, { type: 'snapshot', sessionId, subscriptionId: 'current', snapshot: {
    ...empty, messages: [assistant, receipt], subagents: [subagent], delegationOutputs: [],
  } }, 'current').state
  const change = { type: 'subagents', subagents: [{ ...subagent, status: 'completed' }],
    delegationOutputs: [{ assistantMessageId: 'a', contentIndex: 1, output: '完成结果' }],
  }
  const update = (change: unknown) => applyFrame(state, { type: 'update', sessionId, subscriptionId: 'current', update: { seq: 1, change } }, 'current')
  const next = update(change)
  expect(next.resubscribe).toBe(false)
  expect(next.state.snapshot).toMatchObject({ seq: 1, messages: [assistant, receipt], subagents: change.subagents, delegationOutputs: change.delegationOutputs })
  expect(update({ ...change, delegationOutputs: [{ ...change.delegationOutputs[0], contentIndex: -1 }] }).resubscribe).toBe(true)
})

it('keeps the conversation and strips malformed file changes from snapshots and live results', () => {
  const target = { sessionId, subscriptionId: 'current' }
  const apply = (state: Parameters<typeof applyFrame>[0], frame: unknown) => applyFrame(state, { ...target, ...(frame as object) }, 'current')
  const assistant = { id: 'a', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
    timestamp: 1, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call', name: 'write', arguments: { path: 'a' } }] } }
  const fileChange = { operation: 'create', displayPath: 'a', key: '/tmp/a', added: 1, removed: 0, truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, lines: ['+one'] }] }
  const result = { id: 'r', toolCall: { assistantMessageId: 'a', contentIndex: 0 }, fileChange, message: {
    role: 'toolResult', toolCallId: 'call', toolName: 'write', timestamp: 2, isError: false, content: [{ type: 'text', text: 'Wrote a' }],
  } }
  const messages = [assistant, result]
  expect(apply(initialState, { type: 'snapshot', snapshot: { ...empty, messages } }).state.snapshot?.messages).toEqual(messages)
  const corrupt = { ...result, fileChange: { ...fileChange, hunks: [{ oldStart: '1', lines: [] }] } }
  const loaded = apply(initialState, { type: 'snapshot', snapshot: { ...empty, messages: [assistant, corrupt] } })
  expect(loaded.state.snapshot?.messages).toHaveLength(2)
  expect(loaded.state.snapshot?.messages[1]).not.toHaveProperty('fileChange')
  expect(corrupt).toHaveProperty('fileChange')

  const running = { kind: 'task', runId: 'u', assistantMessageId: 'a', phase: 'tools', activeTools: [result.toolCall] }
  const user = { id: 'u', message: { role: 'user', content: 'Write a file', timestamp: 0 } }
  const live = apply(initialState, { type: 'snapshot', snapshot: { ...empty, running, messages: [user, assistant] } }).state
  const update = { seq: 1, change: { type: 'task', running: null, messageIndex: 2, message: corrupt } }
  const received = apply(live, { type: 'update', update })
  expect(received.resubscribe).toBe(false)
  expect(received.state.snapshot?.messages).toHaveLength(3)
  expect(received.state.snapshot?.messages[2]).not.toHaveProperty('fileChange')
})

it('keeps presentation details from successful present results and ignores corrupt details', () => {
  const target = { sessionId, subscriptionId: 'current' }
  const apply = (state: Parameters<typeof applyFrame>[0], frame: unknown) => applyFrame(state, { ...target, ...(frame as object) }, 'current')
  const user = { id: 'u', message: { role: 'user', content: 'Present a report', timestamp: 0 } }
  const assistant = { id: 'a', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
    timestamp: 1, stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'call', name: 'present', arguments: {} }] } }
  const result = { id: 'r', runId: 'u', toolCall: { assistantMessageId: 'a', contentIndex: 0 },
    presentedFiles: [{ path: '/tmp/report.md', description: 'Report' }], message: {
      role: 'toolResult', toolCallId: 'call', toolName: 'present', timestamp: 2, isError: false, content: [{ type: 'text', text: 'Presented 1 file.' }],
    } }
  const messages = [user, assistant, result]
  expect(apply(initialState, { type: 'snapshot', snapshot: { ...empty, messages } }).state.snapshot?.messages).toEqual(messages)

  const running = { kind: 'task', runId: 'u', assistantMessageId: 'a', phase: 'tools', activeTools: [result.toolCall] }
  const live = apply(initialState, { type: 'snapshot', snapshot: { ...empty, running, messages: [user, assistant] } }).state
  const corrupt = { ...result, presentedFiles: [{ path: '/tmp/report.md', description: { invalid: true } }] }
  for (const entry of [corrupt, { ...result, message: { ...result.message, isError: true } }]) {
    const received = apply(live, { type: 'update', update: {
      seq: 1, change: { type: 'task', running: null, messageIndex: 2, message: entry },
    } })
    expect(received.resubscribe).toBe(false)
    expect(received.state.snapshot?.messages[2]).not.toHaveProperty('presentedFiles')
  }
})
