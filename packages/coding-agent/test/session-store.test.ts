import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createModelStream } from '@agent-learning/model'
import { expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import { SessionStore, type ContextMeterState } from '../src/session-store.js'
import { buildModelHistory } from '../src/compaction.js'
import type { ConversationMessage } from '../src/types.js'
import { summarizeModelUsage } from '../src/model-usage.js'

const summary = { id: 'session', workspaceId: 'workspace', name: '会话 1', createdAt: new Date().toISOString() }
const run = {
  id: 'user', sessionId: summary.id, clientMessageId: 'send', modelId: 'deepseek-flash',
  text: '原文', kind: 'task', status: 'running', startedAt: 1, acceptedSeq: 1,
} as const
const user = { id: run.id, clientMessageId: run.clientMessageId, message: { role: 'user', content: run.text, timestamp: 1 } } as const
const contextMeterState: ContextMeterState = {
  selection: { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' },
  lastMessageId: user.id,
  usage: { tokens: 104, contextWindow: 1000, breakdown: { systemTokens: 40, toolsTokens: 20, messageTokens: 42 } },
}

it('41 時間使用各自有效樣本，不將等待或無有效生成區間算入速度', () => {
  const sample = { runId: 'main', stepId: 'step' }
  const first = { ...sample, startedAt: 0, firstOutputAt: 500, endedAt: 1500, durationMs: 1500, usage: { output: 60 } }
  const second = { ...sample, stepId: 'next', startedAt: 3900, firstOutputAt: 5400, endedAt: 8400, durationMs: 4500, usage: { output: 120 } }
  const failed = { ...sample, startedAt: 1500, endedAt: 1900, durationMs: 400 }
  expect(summarizeModelUsage([first, failed, second])).toMatchObject({
    llmMs: 6400, averageFirstOutputMs: 1000, outputTokensPerSecond: 45,
  })
  expect(summarizeModelUsage([first, second,
    { ...sample, startedAt: 0, firstOutputAt: 1000, endedAt: 5000 },
    { ...sample, startedAt: 0, firstOutputAt: 1000, endedAt: 1000, usage: { output: 500 } },
    { ...sample, startedAt: 0, endedAt: 1000, usage: { output: 500 } },
  ])).toMatchObject({ averageFirstOutputMs: 1000, outputTokensPerSecond: 45, outputTokens: 1180 })
})

it('recovers pending attempts and terminal-but-unsettled steps without dropping checkpoints or double counting', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'si-request-recovery-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const store = SessionStore.open(path)
    const base = { purpose: 'main', runId: run.id, provider: 'deepseek', model: run.modelId, api: 'anthropic-messages',
      startedAt: 100, endedAt: 100, durationMs: 0 } as const
    try {
      store.save(summary.id, { summary, run, messages: [user] })
      const ongoing = { ...base, id: 'ongoing', stepId: 'first', stopReason: 'pending' } as const
      store.saveModelRequest(summary.id, ongoing)
      store.saveModelRequest(summary.id, { ...ongoing, endedAt: 200, durationMs: 100, firstOutputAt: 180, usage: { input: 70, cacheRead: 0 } })
      store.saveModelRequest(summary.id, { ...base, id: 'settled-request', stepId: 'second', stopReason: 'error' })
      store.saveModelRequest(summary.id, { ...base, id: 'settled-request', stepId: 'second', stopReason: 'pending', endedAt: 500 })
    } finally { store.close() }
    for (let i = 0; i < 2; i++) {
      const reopened = SessionStore.open(path)
      try { expect(reopened.readModelUsage(summary.id)).toMatchObject({ turns: 1, steps: 2, requests: 2, llmMs: 100, inputTokens: 70, cacheReadTokens: 0 }) }
      finally { reopened.close() }
    }
    const audit = new DatabaseSync(path, { readOnly: true })
    try {
      expect(audit.prepare('SELECT id, stop_reason, first_output_at, step_settled FROM model_requests ORDER BY rowid').all()).toEqual([
        { id: 'ongoing', stop_reason: 'interrupted', first_output_at: 180, step_settled: 1 },
        { id: 'settled-request', stop_reason: 'error', first_output_at: null, step_settled: 1 },
      ])
    } finally { audit.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('旧会话库升级后可保存和重开读取容量指示器', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-context-v1-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const legacy = new DatabaseSync(path)
    try {
      legacy.exec(`CREATE TABLE sessions (
        id TEXT PRIMARY KEY, workspaceId TEXT NOT NULL, name TEXT NOT NULL, createdAt TEXT NOT NULL
      ) STRICT; PRAGMA user_version=1`)
      legacy.prepare('INSERT INTO sessions (id, workspaceId, name, createdAt) VALUES (?, ?, ?, ?)')
        .run(summary.id, summary.workspaceId, summary.name, summary.createdAt)
    } finally { legacy.close() }
    const upgraded = SessionStore.open(path)
    try {
      expect(upgraded.loadSession(summary.id)?.contextMeterState).toBeUndefined()
      upgraded.save(summary.id, { run, messages: [user], contextMeterState })
      upgraded.save(summary.id, { name: { expected: summary.name, value: '新标题' } })
    } finally { upgraded.close() }
    const reopened = SessionStore.open(path)
    try {
      expect(reopened.loadSession(summary.id)).toMatchObject({
        summary: { ...summary, name: '新标题' }, messages: [user], contextMeterState,
      })
      reopened.save(summary.id, { contextMeterState: null })
      expect(reopened.loadSession(summary.id)?.contextMeterState).toBeUndefined()
    } finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('merges request updates by ID, counts logical steps once, and retains pre-upgrade usage', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-model-usage-'))
  const path = join(directory, 'sessions.sqlite')
  const selected = { model: run.modelId, provider: 'deepseek', api: 'anthropic-messages' }
  const oldReply: ConversationMessage = { id: 'old-reply', message: {
    ...selected, role: 'assistant', stopReason: 'stop', timestamp: 2, content: [], usage: { input: 10, output: 2 },
  } }
  try {
    const old = SessionStore.open(path)
    old.save(summary.id, { summary, run: { ...run, status: 'completed', finishedAt: 2 }, messages: [user, oldReply] })
    old.close()
    const legacy = new DatabaseSync(path)
    legacy.exec('DROP TABLE model_requests')
    legacy.close()

    const store = SessionStore.open(path)
    try {
      expect(store.readModelUsage(summary.id)).toMatchObject({
        turns: 1, steps: 1, requests: 0, inputTokens: 10, outputTokens: 2,
        cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null, llmMs: null,
      })
      const current = { ...run, id: 'new', clientMessageId: 'new-input', acceptedSeq: 2 }
      store.save(summary.id, { run: current, messages: [{ ...user, id: current.id, clientMessageId: current.clientMessageId }] })
      const attempt = { ...selected, purpose: 'main', runId: current.id, stepId: 'step-1',
        startedAt: 1000, endedAt: 1400, durationMs: 400, id: 'failed', stopReason: 'error' } as const
      store.saveModelRequest(summary.id, { ...attempt, usage: { input: 20, cacheRead: 0, cacheWrite: 4 } })
      const success = { ...attempt, id: 'retried', startedAt: 3400, firstOutputAt: 3900, endedAt: 4900,
        durationMs: 1500, stopReason: 'toolUse' } as const
      store.saveModelRequest(summary.id, { ...success, usage: { input: 80, cacheRead: 57, output: 50 } })
      const settlement = { ...success, usage: { cacheRead: 60, cacheWrite: 0, output: 60, total: 140 } }
      store.saveModelRequest(summary.id, settlement)
      store.saveModelRequest(summary.id, settlement)
      expect(store.readModelUsage(summary.id)).toMatchObject({ requests: 2, steps: 1, turns: 2 })
      store.settleModelStep(summary.id, current.id, 'step-1')
      store.saveModelRequest(summary.id, { ...success, id: 'continuation', stepId: 'step-2', startedAt: 5200,
        firstOutputAt: 6700, endedAt: 9700, durationMs: 4500, stopReason: 'stop', usage: { input: 50, output: 120 } })
      store.settleModelStep(summary.id, current.id, 'step-2')
      for (const purpose of ['title', 'compaction', 'goal-judge'] as const) {
        store.saveModelRequest(summary.id, { ...selected, purpose, id: purpose, runId: current.id,
          startedAt: 0, endedAt: 800, durationMs: 800, stopReason: 'stop', usage: { input: 100, output: 100 } })
      }
      expect(store.readModelUsage(summary.id)).toEqual({
        turns: 2, steps: 3, requests: 3, llmMs: 6400, averageFirstOutputMs: 1000, outputTokensPerSecond: 45,
        inputTokens: 160, outputTokens: 182, cacheReadTokens: 60, cacheWriteTokens: 4, cacheHitRate: 0.6,
        cacheCoverage: { requests: 2, inputTokens: 100 },
        cacheWriteCoverage: { requests: 2, inputTokens: 100 },
      })
    } finally { store.close() }
    const reopened = SessionStore.open(path)
    expect(reopened.readModelUsage(summary.id)).toMatchObject({ requests: 3, cacheHitRate: 0.6, llmMs: 6400 })
    reopened.close()
    const db = new DatabaseSync(path)
    try {
      expect(db.prepare('SELECT count(*) AS count FROM model_requests').get()).toMatchObject({ count: 6 })
      expect(db.prepare('SELECT * FROM model_requests WHERE id = ?').get('retried')).toMatchObject({
        input_tokens: 80, output_tokens: 60, cache_read_tokens: 60, cache_write_tokens: 0, total_tokens: 140,
      })
      expect(db.prepare('SELECT * FROM model_requests WHERE id = ?').get('continuation')).toMatchObject({
        cache_read_tokens: null, cache_write_tokens: null, total_tokens: null,
      })
    } finally { db.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('45 opens a legacy transcript and meters the next actual provider dispatch once', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-legacy-usage-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const original = SessionStore.open(path)
    try {
      original.save(summary.id, { summary, run: { ...run, status: 'completed', finishedAt: 3 }, messages: [
        user, { id: 'legacy-answer', message: { role: 'assistant', api: 'anthropic-messages', model: 'deepseek-flash',
          provider: 'deepseek', stopReason: 'stop', timestamp: 2, content: [{ type: 'text', text: 'Previous answer.' }],
          usage: { input: 37, output: 5 } } },
      ] })
    } finally { original.close() }
    const legacy = new DatabaseSync(path)
    try { legacy.exec('DROP TABLE model_requests') } finally { legacy.close() }
    const store = SessionStore.open(path)
    const frames = [
      { type: 'message_start', message: { id: 'new-answer', type: 'message', role: 'assistant', content: [],
        model: 'deepseek-flash', usage: { input_tokens: 80, cache_read_input_tokens: 20, output_tokens: 0 } } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Current answer.' } },
      { type: 'content_block_stop', index: 0 },
      { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 9 } },
      { type: 'message_stop' },
    ]
    const fetch = vi.fn(async () => new Response(
      frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
      { headers: { 'content-type': 'text/event-stream' } },
    ))
    const stream = createModelStream({ readApiKey: async () => 'fixture-key' }, { fetch })
    const agent = new AgentSession({ resolveDirectory: async () => directory, stream, skillHome: directory,
      persistence: { store, summary, history: store.loadSession(summary.id) } })
    try {
      expect(store.readModelUsage(summary.id)).toMatchObject({ requests: 0, inputTokens: 37, outputTokens: 5,
        cacheReadTokens: null, cacheWriteTokens: null, cacheHitRate: null })
      await agent.submit({ modelId: run.modelId, clientMessageId: 'after-upgrade', text: 'Continue after upgrade.' })
      await vi.waitFor(() => expect(store.loadSession(summary.id)?.runs.at(-1)?.status).toBe('completed'), { timeout: 3000 })
      expect(fetch).toHaveBeenCalledTimes(1)
      expect(store.readModelUsage(summary.id)).toMatchObject({ requests: 1, turns: 2, steps: 2,
        inputTokens: 137, outputTokens: 14, cacheReadTokens: 20, cacheHitRate: 0.2, cacheCoverage: { requests: 1, inputTokens: 100 } })
    } finally { await agent.close(); store.close() }
    const audit = new DatabaseSync(path, { readOnly: true })
    try { expect(audit.prepare('SELECT purpose FROM model_requests').all()).toEqual([{ purpose: 'main' }]) }
    finally { audit.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('无效容量指示器数据不会妨碍读取会话历史', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-context-invalid-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const store = SessionStore.open(path)
    try { store.save(summary.id, { summary, run, messages: [user], contextMeterState }) }
    finally { store.close() }
    const database = new DatabaseSync(path)
    try {
      database.prepare("UPDATE sessions SET context_meter_state = json_set(context_meter_state, '$.usage.contextWindow', 0) WHERE id = ?")
        .run(summary.id)
    } finally { database.close() }
    const reopened = SessionStore.open(path)
    try {
      expect(reopened.loadSession(summary.id)).toEqual({ summary, runs: [run], messages: [user], compactions: [], permissionMode: 'normal' })
    } finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('容量指示器恢复有效用量校准，忽略无效校准时保留读数', () => {
  const store = SessionStore.open(':memory:')
  const anchor = { input: 100, estimate: 98, configFingerprint: 'a'.repeat(64), messagesFingerprint: 'b'.repeat(64), messageCount: 1 }
  try {
    const withAnchor = { ...contextMeterState, anchor }
    store.save(summary.id, { summary, run, messages: [user], contextMeterState: withAnchor })
    expect(store.loadSession(summary.id)?.contextMeterState).toEqual(withAnchor)
    for (const invalid of [{ configFingerprint: 'not a hash' }, { messageCount: -1 }]) {
      store.save(summary.id, { contextMeterState: { ...withAnchor, anchor: { ...anchor, ...invalid } } })
      expect(store.loadSession(summary.id)?.contextMeterState).toEqual(contextMeterState)
    }
  } finally { store.close() }
})

it('stores image reads as text and restores legacy image rows without replaying their bytes', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-image-'))
  const path = join(directory, 'sessions.sqlite')
  let store: SessionStore | undefined = SessionStore.open(path)
  const assistant: ConversationMessage = {
    id: 'call', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
      timestamp: 2, stopReason: 'toolUse', content: [
        { type: 'toolCall', name: 'read', id: 'read-1', arguments: { path: 'shot.png' } },
        { type: 'toolCall', name: 'read', id: 'read-2', arguments: { path: 'note.txt' } },
      ] },
  }
  const note = { type: 'text', text: '已读取图片：/work/shot.png' } as const
  const image = { type: 'image', mimeType: 'image/png', data: 'AABBCCDD' } as const
  const result: ConversationMessage = {
    id: 'result', toolCall: { assistantMessageId: 'call', contentIndex: 0 }, fileOperation: { kind: 'read', path: '/work/shot.png' },
    message: { role: 'toolResult', toolCallId: 'read-1', toolName: 'read', content: [note, image], isError: false, timestamp: 3 },
  }
  const textResult: ConversationMessage = {
    id: 'text-result', toolCall: { assistantMessageId: 'call', contentIndex: 1 },
    message: { role: 'toolResult', toolCallId: 'read-2', toolName: 'read', content: [{ type: 'text', text: '普通文本' }], isError: false, timestamp: 4 },
  }
  try {
    store.save(summary.id, { summary, run, messages: [user, assistant, result, textResult] })
    store.close()
    store = undefined
    const expected = { ...result, imageOmitted: true, message: { ...result.message, content: [note] } }
    const database = new DatabaseSync(path)
    try {
      const stored = String(database.prepare('SELECT data FROM messages WHERE id = ?').get(result.id)?.data)
      expect(JSON.parse(stored)).toEqual(expected)
      expect(stored).not.toContain(image.data)
      expect(result.message.content).toEqual([note, image])
      database.prepare('UPDATE messages SET data = ? WHERE id = ?').run(JSON.stringify(result), result.id)
    } finally { database.close() }
    store = SessionStore.open(path)
    const restored = store.loadSession(summary.id)!.messages
    expect(restored).toEqual([user, assistant, expected, textResult])
    const history = buildModelHistory(restored, undefined, true)
    expect(history.at(-2)).toMatchObject({ role: 'toolResult', toolCallId: 'read-1', content: [
      note, { type: 'text', text: expect.stringContaining('Use read on its original path') },
    ] })
    expect(history.at(-1)).toEqual(textResult.message)
    expect(JSON.stringify(history)).not.toContain(image.data)
  } finally {
    store?.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('首发一起提交；任何一条写入失败就回滚会话登记', () => {
  const store = SessionStore.open(':memory:')
  try {
    expect(() => store.save(summary.id, { summary, run, messages: [user, user] })).toThrow(/未保存/)
    expect(store.listSessions()).toEqual([])
    expect(store.loadSession(summary.id)).toBeUndefined()
    store.save(summary.id, { summary, run, messages: [user] })
    expect(store.loadSession(summary.id)).toEqual({ summary, runs: [run], messages: [user], compactions: [], permissionMode: 'normal' })
  } finally { store.close() }
})

it('完整 MCP 目录撤下缺失工具，加载记录按会话隔离并可重启恢复', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-mcp-'))
  const path = join(directory, 'sessions.sqlite')
  const active = { serverId: 'github', credentialRef: 'config', remoteToolName: 'issue_read' }
  const removed = { ...active, remoteToolName: 'issue_write' }
  const otherConfig = { ...removed, credentialRef: 'other' }
  const assistant: ConversationMessage = {
    id: 'mcp-search',
    message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
      timestamp: 2, stopReason: 'toolUse', content: [{ type: 'toolCall', name: 'tool_search', id: 'search', arguments: { query: 'issue' } }] },
  }
  const result: ConversationMessage = {
    id: 'mcp-search-result', toolCall: { assistantMessageId: assistant.id, contentIndex: 0 },
    message: { role: 'toolResult', toolCallId: 'search', toolName: 'tool_search', isError: false, timestamp: 3,
      content: [{ type: 'text', text: 'Found issue tools' }] },
  }
  let store = SessionStore.open(path)
  try {
    store.save(summary.id, { summary, run, messages: [user, assistant] })
    expect(store.listMcpToolLoads(summary.id)).toEqual([])
    const exec = DatabaseSync.prototype.exec
    const failCommit = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === 'COMMIT') throw new Error('synthetic commit rejection')
      exec.call(this, sql)
    })
    try { expect(() => store.save(summary.id, { runId: run.id, messages: [result], mcpToolLoads: [active] })).toThrow(/未保存/) }
    finally { failCommit.mockRestore() }
    expect(store.loadSession(summary.id)?.messages).toEqual([user, assistant])
    expect(store.listMcpToolLoads(summary.id)).toEqual([])

    store.save(summary.id, { runId: run.id, messages: [result], mcpToolLoads: [active, active, removed, otherConfig] })
    const otherSession = { ...summary, id: 'another' }
    store.save(otherSession.id, { summary: otherSession })
    expect(store.listMcpToolLoads(otherSession.id)).toEqual([])
    store.close()
    store = SessionStore.open(path)
    expect(store.listMcpToolLoads(summary.id)).toEqual([active, removed, otherConfig])
    store.reconcileMcpToolLoads({ serverId: active.serverId, credentialRef: active.credentialRef, remoteToolNames: ['issue_read'] })
    store.reconcileMcpToolLoads({ serverId: active.serverId, credentialRef: active.credentialRef, remoteToolNames: ['issue_read', 'issue_write'] })
    expect(store.listMcpToolLoads(summary.id)).toEqual([active, otherConfig])
    store.pruneMcpToolLoads([{ serverId: active.serverId, credentialRef: active.credentialRef }])
    expect(store.listMcpToolLoads(summary.id)).toEqual([active])
    expect(store.loadSession(summary.id)?.messages).toEqual([user, assistant, result])
  } finally {
    store.close()
    await rm(directory, { recursive: true, force: true })
  }
})

it('同一 SQLite 库只由一个连接接管，关闭后可恢复原会话', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const first = SessionStore.open(path)
    try {
      first.save(summary.id, { summary })
      expect(() => SessionStore.open(path)).toThrow('会话库已被占用')
    } finally { first.close() }
    const second = SessionStore.open(path)
    try { expect(second.listSessions()).toEqual([summary]) }
    finally { second.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('27 读取会话各表时维持同一事务，第二连接无法在中途改写任务或消息', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-snapshot-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const store = SessionStore.open(path)
    const other = new DatabaseSync(path)
    try {
      store.save(summary.id, { summary, run, messages: [user] })
      const prepare = DatabaseSync.prototype.prepare
      const readSteps: string[] = []
      const observe = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(function (this: DatabaseSync, sql) {
        if (this !== other && sql.startsWith('SELECT')) {
          expect(this.isTransaction).toBe(true)
          readSteps.push(sql)
          if (sql.includes('FROM messages')) expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked/)
        }
        return prepare.call(this, sql)
      })
      try {
        expect(store.loadSession(summary.id)).toEqual({ summary, runs: [run], messages: [user], compactions: [], permissionMode: 'normal' })
        for (const table of ['session_plan_state', 'session_plan_commands', 'pending_submissions', 'user_questions']) {
          expect(readSteps.some(sql => sql.includes(`FROM ${table}`))).toBe(true)
        }
      } finally { observe.mockRestore() }
    } finally { other.close(); store.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('28 消息归属或压缩范围损坏时拒绝整份历史，会话摘要仍可列出', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-corrupt-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const store = SessionStore.open(path)
    store.save(summary.id, { summary, run, messages: [user] })
    store.close()
    const edit = new DatabaseSync(path)
    try {
      edit.prepare("UPDATE messages SET data = json_set(data, '$.message.content', '不匹配的记录') WHERE id = ?").run(user.id)
    } finally { edit.close() }
    const next = SessionStore.open(path)
    try {
      expect(next.listSessions()).toEqual([{ ...summary, lastUserMessageAt: user.message.timestamp }])
      expect(() => next.loadSession(summary.id)).toThrow('无法读取完整会话历史')
    } finally { next.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('提交状态不明时保留待核对状态，重启后读取实际已提交的记录', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-unconfirmed-'))
  const path = join(directory, 'sessions.sqlite')
  try {
    const store = SessionStore.open(path)
    const exec = DatabaseSync.prototype.exec
    const interrupted = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      exec.call(this, sql)
      if (sql === 'COMMIT') throw new Error('提交结果未交付')
    })
    try {
      expect(() => store.save(summary.id, { summary, run, messages: [user] })).toThrow(/保存状态未确认/)
      expect(() => store.loadSession(summary.id)).toThrow(/无法读取完整会话历史/)
      expect(() => store.save(summary.id, {})).toThrow(expect.objectContaining({ reason: 'unconfirmed', writeAttempted: false }))
    } finally { interrupted.mockRestore(); store.close() }
    const reopened = SessionStore.open(path)
    try { expect(reopened.loadSession(summary.id)?.messages).toEqual([user]) }
    finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('counts cache write coverage independently and includes explicitly reported zero', () => {
  const step = { runId: 'run', stepId: 'step' }
  expect(summarizeModelUsage([
    { ...step, usage: { input: 100, cacheRead: 60, cacheWrite: 0 } },
    { ...step, usage: { input: 50, cacheRead: 0 } },
  ])).toMatchObject({ cacheHitRate: 0.4, cacheWriteTokens: 0,
    cacheCoverage: { requests: 2, inputTokens: 150 }, cacheWriteCoverage: { requests: 1, inputTokens: 100 } })
})

it('reports partial write coverage when write and input usage come from different requests', () => {
  const step = { runId: 'run', stepId: 'step' }
  expect(summarizeModelUsage([{ ...step, usage: { cacheWrite: 4 } }, { ...step, usage: { input: 150 } }]))
    .toMatchObject({ requests: 2, inputTokens: 150, cacheWriteTokens: 4, cacheWriteCoverage: { requests: 1, inputTokens: 0 } })
})

it('loads a session when the initial meter read is unavailable', async () => {
  const store = SessionStore.open(':memory:')
  store.save(summary.id, { summary, run, messages: [user] })
  const history = store.loadSession(summary.id)!
  const meter = vi.spyOn(store, 'readModelUsage').mockImplementation(() => { throw new Error('Unconfirmed write') })
  let agent: AgentSession | undefined
  try {
    agent = new AgentSession({ resolveDirectory: async () => tmpdir(), skillHome: tmpdir(), persistence: { summary, store, history } })
    expect((await agent.subscribe(AbortSignal.timeout(100)).next()).value).toMatchObject({
      type: 'snapshot', snapshot: { running: null, messages: [expect.objectContaining({ id: user.id, message: user.message })] },
    })
    expect(meter).toHaveBeenCalledOnce()
  } finally { meter.mockRestore(); await agent?.close(); store.close() }
})

it('publishes terminal task state if the meter becomes unreadable after committing a model request', async () => {
  const store = SessionStore.open(':memory:')
  store.save(summary.id, { summary })
  const request = createModelStream({ readApiKey: async () => 'fixture' }, { fetch: async () => new Response(
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","content":[],"usage":{"input_tokens":7,"output_tokens":0}}}\n\n'
    + 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n'
    + 'event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } },
  ) })
  const agent = new AgentSession({ resolveDirectory: async () => tmpdir(), skillHome: tmpdir(), persistence: { summary, store }, stream: request })
  const events = agent.subscribe(AbortSignal.timeout(3000))
  const initial = (await events.next()).value
  const meter = vi.spyOn(store, 'readModelUsage').mockImplementation(() => { throw new Error('Unconfirmed write') })
  try {
    await agent.submit({ modelId: 'deepseek-flash', clientMessageId: 'meter-error', text: 'Finish the task.' })
    let settled = false
    for await (const event of events) {
      if (event.type !== 'update' || event.update.change.type !== 'task' || event.update.change.running !== null) continue
      expect(event.update.run?.status).toBe('completed')
      expect(event.update.modelUsage).toBeUndefined()
      settled = true
      break
    }
    expect(settled).toBe(true)
    expect(meter).toHaveBeenCalled()
    expect((await agent.subscribe(AbortSignal.timeout(100)).next()).value).toMatchObject({
      type: 'snapshot', snapshot: { running: null, modelUsage: initial?.type === 'snapshot' ? initial.snapshot.modelUsage : undefined },
    })
  } finally { meter.mockRestore(); await events.return(undefined); await agent.close(); store.close() }
})

it('Feature 1 旧库只含任务时，从原任务恢复 DeepSeek High', async () => {
  const store = SessionStore.open(':memory:')
  try {
    store.save(summary.id, { summary, run, messages: [user] })
    const history = store.loadSession(summary.id)!
    expect(history.modelSelection).toBeUndefined()
    const agent = new AgentSession({ resolveDirectory: async () => '/tmp', persistence: { summary, store, history } })
    const controller = new AbortController()
    try {
      expect((await agent.subscribe(controller.signal).next()).value).toMatchObject({
        snapshot: { messages: [user], modelSelection: { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' } },
      })
    } finally { controller.abort(); await agent.close() }
  } finally { store.close() }
})

it('Feature 1 保存会话选择与默认值，失败时同时回滚', () => {
  const store = SessionStore.open(':memory:')
  const first = { provider: 'deepseek', modelId: 'deepseek-flash', reasoningEffort: 'high' } as const
  const next = { provider: 'moonshotai-cn', modelId: 'kimi-k2.6', reasoningEffort: 'off' } as const
  try {
    store.save(summary.id, { summary })
    store.saveModelSelection(first, summary.id)
    expect(store.getDefaultSelection()).toEqual(first)
    expect(store.loadSession(summary.id)?.modelSelection).toEqual(first)
    const exec = DatabaseSync.prototype.exec
    const reject = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
      if (sql === 'COMMIT') throw new Error('注入事务失败')
      exec.call(this, sql)
    })
    try { expect(() => store.saveModelSelection(next, summary.id)).toThrow(/未保存/) }
    finally { reject.mockRestore() }
    expect(store.getDefaultSelection()).toEqual(first)
    expect(store.loadSession(summary.id)?.modelSelection).toEqual(first)
    store.saveModelSelection(next, summary.id)
    expect(store.getDefaultSelection()).toEqual(next)
    expect(store.loadSession(summary.id)?.modelSelection).toEqual(next)
  } finally { store.close() }
})

it('重开会话恢复待发顺序、编辑文本和删除项的原始提交', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-pending-'))
  const path = join(directory, 'sessions.sqlite')
  const first = {
    input: { clientMessageId: 'first', text: '原始第一条', modelId: run.modelId },
    text: '原始第一条', status: 'queued' as const, acceptedSeq: 5,
  }
  const second = {
    input: { clientMessageId: 'second', text: '原始第二条', modelId: run.modelId },
    text: '原始第二条', status: 'queued' as const, acceptedSeq: 6,
  }
  const edit = { ...first, text: '编辑后第一条' }
  const deleted = { ...second, status: 'deleted' as const }
  try {
    const store = SessionStore.open(path)
    try {
      store.save(summary.id, { summary, pending: [first, second] })
      const bypass = { ...run, clientMessageId: first.input.clientMessageId, text: first.text }
      expect(() => store.save(summary.id, { run: bypass, messages: [{ ...user, clientMessageId: bypass.clientMessageId }] })).toThrow(/未保存/)
      expect(() => store.save(summary.id, { pending: [{ ...edit, input: { ...edit.input, text: edit.text } }] })).toThrow(/未保存/)
      store.save(summary.id, { pending: [deleted, edit] })
    } finally { store.close() }
    const reopened = SessionStore.open(path)
    try { expect(reopened.loadSession(summary.id)?.pending).toEqual([edit, deleted]) }
    finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('待发附件归原提交保留，领取时与每条正式消息的绑定一起保存', () => {
  const store = SessionStore.open(':memory:')
  const scope = { sessionId: summary.id }
  const uploadedAt = Date.now()
  const attachment = { id: 'held', name: 'held.txt', mediaType: 'text/plain' as const, size: 1 }
  const other = { ...attachment, id: 'other' }
  const queued = {
    input: { clientMessageId: run.clientMessageId, text: run.text, modelId: run.modelId, attachmentIds: [other.id] },
    text: run.text, status: 'queued' as const, acceptedSeq: 1, attachments: [other],
  }
  const steering = {
    ...queued, input: { ...queued.input, clientMessageId: 'steer', attachmentIds: [attachment.id] },
    status: 'steering' as const, acceptedSeq: 2, attachments: [attachment],
  }
  const preceding: ConversationMessage = {
    ...user, id: 'steering-user', clientMessageId: 'steer', runId: run.id, steering: true, attachments: [attachment],
  }
  const primary = { ...user, attachments: [other] }
  const cutoff = uploadedAt + 1
  const dispatch = {
    run, messages: [preceding, primary],
    pending: [{ ...queued, status: 'started' as const }, { ...steering, status: 'delivered' as const }],
    attachments: [
      { ids: [attachment.id], scope, cutoff, pendingId: steering.input.clientMessageId, messageId: preceding.id },
      { ids: [other.id], scope, cutoff, pendingId: queued.input.clientMessageId, messageId: primary.id },
    ],
  }
  try {
    store.save(summary.id, { summary })
    store.registerAttachment({ ...attachment, scope, uploadedAt })
    store.registerAttachment({ ...other, scope, uploadedAt })
    store.save(summary.id, { pending: [queued, steering] })
    expect(store.expiredAttachments(cutoff)).toEqual([])
    expect(store.pendingAttachment(attachment.id, scope, uploadedAt - 1)).toBeUndefined()
    expect(store.pendingAttachment(attachment.id, scope, cutoff, steering.input.clientMessageId)).toEqual(attachment)
    expect(() => store.save(summary.id, { ...dispatch, attachments: [
      dispatch.attachments[0]!, { ...dispatch.attachments[1]!, pendingId: steering.input.clientMessageId },
    ] })).toThrow(/未保存/)
    expect(store.sentAttachment(attachment.id)).toBeUndefined()
    expect(store.loadSession(summary.id)).toMatchObject({ runs: [], messages: [], pending: [queued, steering] })
    store.save(summary.id, dispatch)
    expect(store.loadSession(summary.id)).toMatchObject({ runs: [run], messages: [preceding, primary], pending: dispatch.pending })
    expect(store.sentAttachment(attachment.id)).toEqual({ ...attachment, workspaceId: summary.workspaceId })
    expect(store.sentAttachment(other.id)).toEqual({ ...other, workspaceId: summary.workspaceId })
  } finally { store.close() }
})

it('拒绝用其他会话或其他待发项的附件，删除待发项后允许清理附件', () => {
  const store = SessionStore.open(':memory:')
  const scope = { sessionId: summary.id }
  const foreignScope = { sessionId: 'other-session' }
  const uploadedAt = Date.now()
  const attachment = { id: 'owned', name: 'owned.txt', mediaType: 'text/plain' as const, size: 1 }
  const foreign = { ...attachment, id: 'foreign' }
  const first = {
    input: { clientMessageId: 'first', text: '第一条', modelId: run.modelId, attachmentIds: [attachment.id] },
    text: '第一条', status: 'queued' as const, acceptedSeq: 2,
  }
  try {
    store.save(summary.id, { summary })
    store.registerAttachment({ ...attachment, scope, uploadedAt })
    store.registerAttachment({ ...foreign, scope: foreignScope, uploadedAt })
    expect(store.queuedAttachment(attachment.id)).toBeUndefined()
    expect(() => store.save(summary.id, { pending: [{ ...first, input: { ...first.input, attachmentIds: [foreign.id] } }] })).toThrow(/未保存/)
    store.save(summary.id, { pending: [first] })
    expect(store.queuedAttachment(attachment.id)).toEqual({ ...attachment, workspaceId: summary.workspaceId })
    expect(() => store.save(summary.id, { pending: [{ ...first, input: { ...first.input, clientMessageId: 'second' } }] })).toThrow(/未保存/)
    store.forgetExpiredAttachment(attachment.id, uploadedAt + 1)
    expect(store.hasAttachment(attachment.id)).toBe(true)
    store.save(summary.id, { pending: [{ ...first, status: 'deleted' }] })
    expect(store.queuedAttachment(attachment.id)).toBeUndefined()
    expect(store.expiredAttachments(uploadedAt + 1)).toContain(attachment.id)
    store.forgetExpiredAttachment(attachment.id, uploadedAt + 1)
    expect(store.hasAttachment(attachment.id)).toBe(false)
  } finally { store.close() }
})

const ask: ConversationMessage = {
  id: 'ask', message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
    timestamp: 2, stopReason: 'toolUse', content: [
      { type: 'toolCall', name: 'ask_user_question', id: 'question-call', arguments: { questions: [{ id: 'q1', question: '保留旧接口？' }] } },
      { type: 'toolCall', name: 'read', id: 'read-call', arguments: { path: 'note.txt' } },
    ] },
}
const timedOutResult: ConversationMessage = {
  id: 'ask-result', toolCall: { assistantMessageId: ask.id, contentIndex: 0 },
  message: { role: 'toolResult', toolCallId: 'question-call', toolName: 'ask_user_question', isError: false,
    timestamp: 3, content: [{ type: 'text', text: '{"pending":true}' }] },
}
const readResult: ConversationMessage = {
  id: 'read-result', toolCall: { assistantMessageId: ask.id, contentIndex: 1 },
  message: { role: 'toolResult', toolCallId: 'read-call', toolName: 'read', isError: false,
    timestamp: 4, content: [{ type: 'text', text: '读到的内容' }] },
}

it('重开会话恢复超时问题及其原工具结果，插话保留在工具批次之后', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'agent-store-questions-'))
  const path = join(directory, 'sessions.sqlite')
  const question = {
    id: 'question-id', runId: run.id, assistantMessageId: ask.id, toolCallId: 'question-call',
    status: 'timed-out' as const, deadlineAt: 3, questions: [{ id: 'q1', question: '保留旧接口？' }],
  }
  const steering: ConversationMessage = {
    id: 'steer', clientMessageId: 'steering', runId: run.id, steering: true,
    message: { role: 'user', content: '保留旧接口', timestamp: 5 },
  }
  try {
    const store = SessionStore.open(path)
    try {
      const waiting = { ...question, status: 'waiting' as const }
      store.save(summary.id, { summary, run, messages: [user, ask], questions: [waiting] })
      expect(store.loadSession(summary.id)?.questions).toEqual([waiting])
      store.save(summary.id, { runId: run.id, messages: [timedOutResult], questions: [question] })
      store.save(summary.id, { runId: run.id, messages: [readResult, steering] })
    } finally { store.close() }
    const reopened = SessionStore.open(path)
    try {
      expect(reopened.loadSession(summary.id)).toMatchObject({
        messages: [user, ask, timedOutResult, readResult, steering], questions: [question],
      })
    } finally { reopened.close() }
  } finally { await rm(directory, { recursive: true, force: true }) }
})

it('有未回填的工具调用时拒绝把后续插话当成完整历史', () => {
  const store = SessionStore.open(':memory:')
  const steering: ConversationMessage = {
    ...user, id: 'steer', clientMessageId: 'steering', runId: run.id, steering: true,
  }
  try {
    store.save(summary.id, { summary, run, messages: [user, ask, timedOutResult, steering] })
    expect(() => store.loadSession(summary.id)).toThrow('无法读取完整会话历史')
  } finally { store.close() }
})
