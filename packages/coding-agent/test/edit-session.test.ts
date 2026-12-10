import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { AssistantMessage, JsonObject, ModelContext, ToolResultMessage } from '@agent-learning/model'
import { afterEach, expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import type { ExtensionEvents } from '../src/extensions/runtime.js'
import { MemoryStore } from '../src/memory-store.js'
import { SessionStore } from '../src/session-store.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'

const cleanup: (() => Promise<void>)[] = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function setup(calls: AssistantMessage['content'], hook?: (event: ExtensionEvents['tool_call']) => { block: true; reason: string } | void, protectResults = false) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-edit-session-'))
  const store = SessionStore.open(':memory:')
  const runtime = new ToolRuntime()
  const summary = { id: 'edit-session', workspaceId: 'workspace', name: 'Edit test', createdAt: new Date().toISOString() }
  store.save(summary.id, { summary })
  const requests: ModelContext[] = []
  let readCalls: AssistantMessage['content'] = []
  const tools = () => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd)
  const session = new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary },
    tools,
    ...(protectResults && { memory: { store: new MemoryStore(join(cwd, 'managed')), settings: async () => ({ enabled: false, generation: 1 }) } }),
    ...((hook || protectResults) && { extensions: [{ path: 'edit-hook', entry(api) {
      api.on('tool_call', event => { if (event.toolName === 'edit') return hook?.(event) })
      if (protectResults) api.on('tool_result', event => {
        if (event.toolCallId === 'redact') return { content: [{ type: 'text', text: '[redacted]' }] }
      })
    } }] }),
    stream(model, context) {
      requests.push(context)
      const next = (readCalls.length ? [readCalls, calls] : [calls])[requests.length - 1]
      const reason = next ? 'toolUse' : 'stop'
      const message: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: reason,
        content: next ?? [{ type: 'text', text: 'done' }],
      }
      return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason, message } } }
    },
  })
  cleanup.push(async () => {
    await session.close()
    await runtime.close()
    store.close()
    await rm(cwd, { recursive: true, force: true })
  })
  return {
    cwd, tools,
    async run(paths: string[] = []) {
      readCalls = paths.map((path, index) => ({ type: 'toolCall', id: `setup-read-${index}`, name: 'read', arguments: { path } }))
      expect(await session.submit({ clientMessageId: 'first', modelId: 'deepseek-flash', text: 'Edit the fixtures' }))
        .toMatchObject({ kind: 'message' })
      await vi.waitFor(() => expect(session.activeRunId).toBeUndefined(), { timeout: 4000 })
      expect(requests).toHaveLength(readCalls.length ? 3 : 2)
      const results = requests.at(-1)!.messages.filter(message => message.role === 'toolResult' && !message.toolCallId.startsWith('setup-read-'))
      return { history: store.loadSession(summary.id)!, results }
    },
  }
}

const edit = { oldText: 'before', newText: 'after' }
const call = (id: string, args: JsonObject): AssistantMessage['content'][number] =>
  ({ type: 'toolCall', id, name: 'edit', arguments: { path: id + '.txt', ...args } })
const resultText = (result: ToolResultMessage) =>
  result.content.map(block => block.type === 'text' ? block.text : '').join('\n')

it('prepares edit arguments before extensions and pairs the results with their original calls', async () => {
  const calls = [
    call('json', { edits: JSON.stringify([edit]) }),
    call('object', { edits: edit }),
    call('legacy', edit),
    call('conflict', { edits: [edit], ...edit }),
    call('bad-field', { edits: { ...edit, oldText: 17 } }),
    call('bad-switch', { edits: [{ ...edit, replaceAll: 'true' }] }),
    call('blocked', { edits: edit }),
    call('redirect', { edits: edit }),
    call('bad-rewrite', { edits: edit }),
  ]
  const seen: { id: string; args: JsonObject }[] = []
  const { cwd, run } = await setup(calls, event => {
    seen.push({ id: event.toolCallId, args: structuredClone(event.input) })
    if (event.toolCallId === 'blocked') return { block: true, reason: 'path protected by extension' }
    if (event.toolCallId === 'redirect') event.input.path = 'actual.txt'
    if (event.toolCallId === 'bad-rewrite') event.input.edits = [{ ...edit, newText: 42 }]
  })
  const names = ['json', 'object', 'legacy', 'conflict', 'bad-field', 'bad-switch', 'blocked', 'redirect', 'bad-rewrite', 'actual']
  await Promise.all(names.map(name => writeFile(join(cwd, name + '.txt'), 'before\n')))
  const { history, results } = await run(names.map(name => name + '.txt'))

  expect(Object.fromEntries(seen.map(({ id, args }) => [id, args]))).toEqual(
    Object.fromEntries(['json', 'object', 'legacy', 'blocked', 'redirect', 'bad-rewrite'].map(id =>
      [id, { path: id + '.txt', edits: [edit] }])),
  )
  expect(history.messages.find(entry => entry.message.role === 'assistant' &&
    entry.message.content.some(block => block.type === 'toolCall' && block.id === 'json'))?.message).toMatchObject({ content: calls })
  expect(results.map(result => result.toolCallId)).toEqual(names.slice(0, -1))
  expect(results.map(result => result.isError)).toEqual([false, false, false, true, true, true, true, false, true])
  expect(resultText(results[3])).toContain('Conflicting')
  expect(resultText(results[4])).toContain('do not match the schema')
  expect(resultText(results[5])).toContain('do not match the schema')
  expect(resultText(results[6])).toBe('path protected by extension')
  expect(resultText(results[7])).toContain('Actual tool arguments')
  expect(resultText(results[7])).toContain('actual.txt')
  expect(resultText(results[8])).toContain('An extension blocked')
  for (const [index, result] of results.entries()) {
    const record = history.messages.find(entry => entry.message.role === 'toolResult' && entry.message.toolCallId === result.toolCallId)
    expect(record?.toolCall?.contentIndex).toBe(index)
    if (result.isError) {
      expect(record?.toolCall?.actualArguments).toBeUndefined()
      expect(record?.fileOperation).toBeUndefined()
      expect(record?.fileChange).toBeUndefined()
    } else {
      const file = result.toolCallId === 'redirect' ? 'actual.txt' : result.toolCallId + '.txt'
      expect(record?.toolCall?.actualArguments).toEqual({ path: file, edits: [edit] })
      expect(record?.fileOperation).toEqual({ kind: 'modified', path: join(cwd, file) })
      expect(record?.fileChange).toMatchObject({ operation: 'edit', displayPath: file, added: 1, removed: 1 })
      if (result.toolCallId !== 'redirect') expect(resultText(result)).not.toContain('Actual tool arguments')
    }
  }
  for (const name of names) {
    const changed = ['json', 'object', 'legacy', 'actual'].includes(name)
    expect(await readFile(join(cwd, name + '.txt'))).toEqual(Buffer.from(changed ? 'after\n' : 'before\n'))
  }
})

it('uses the edit declaration after argument preparation in a session without extensions', async () => {
  const calls = [call('array-json', { edits: JSON.stringify([edit]) }), call('object-json', { edits: JSON.stringify(edit) })]
  const { cwd, run } = await setup(calls)
  await writeFile(join(cwd, 'array-json.txt'), 'before')
  await writeFile(join(cwd, 'object-json.txt'), 'before')
  const { results } = await run(['array-json.txt', 'object-json.txt'])

  expect(results).toMatchObject([{ toolCallId: 'array-json', isError: false }, { toolCallId: 'object-json', isError: true }])
  expect(resultText(results[1])).toContain('do not match the schema')
  expect(await readFile(join(cwd, 'array-json.txt'))).toEqual(Buffer.from('after'))
  expect(await readFile(join(cwd, 'object-json.txt'))).toEqual(Buffer.from('before'))
})

it('rejects top-level replaceAll in model arguments and extension rewrites before editing files', async () => {
  const calls = [
    call('legacy-switch', { ...edit, replaceAll: true }),
    call('array-switch', { edits: [edit], replaceAll: false }),
    call('rewritten-switch', { edits: [edit] }),
  ]
  const { cwd, run } = await setup(calls, event => {
    if (event.toolCallId === 'rewritten-switch') event.input.replaceAll = true
  })
  const original = Buffer.from('before')
  const files = ['legacy-switch.txt', 'array-switch.txt', 'rewritten-switch.txt'].map(name => join(cwd, name))
  await Promise.all(files.map(file => writeFile(file, original)))
  const { results } = await run()

  expect(await Promise.all(files.map(file => readFile(file)))).toEqual([original, original, original])
  expect(results).toMatchObject([
    { toolCallId: 'legacy-switch', isError: true },
    { toolCallId: 'array-switch', isError: true },
    { toolCallId: 'rewritten-switch', isError: true },
  ])
  expect(resultText(results[0])).toContain('edits[].replaceAll')
  expect(resultText(results[1])).toContain('edits[].replaceAll')
  expect(resultText(results[2])).toContain('An extension blocked')
})

it('rejects top-level replaceAll when the edit binding is executed directly', async () => {
  const { cwd, tools } = await setup([])
  const editTool = tools().find(tool => tool.name === 'edit')!
  const path = join(cwd, 'direct.txt')
  const original = Buffer.from('before')
  const recordDetails = vi.fn()
  await writeFile(path, original)
  await expect(editTool.execute({ path, edits: [edit], replaceAll: true }, {
    signal: new AbortController().signal, toolCallId: 'direct', contentIndex: 0, recordDetails,
  })).rejects.toThrow('do not match the schema')
  expect(await readFile(path)).toEqual(original)
  expect(recordDetails).not.toHaveBeenCalled()
})

it('prepares Code Mode edit arguments and uses the child ID for execution and denial', async () => {
  const calls: AssistantMessage['content'] = [{
    type: 'toolCall', id: 'program', name: 'codemode', arguments: { code: `
      const updated = await tools.edit({ path: 'updated.txt', edits: { oldText: 'before', newText: 'after' } });
      try {
        await tools.edit({ path: 'protected.txt', oldText: 'before', newText: 'after' });
      } catch (error) { return { updated, denied: error.message }; }
    ` },
  }]
  const seen: { id: string; args: JsonObject }[] = []
  const { cwd, run } = await setup(calls, event => {
    if (event.toolName !== 'edit') return
    seen.push({ id: event.toolCallId, args: event.input })
    if (event.input.path === 'protected.txt') return { block: true, reason: 'protected edit' }
  })
  await writeFile(join(cwd, 'updated.txt'), 'before')
  await writeFile(join(cwd, 'protected.txt'), 'before')
  const { history, results } = await run(['updated.txt', 'protected.txt'])

  expect(seen).toEqual([
    { id: 'program/1', args: { path: 'updated.txt', edits: [edit] } },
    { id: 'program/2', args: { path: 'protected.txt', edits: [edit] } },
  ])
  expect(history.nestedToolCalls).toMatchObject([
    { id: 'program/1', name: 'edit', status: 'succeeded', argumentsPreview: seen[0].args,
      fileOperation: { kind: 'modified', path: join(cwd, 'updated.txt') } },
    { id: 'program/2', name: 'edit', status: 'not-executed', argumentsPreview: seen[1].args, resultPreview: 'protected edit' },
  ])
  expect(results).toMatchObject([{ toolCallId: 'program', isError: false }])
  const returned = JSON.parse(resultText(results[0]))
  expect(returned).toMatchObject({ updated: expect.stringContaining('Replacements: 1'), denied: 'protected edit' })
  expect(returned.updated).not.toContain('Actual tool arguments')
  expect(await readFile(join(cwd, 'updated.txt'))).toEqual(Buffer.from('after'))
  expect(await readFile(join(cwd, 'protected.txt'))).toEqual(Buffer.from('before'))
})

it('omits managed-memory and extension-rewritten diffs from stored messages', async () => {
  const write = (id: string, path: string): AssistantMessage['content'][number] =>
    ({ type: 'toolCall', id, name: 'write', arguments: { path, content: 'private body' } })
  const { cwd, run } = await setup([write('memory', 'alias/new.md'), write('redact', 'hidden.txt'), write('normal', 'visible.txt')], undefined, true)
  await mkdir(join(cwd, 'managed'))
  await symlink(join(cwd, 'managed'), join(cwd, 'alias'))
  const { history, results } = await run()
  expect(results.map(result => [result.toolCallId, result.isError])).toEqual([['memory', false], ['redact', false], ['normal', false]])
  expect(resultText(results[1]!)).toBe('[redacted]')
  expect(await readFile(join(cwd, 'managed', 'new.md'), 'utf8')).toBe('private body')
  const writes = history.messages.filter(entry => entry.message.role === 'toolResult')
  expect(writes).toHaveLength(3)
  expect(writes[0]).not.toHaveProperty('fileChange')
  expect(writes[1]).not.toHaveProperty('fileChange')
  expect(writes[2]?.fileChange).toMatchObject({ operation: 'create', added: 1, removed: 0 })
})

it('uses the same grouping key when a file is created and then edited through an alias', async () => {
  const calls: AssistantMessage['content'] = [
    { type: 'toolCall', id: 'create', name: 'write', arguments: { path: './target.txt', content: 'before\n' } },
    call('edit', { path: 'alias.txt', edits: [edit] }),
  ]
  const { cwd, run } = await setup(calls)
  await symlink(join(cwd, 'target.txt'), join(cwd, 'alias.txt'))
  const { history } = await run()
  const [created, edited] = history.messages.flatMap(entry => entry.fileChange ?? [])
  expect(created).toMatchObject({ operation: 'create', displayPath: 'target.txt', added: 1, removed: 0 })
  expect(edited).toMatchObject({ operation: 'edit', displayPath: 'target.txt', key: created?.key, added: 1, removed: 1 })
})

it('keeps the successful edit when another parallel tool is interrupted', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'edit-parallel-abort-'))
  await writeFile(join(cwd, 'note.txt'), 'before\n')
  const store = SessionStore.open(':memory:')
  const runtime = new ToolRuntime()
  const summary = { id: 'edit-parallel-abort', workspaceId: 'workspace', name: 'Parallel edit', createdAt: new Date().toISOString() }
  store.save(summary.id, { summary })
  let searchStarted = false
  let editFinished = false
  const session = new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary },
    tools: () => createTools(runtime, {
      web_search: async (_args, { signal }) => {
        searchStarted = true
        if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }))
        signal.throwIfAborted()
        return ''
      },
      web_fetch: async () => '',
    }, cwd),
    extensions: [{ path: 'observe-edit', entry(api) {
      api.on('tool_execution_end', event => { if (event.toolCallId === 'edit' && !event.isError) editFinished = true })
    } }],
    stream(model) {
      const message: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: 'toolUse',
        content: [
          { type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'note.txt' } },
          call('edit', { path: 'note.txt', edits: [edit] }),
          { type: 'toolCall', id: 'search', name: 'web_search', arguments: { query: 'Hold this tool open' } },
        ],
      }
      return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'toolUse', message } } }
    },
  })
  cleanup.push(async () => { await session.close(); await runtime.close(); store.close(); await rm(cwd, { recursive: true, force: true }) })
  const receipt = await session.submit({ clientMessageId: 'parallel', modelId: 'deepseek-flash', text: 'Edit the file and search' })
  if (receipt.kind !== 'message') throw new Error('Expected a running task')
  await vi.waitFor(() => expect(searchStarted && editFinished).toBe(true))
  expect(await session.abort(receipt.userMessageId)).toBe(true)
  expect(await readFile(join(cwd, 'note.txt'), 'utf8')).toBe('after\n')
  const results = store.loadSession(summary.id)!.messages.filter(entry => entry.message.role === 'toolResult')
  expect(results).toMatchObject([
    { message: { toolCallId: 'read', isError: false } },
    { message: { toolCallId: 'edit', isError: false }, fileChange: { operation: 'edit', added: 1, removed: 1 } },
    { message: { toolCallId: 'search', isError: true }, toolErrorCode: 'interrupted' },
  ])
  expect(results[2]).not.toHaveProperty('fileChange')
})

it('restores file changes from SQLite while building clean requests and tolerating a damaged sidecar', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'file-change-history-'))
  cleanup.push(() => rm(cwd, { recursive: true, force: true }))
  await writeFile(join(cwd, 'note.txt'), 'read preview\ncomparison-only marker\nbefore\n')
  const databasePath = join(cwd, 'sessions.sqlite')
  const summary = { id: 'file-change-history', workspaceId: 'workspace', name: 'File change history', createdAt: new Date().toISOString() }
  const runtime = new ToolRuntime()
  cleanup.push(() => runtime.close())
  const requests: ModelContext[] = []
  const open = () => {
    const store = SessionStore.open(databasePath)
    const history = store.loadSession(summary.id)
    if (!history) store.save(summary.id, { summary })
    const session = new AgentSession({
      resolveDirectory: async () => cwd, skillHome: cwd, persistence: { store, summary, history },
      tools: () => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd),
      compaction: { triggerTokens: 100_000, keepRecentTokens: 30 },
      stream(model, context) {
        const round = requests.push(context)
        const content: AssistantMessage['content'] = round === 1
          ? [{ type: 'toolCall', id: 'read', name: 'read', arguments: { path: 'note.txt', limit: 1 } }, call('edit', { path: 'note.txt', edits: [edit] })]
          : [{ type: 'text', text: round === 3 ? 'Completed the edit. '.repeat(80) : 'The requested edit is complete.' }]
        const reason = round === 1 ? 'toolUse' : 'stop'
        const message: AssistantMessage = { role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          timestamp: round, stopReason: reason, content }
        return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason, message } } }
      },
    })
    const submit = async (id: string, text: string) => {
      await session.submit({ clientMessageId: id, modelId: 'deepseek-flash', text })
      await vi.waitFor(() => expect(session.activeRunId).toBeUndefined())
    }
    const close = async () => { await session.close(); store.close() }
    return { store, submit, close }
  }
  const assertClean = (context: ModelContext) => {
    expect(JSON.stringify(context)).not.toMatch(/comparison-only marker|fileChange|"hunks"/)
  }
  const first = open()
  let saved
  try {
    await first.submit('edit', 'Edit the requested file')
    expect(requests).toHaveLength(2)
    assertClean(requests[1]!)
    saved = first.store.loadSession(summary.id)!.messages.find(entry => entry.fileChange)
    expect(saved?.fileChange).toMatchObject({ added: 1, removed: 1,
      hunks: [{ lines: [' read preview', ' comparison-only marker', '-before', '+after'] }] })
  } finally { await first.close() }

  const restored = open()
  try {
    expect(restored.store.loadSession(summary.id)!.messages.find(entry => entry.id === saved!.id)).toEqual(saved)
    await restored.submit('continue', 'Continue from the saved result')
    expect(requests).toHaveLength(3)
    assertClean(requests[2]!)
    await restored.submit('compact', '/compact')
    expect(requests).toHaveLength(4)
    assertClean(requests[3]!)
    expect(restored.store.loadSession(summary.id)!.compactions.at(-1)?.status).toBe('success')
  } finally { await restored.close() }

  {
    using database = new DatabaseSync(databasePath)
    database.prepare("UPDATE messages SET data = json_set(data, '$.fileChange', json(?)) WHERE session_id = ? AND id = ?")
      .run(JSON.stringify({ ...saved!.fileChange, added: 'invalid' }), summary.id, saved!.id)
  }
  const degraded = open()
  try {
    const result = degraded.store.loadSession(summary.id)!.messages.find(entry => entry.id === saved!.id)
    expect(result?.message).toEqual(saved?.message)
    expect(result).not.toHaveProperty('fileChange')
  } finally { await degraded.close() }
})
