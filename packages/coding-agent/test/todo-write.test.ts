import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, JsonObject, ModelContext, ModelEventStream } from '@agent-learning/model'
import { Type } from 'typebox'
import { expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import { SessionStore, SessionWriteError } from '../src/session-store.js'
import type { ConversationSnapshot } from '../src/types.js'

const openTodos = [{ content: 'Verify the release notes', status: 'in_progress' }]
const doneTodos = [{ content: 'Verify the release notes', status: 'completed' }]
const reminder = 'Current task checklist:'
const text = (value: string, stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({
  role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
  content: [{ type: 'text', text: value }], stopReason, timestamp: Date.now(),
})
const call = (id: string, name: string, args: JsonObject = {}): AssistantMessage => ({
  ...text('', 'toolUse'), content: [{ type: 'toolCall', id, name, arguments: args }],
})
const write = (id: string, todos: JsonObject[]) => call(id, 'todo_write', { todos })
const input = (id: string) => ({ clientMessageId: id, modelId: 'deepseek-flash', text: id })

type Options = Pick<ConstructorParameters<typeof AgentSession>[0], 'compaction' | 'permissionMode'>
async function fixture(run: (context: Awaited<ReturnType<typeof setup>>) => Promise<void>, options?: Options) {
  const context = await setup(options)
  try { await run(context) }
  finally { await context.close() }
}

async function setup(options?: Options) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-todo-'))
  const summary = { id: 'todo-chat', workspaceId: 'work', name: 'Todo chat', createdAt: new Date().toISOString() }
  const store = SessionStore.open(join(cwd, 'sessions.sqlite'))
  store.save(summary.id, { summary })
  const requests: { context: ModelContext; reply(message: AssistantMessage): void }[] = []
  const session = new AgentSession({
    ...options, persistence: { store, summary }, resolveDirectory: async () => cwd, skillHome: cwd,
    tools: () => [{
      name: 'read', description: 'Read a large result', parameters: Type.Object({}),
      execute: async () => 'result '.repeat(4500),
    }],
    stream(_model, context, options): ModelEventStream {
      const signal = options?.signal
      const result = new Promise<AssistantMessage>(resolve => {
        const abort = () => reply(text('Cancelled', 'aborted'))
        const reply = (message: AssistantMessage) => { signal?.removeEventListener('abort', abort); resolve(message) }
        requests.push({ context, reply })
        if (signal?.aborted) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
      return { result: () => result, async *[Symbol.asyncIterator]() {
        const message = await result
        if (message.stopReason === 'aborted' || message.stopReason === 'error') {
          yield { type: 'error', reason: message.stopReason, error: message }
        } else yield { type: 'done', reason: message.stopReason as 'stop' | 'toolUse' | 'length', message }
      } }
    },
  })
  const snapshot = async (): Promise<ConversationSnapshot> => {
    const controller = new AbortController()
    try {
      const { value } = await session.subscribe(controller.signal).next()
      if (value?.type !== 'snapshot') throw new Error('Missing snapshot')
      return value.snapshot
    } finally { controller.abort() }
  }
  const history = () => store.loadSession(summary.id)!
  const request = (index: number) => vi.waitFor(() => {
    expect(index).toBeLessThan(requests.length)
    return requests[index]
  })
  const savedTodos = () => history().messages.filter(entry => entry.message.role === 'toolResult'
    && entry.message.toolName === 'todo_write')
  return {
    session, store, history, request, requests, savedTodos, snapshot,
    reply: async (index: number, message: AssistantMessage) => (await request(index)).reply(message),
    idle: () => vi.waitFor(async () => expect((await snapshot()).running).toBeNull()),
    async close() {
      await session.close()
      store.close()
      await rm(cwd, { recursive: true, force: true })
    },
  }
}

it('saves a whole validated list with each successful receipt and supports clearing', async () => {
  await fixture(async ({ session, request, requests, reply, idle, savedTodos }) => {
    const updated = [...doneTodos, { content: 'Publish the notes', status: 'in_progress' }]
    await session.submit(input('release'))
    expect((await request(0)).context.tools).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'todo_write' })]))
    await reply(0, write('create', openTodos))
    await reply(1, write('replace', updated))
    await reply(2, write('invalid', [{ content: 'Publish the notes', status: 'finished' }]))
    await request(3)
    expect(savedTodos()).toMatchObject([
      { todoList: openTodos, message: { isError: false, content: [{ text: 'Checklist updated: 0/1 completed.' }] } },
      { todoList: updated, message: { isError: false, content: [{ text: 'Checklist updated: 1/2 completed.' }] } },
      { message: { isError: true } },
    ])
    expect(savedTodos()[2]).not.toHaveProperty('todoList')
    await reply(3, write('clear', []))
    await reply(4, text('Cleared'))
    await idle()
    expect(savedTodos().at(-1)).toMatchObject({ todoList: [], message: { isError: false } })
    expect(requests).toHaveLength(5)
  })
})

it('delivers steering first and reminds once using the last successful list', async () => {
  await fixture(async ({ session, snapshot, request, requests, reply, idle, history }) => {
    await session.submit(input('release'))
    await reply(0, write('create', openTodos))
    await reply(1, write('invalid', [{ content: 'Wrong item', status: 'invalid' }]))
    await request(2)
    expect(await session.submit({ ...input('Keep the old API in the notes'), mode: 'steer' })).toMatchObject({ kind: 'steering' })
    await reply(2, text('Draft is ready'))
    expect((await request(3)).context.messages.at(-1)?.content).toBe('Keep the old API in the notes')
    await reply(3, text('I included the old API'))
    const check = (await request(4)).context.messages.at(-1)?.content
    expect(check).toEqual(expect.stringContaining(reminder))
    expect(check).toEqual(expect.stringContaining(JSON.stringify(openTodos)))
    expect((await snapshot()).running).toMatchObject({ kind: 'task' })
    await reply(4, write('still-open', openTodos))
    expect(JSON.stringify((await request(5)).context.messages)).not.toContain(reminder)
    await reply(5, text('Verification is blocked by the missing interface definition.'))
    await idle()
    expect(requests).toHaveLength(6)
    expect(history().runs).toMatchObject([{ status: 'completed' }])
    expect(JSON.stringify(history().messages)).not.toContain(reminder)
  })
})

it.each(['unused', 'completed', 'truncated', 'failed', 'aborted'] as const)('settles without reminding when %s', async mode => {
  await fixture(async ({ session, request, requests, reply, idle, savedTodos }) => {
    const accepted = await session.submit(input(mode))
    if (accepted.kind !== 'message') throw new Error('Expected accepted task')
    const index = mode === 'unused' ? 0 : 1
    if (index) await reply(0, write('create', mode === 'completed' ? doneTodos : openTodos))
    if (mode === 'aborted') {
      await request(index)
      await session.abort(accepted.userMessageId)
    } else await reply(index, text('Result', mode === 'failed' ? 'error' : mode === 'truncated' ? 'length' : 'stop'))
    await idle()
    expect(requests).toHaveLength(index + 1)
    if (index) expect(savedTodos()[0].todoList).toEqual(mode === 'completed' ? doneTodos : openTodos)
  })
})

it('keeps the prior receipt if saving the replacement fails', async () => {
  await fixture(async ({ session, store, request, requests, reply, idle, savedTodos, snapshot }) => {
    await session.submit(input('release'))
    await reply(0, write('create', openTodos))
    await request(1)
    const save = store.save.bind(store)
    vi.spyOn(store, 'save').mockImplementation((id, data) => {
      if (data.messages?.some(entry => entry.message.role === 'toolResult' && entry.message.toolCallId === 'replace')) {
        throw new SessionWriteError('write-failed')
      }
      return save(id, data)
    })
    await reply(1, write('replace', doneTodos))
    await idle()
    expect(requests).toHaveLength(2)
    expect(savedTodos()).toMatchObject([{ todoList: openTodos }])
    expect((await snapshot()).messages.filter(entry => entry.todoList)).toMatchObject([{ todoList: openTodos }])
  })
})

it('reads the saved list once at settlement after compaction omits the original calls', async () => {
  await fixture(async ({ session, request, reply, idle, snapshot }) => {
    await session.submit(input('Prepare release notes'))
    await reply(0, write('create', openTodos))
    await reply(1, call('read-spec', 'read'))
    expect((await request(2)).context.tools).toBeUndefined()
    await reply(2, text('Release notes task is underway.'))
    const regular = (await request(3)).context
    expect(JSON.stringify(regular.messages)).not.toContain('Verify the release notes')
    expect(JSON.stringify(regular.messages)).toContain('Release notes task is underway.')
    await reply(3, text('Draft is ready'))
    const check = (await request(4)).context.messages.at(-1)?.content
    expect(check).toEqual(expect.stringContaining(JSON.stringify(openTodos)))
    await reply(4, text('Verification is still blocked.'))
    await idle()
    expect((await snapshot()).compactions).toContainEqual(expect.objectContaining({ status: 'success' }))
  }, { compaction: { triggerTokens: 5000, keepRecentTokens: 50 } })
})

it.each(['read-only', 'plan'] as const)('does not offer the tool in %s mode', async mode => {
  await fixture(async ({ session, request, reply, idle }) => {
    await session.submit(input(mode === 'plan' ? '/plan Update the notes' : 'Read the notes'))
    expect((await request(0)).context.tools?.map(tool => tool.name)).not.toContain('todo_write')
    await reply(0, text('Result'))
    await idle()
  }, mode === 'read-only' ? { permissionMode: mode } : undefined)
})
