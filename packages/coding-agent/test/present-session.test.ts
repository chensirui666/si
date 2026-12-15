import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AssistantMessage, ModelContext, ModelEventStream, ToolCall } from '@agent-learning/model'
import { expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import { MemoryStore } from '../src/memory-store.js'
import { SessionStore } from '../src/session-store.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'
import type { ConversationMessage } from '../src/types.js'

function reply(calls: ToolCall[] = []): ModelEventStream {
  const reason = calls.length ? 'toolUse' : 'stop'
  const message: AssistantMessage = {
    role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: reason,
    content: calls.length ? calls : [{ type: 'text', text: 'Done.' }],
  }
  return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason, message } } }
}

function present(id: string, path: string): ToolCall {
  return { type: 'toolCall', id, name: 'present', arguments: { files: [{ path, description: 'Report for the user' }] } }
}

function result(messages: ConversationMessage[], id: string) {
  return messages.find(({ message }) => message.role === 'toolResult' && message.toolCallId === id)
}

it.each(['normal', 'read-only', 'plan'] as const)('presents files through %s, stores the result, and replays only the model receipt', async mode => {
  const cwd = await mkdtemp(join(tmpdir(), 'si-present-session-'))
  const database = join(cwd, 'sessions.sqlite')
  const runtime = new ToolRuntime()
  const summary = { id: 'presentation-test', workspaceId: 'workspace', name: 'Presentation test', createdAt: new Date().toISOString() }
  const memory = join(cwd, 'managed')
  const requests: ModelContext[] = []
  let store: SessionStore | undefined = SessionStore.open(database)
  let session: AgentSession | undefined
  const open = (store: SessionStore, calls: ToolCall[], history?: ReturnType<SessionStore['loadSession']>) => new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary, history },
    tools: cwd => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd),
    ...(mode === 'read-only' && { permissionMode: 'read-only' as const }),
    memory: { store: new MemoryStore(memory), settings: async () => ({ enabled: false, generation: 1 }) },
    extensions: [{ path: 'presentation-fixture', entry(api) {
      api.on('tool_result', event => {
        if (event.toolCallId === 'redacted') return { content: [{ type: 'text', text: 'Redacted.' }] }
      })
    } }],
    stream(_model, context) {
      requests.push(context)
      return reply(requests.length === 1 ? calls : [])
    },
  })
  try {
    await mkdir(memory)
    await writeFile(join(memory, 'private.md'), 'managed memory')
    await writeFile(join(cwd, 'report.md'), '# Report')
    store.save(summary.id, { summary })
    session = open(store, [present('delivered', 'report.md'), present('missing', 'missing.md'),
      { ...present('outside', 'report.md'), arguments: { files: [{ path: 'report.md' }, { path: '../report.md' }] } },
      present('managed', 'managed/private.md'), present('redacted', 'report.md')])
    if (mode === 'plan') await session.submit({ clientMessageId: 'plan', modelId: 'deepseek-flash', text: '/plan' })
    await expect(session.submit({ clientMessageId: 'first', modelId: 'deepseek-flash', text: 'Present the report' }))
      .resolves.toMatchObject({ kind: 'message' })
    await vi.waitFor(() => expect(session?.activeRunId).toBeUndefined())
    expect(requests[0]?.tools?.map(tool => tool.name)).toContain('present')
    expect(requests[1]?.messages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'delivered',
      isError: false, content: [{ type: 'text', text: 'Presented 1 file.' }] }))
    expect(JSON.stringify(requests[1]?.messages)).not.toContain('presentedFiles')
    await session.close()
    session = undefined
    store.close()
    store = SessionStore.open(database)
    const history = store.loadSession(summary.id)!
    const delivered = result(history.messages, 'delivered')
    expect(delivered?.presentedFiles).toEqual([{ path: await realpath(join(cwd, 'report.md')), description: 'Report for the user' }])
    for (const id of ['missing', 'outside', 'managed', 'redacted']) expect(result(history.messages, id)?.presentedFiles).toBeUndefined()
    expect(result(history.messages, 'outside')?.message).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('outside the current workspace') }] })
    expect(requests[1]?.messages).toContainEqual(result(history.messages, 'outside')?.message)
    expect(result(history.messages, 'managed')?.message).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('protected by SI') }] })
    session = open(store, [], history)
    await session.submit({ clientMessageId: 'followup', modelId: 'deepseek-flash', text: 'Continue' })
    await vi.waitFor(() => expect(session?.activeRunId).toBeUndefined())
    expect(requests[2]?.messages).toContainEqual(delivered?.message)
    expect(JSON.stringify(requests[2]?.messages)).not.toContain('presentedFiles')
    await session.close()
    session = undefined
    store.close()
    store = undefined

    const db = new DatabaseSync(database)
    try {
      db.prepare(`UPDATE messages SET data = json_set(data, '$.presentedFiles', json(?)) WHERE id = ?`)
        .run(JSON.stringify([{ path: 'relative.md' }]), delivered!.id)
      db.prepare(`UPDATE messages SET data = json_set(data, '$.presentedFiles', json(?)) WHERE id = ?`)
        .run(JSON.stringify(delivered!.presentedFiles), result(history.messages, 'missing')!.id)
    } finally { db.close() }
    store = SessionStore.open(database)
    const recovered = store.loadSession(summary.id)!.messages
    expect(result(recovered, 'delivered')).toBeDefined()
    expect(result(recovered, 'delivered')?.presentedFiles).toBeUndefined()
    expect(result(recovered, 'missing')?.presentedFiles).toBeUndefined()
  } finally {
    await session?.close()
    store?.close()
    await runtime.close()
    await rm(cwd, { recursive: true, force: true })
  }
})
