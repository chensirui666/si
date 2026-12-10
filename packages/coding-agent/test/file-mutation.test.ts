import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AssistantMessage, JsonObject, ToolCall, ToolResultMessage } from '@agent-learning/model'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import type { ExtensionEvents } from '../src/extensions/runtime.js'
import { createLocalTools } from '../src/local-tools.js'
import { MemoryStore } from '../src/memory-store.js'
import { Sessions } from '../src/sessions.js'
import { SessionStore } from '../src/session-store.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools, protectMemoryRead } from '../src/tools.js'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, readFile: vi.fn(fs.readFile), writeFile: vi.fn(fs.writeFile), mkdir: vi.fn(fs.mkdir), realpath: vi.fn(fs.realpath) }
})
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
const web = { web_search: async () => '', web_fetch: async () => '' }
const cleanup: (() => Promise<void>)[] = []
let cwd: string
let runtime: ToolRuntime

beforeEach(async () => {
  for (const mock of [fs.readFile, fs.writeFile, fs.mkdir, fs.realpath]) vi.mocked(mock).mockReset()
  cwd = await real.realpath(await real.mkdtemp(join(tmpdir(), 'si-file-mutation-')))
  runtime = new ToolRuntime()
})

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
  await runtime.close()
  await real.rm(cwd, { recursive: true, force: true })
})

const context = (signal = new AbortController().signal) => ({ cwd, signal })
const call = (id: string, name: string, args: JsonObject): ToolCall => ({ type: 'toolCall', id, name, arguments: args })
const edit = (id: string, path: string, oldText: string, newText: string) =>
  call(id, 'edit', { path, edits: [{ oldText, newText }] })
const read = (id: string, path: string) => call(id, 'read', { path })
const write = (id: string, path: string, content: string) => call(id, 'write', { path, content })

function openSessions(hook?: (event: ExtensionEvents['tool_call']) => Promise<void>) {
  const store = SessionStore.open(':memory:')
  const batches = new Map<string, ToolCall[]>()
  const results = new Map<string, ToolResultMessage[]>()
  const sessions = new Sessions({
    store, resolveDirectory: async () => cwd, idleMs: 10,
    createSession: (resolveDirectory, persistence, permissionMode, sessionId) => new AgentSession({
      resolveDirectory, persistence, permissionMode, sessionId, skillHome: cwd,
      tools: (directory, versions) => createTools(runtime, web, directory, sessionId, undefined, versions),
      ...(hook && { extensions: [{ path: 'mutation-test', entry(api) { api.on('tool_call', hook) } }] }),
      stream(model, request) {
        const userIndex = request.messages.findLastIndex(message => message.role === 'user')
        const user = request.messages[userIndex]
        const text = user?.role === 'user' && typeof user.content === 'string' ? user.content : ''
        const batch = userIndex === request.messages.length - 1 ? batches.get(text) : undefined
        if (!batch) results.set(text, request.messages.slice(userIndex + 1)
          .filter((message): message is ToolResultMessage => message.role === 'toolResult'))
        const stopReason = batch ? 'toolUse' : 'stop'
        const message: AssistantMessage = {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason,
          content: batch ?? [{ type: 'text', text: 'done' }],
        }
        return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', reason: stopReason, message } } }
      },
    }),
  })
  cleanup.push(async () => { await sessions.close(); store.close() })
  let count = 0
  return {
    sessions, store,
    async run(session: AgentSession, ...calls: ToolCall[]) {
      const text = 'file-mutation-run-' + ++count
      batches.set(text, calls)
      expect(await session.submit({ clientMessageId: text, modelId: 'deepseek-flash', text })).toMatchObject({ kind: 'message' })
      await vi.waitFor(() => expect(session.activeRunId).toBeUndefined(), { timeout: 4000 })
      expect(results.has(text)).toBe(true)
      return results.get(text)
    },
  }
}

it('等待同批读取后按序编辑，同时写入另一个文件并按原编号回填', async () => {
  const target = join(cwd, 'a.txt')
  await real.writeFile(target, 'one\ntwo\n')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  let reads = 0
  vi.mocked(fs.readFile).mockImplementation(async (...args) => {
    if (args[0] === target && ++reads === 1) {
      entered.resolve()
      await release.promise
    }
    return real.readFile(...args)
  })
  const { sessions, run } = openSessions()
  const { id } = await sessions.create('workspace')
  const viewer = sessions.tryAcquirePublic(id)!
  const output = run(viewer.session, read('read-a', 'a.txt'),
    edit('edit-one', 'a.txt', 'one', 'first'), edit('edit-two', 'a.txt', 'two', 'second'),
    write('write-notes', 'notes.txt', 'notes'))
  try {
    await Promise.race([entered.promise, output])
    await vi.waitFor(async () => expect(await real.readFile(join(cwd, 'notes.txt'), 'utf8')).toBe('notes'))
    expect(reads).toBe(1)
    expect(await real.readFile(target, 'utf8')).toBe('one\ntwo\n')
  } finally { release.resolve(); viewer.release() }
  expect(await output).toMatchObject(['read-a', 'edit-one', 'edit-two', 'write-notes'].map(toolCallId => ({ toolCallId, isError: false })))
  expect(await real.readFile(target, 'utf8')).toBe('first\nsecond\n')
})

it('扩展逆序放行、相对路径和符号链接改写后仍按编号执行，Code Mode 共用该入口', async () => {
  const target = join(cwd, 'a.txt')
  await real.writeFile(target, 'before')
  await real.symlink(target, join(cwd, 'alias.txt'))
  const first = Promise.withResolvers<void>()
  const second = Promise.withResolvers<void>()
  const { sessions, store, run } = openSessions(async event => {
    if (event.toolCallId === 'one') {
      await first.promise
      event.input.path = './a.txt'
    }
    if (event.toolCallId === 'two') {
      event.input.path = 'alias.txt'
      second.resolve()
    }
  })
  const { id } = await sessions.create('workspace')
  const viewer = sessions.tryAcquirePublic(id)!
  try {
    const output = run(viewer.session, read('initial', 'a.txt'), edit('one', 'unused1', 'before', 'middle'),
      edit('two', 'unused2', 'middle', 'after'))
    try {
      await Promise.race([second.promise, output])
      expect(await real.readFile(target, 'utf8')).toBe('before')
    } finally { first.resolve() }
    expect(await output).toMatchObject(['initial', 'one', 'two'].map(toolCallId => ({ toolCallId, isError: false })))
    expect(await real.readFile(target, 'utf8')).toBe('after')
    expect(await run(viewer.session, call('script', 'codemode', { code: `
      return await Promise.all([
        tools.edit({path:'alias.txt', edits:[{oldText:'after',newText:'child-one'}]}),
        tools.edit({path:'a.txt', edits:[{oldText:'child-one',newText:'child-two'}]})
      ]);
    ` }))).toMatchObject([{ toolCallId: 'script', isError: false }])
    expect(store.loadSession(id)?.nestedToolCalls).toMatchObject([
      { id: 'script/1', status: 'succeeded' }, { id: 'script/2', status: 'succeeded' },
    ])
    expect(await real.readFile(target, 'utf8')).toBe('child-two')
  } finally { viewer.release() }
})

it.each(['top-level', 'Code Mode'] as const)('权限切换到只读后，排队的编辑不执行（%s）', async mode => {
  const target = join(cwd, 'a.txt')
  await real.writeFile(target, 'before')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.mocked(fs.readFile).mockImplementation(async (...args) => {
    if (args[0] === target) {
      entered.resolve()
      await release.promise
    }
    return real.readFile(...args)
  })
  const { sessions, store, run } = openSessions()
  const { id } = await sessions.create('workspace')
  const viewer = sessions.tryAcquirePublic(id)!
  const output = mode === 'top-level'
    ? run(viewer.session, read('read-a', 'a.txt'), edit('edit-a', 'a.txt', 'before', 'after'), write('parallel', 'other.txt', 'done'))
    : run(viewer.session, call('script', 'codemode', { code: `
      const reading = tools.read({path:'a.txt'});
      const editing = tools.edit({path:'a.txt', edits:[{oldText:'before',newText:'after'}]}).catch(error=>error.message);
      await tools.write({path:'other.txt', content:'done'});
      await reading;
      return await editing;
    ` }))
  try {
    try {
      await Promise.race([entered.promise, output])
      await vi.waitFor(async () => expect(await real.readFile(join(cwd, 'other.txt'), 'utf8')).toBe('done'))
      if (mode === 'top-level') {
        const events = viewer.session.subscribe(AbortSignal.timeout(500))
        try {
          const event = (await events.next()).value
          expect(event).toMatchObject({ type: 'snapshot', snapshot: { running: { phase: 'tools' } } })
          if (event?.type === 'snapshot' && event.snapshot.running?.kind === 'task') {
            expect(event.snapshot.running.activeTools).not.toContainEqual(expect.objectContaining({ contentIndex: 1 }))
          }
        } finally { await events.return?.() }
      } else {
        expect(store.loadSession(id)?.nestedToolCalls).not.toContainEqual(expect.objectContaining({ id: 'script/2' }))
      }
      viewer.session.selectPermissionMode('read-only')
      expect(store.loadSession(id)?.permissionMode).toBe('read-only')
    } finally { release.resolve() }
    const results = await output
    expect(await real.readFile(target, 'utf8')).toBe('before')
    if (mode === 'top-level') {
      expect(results).toMatchObject([
        { toolCallId: 'read-a', isError: false },
        { toolCallId: 'edit-a', isError: true, content: [{ text: expect.stringMatching(/只读|read-only/i) }] },
        { toolCallId: 'parallel', isError: false },
      ])
      expect(store.loadSession(id)?.messages.find(entry =>
        entry.message.role === 'toolResult' && entry.message.toolCallId === 'edit-a')).toMatchObject({ toolErrorCode: 'permission_denied' })
    } else {
      expect(results).toMatchObject([{ toolCallId: 'script', isError: false, content: [{ text: expect.stringMatching(/只读|read-only/i) }] }])
      expect(store.loadSession(id)?.nestedToolCalls).toContainEqual(expect.objectContaining({ id: 'script/2', status: 'not-executed' }))
    }
  } finally { viewer.release() }
})

it('只有成功读到文件才允许修改，读一行可授权整份覆盖', async () => {
  await real.writeFile(join(cwd, 'a.txt'), 'one\ntwo\n')
  const local = createLocalTools(runtime)
  await expect(local.edit({ path: 'a.txt', edits: [{ oldText: 'one', newText: 'first' }] }, context())).rejects.toThrow('Use read before modifying')
  await expect(local.write({ path: 'a.txt', content: 'new' }, context())).rejects.toThrow('Use read before modifying')
  await expect(local.read({ path: 'a.txt', offset: 3 }, context())).rejects.toThrow('offset')
  await expect(local.write({ path: 'a.txt', content: 'new' }, context())).rejects.toThrow('Use read before modifying')
  await local.read({ path: 'a.txt', limit: 1 }, context())
  await local.write({ path: 'a.txt', content: 'new' }, context())
  expect(await real.readFile(join(cwd, 'a.txt'), 'utf8')).toBe('new')
})

it('Bash 和其他会话的改动触发重读，空闲回收后已有文件须先读', async () => {
  const target = join(cwd, 'a.txt')
  await real.writeFile(target, 'one\ntwo\n')
  const { sessions, run } = openSessions()
  const { id } = await sessions.create('workspace')
  const a = sessions.tryAcquirePublic(id)!
  const b = sessions.tryAcquirePublic((await sessions.create('workspace')).id)!
  try {
    await run(a.session, read('a-read', 'a.txt'))
    await run(a.session, call('bash', 'bash', { command: 'printf "one\\nBash\\n" > a.txt' }))
    expect(await run(a.session, edit('stale-edit', 'a.txt', 'one', 'first')))
      .toMatchObject([{ toolCallId: 'stale-edit', isError: true, content: [{ text: expect.stringContaining('Use read again') }] }])
    expect(await real.readFile(target, 'utf8')).toBe('one\nBash\n')
    await run(a.session, read('a-reread', 'a.txt'))
    await run(b.session, read('b-read', 'a.txt'), edit('b-edit', 'a.txt', 'Bash', 'session B'))
    expect(await run(a.session, write('stale-write', 'a.txt', 'replace')))
      .toMatchObject([{ toolCallId: 'stale-write', isError: true, content: [{ text: expect.stringContaining('Use read again') }] }])
    expect(await real.readFile(target, 'utf8')).toBe('one\nsession B\n')
    expect(await run(a.session, read('a-refresh', 'a.txt'), write('a-write', 'a.txt', 'updated')))
      .toMatchObject([{ isError: false }, { isError: false }])
  } finally { a.release(); b.release() }
  await vi.waitFor(() => {
    const restored = sessions.get(id)
    expect(restored).toBeDefined()
    expect(restored).not.toBe(a.session)
  })
  const restored = sessions.tryAcquirePublic(id)!
  try {
    expect(await run(restored.session, write('restored-write', 'a.txt', 'ignored')))
      .toMatchObject([{ isError: true, content: [{ text: expect.stringMatching('Use read before modifying') }] }])
    expect(await real.readFile(target, 'utf8')).toBe('updated')
  } finally { restored.release() }
})

it('文件删除后先重读再重建，排他新建保留抢先创建的内容', async () => {
  const local = createLocalTools(runtime)
  const path = join(cwd, 'a.txt')
  await local.write({ path: 'a.txt', content: 'new' }, context())
  await local.read({ path: 'a.txt' }, context())
  await real.unlink(path)
  await expect(local.write({ path: 'a.txt', content: 'replacement' }, context())).rejects.toThrow('Use read again')
  await expect(local.read({ path: 'a.txt' }, context())).rejects.toMatchObject({ code: 'ENOENT' })
  await local.write({ path: 'a.txt', content: 'replacement' }, context())
  expect(await real.readFile(path, 'utf8')).toBe('replacement')

  vi.mocked(fs.mkdir).mockImplementationOnce(async (...args) => {
    await real.writeFile(join(cwd, 'race.txt'), 'outside')
    return real.mkdir(...args)
  })
  await expect(local.write({ path: 'race.txt', content: 'inside' }, context())).rejects.toThrow('Use read again')
  expect(await real.readFile(join(cwd, 'race.txt'), 'utf8')).toBe('outside')
})

it('符号链接目录下的未建文件使用同一个队列，删除后经别名重建', async () => {
  const local = createLocalTools(runtime)
  const directory = join(cwd, 'physical')
  await real.mkdir(directory)
  await real.symlink(directory, join(cwd, 'alias'))
  await Promise.all([
    local.write({ path: 'alias/new/a.txt', content: 'created' }, context()),
    local.edit({ path: 'physical/new/a.txt', edits: [{ oldText: 'created', newText: 'edited' }] }, context()),
  ])
  const target = join(directory, 'new', 'a.txt')
  expect(await real.readFile(target, 'utf8')).toBe('edited')
  await real.symlink(target, join(cwd, 'file-alias'))
  await real.unlink(target)
  await expect(local.write({ path: 'file-alias', content: 'recreated' }, context())).rejects.toThrow('Use read again')
  await expect(local.read({ path: 'file-alias' }, context())).rejects.toMatchObject({ code: 'ENOENT' })
  await local.write({ path: 'file-alias', content: 'recreated' }, context())
  expect(await real.readFile(target, 'utf8')).toBe('recreated')
  expect((await real.lstat(join(cwd, 'file-alias'))).isSymbolicLink()).toBe(true)
})

it.skipIf(process.platform === 'win32')('沿文件系统处理链接目标中的父目录，避免覆盖词法同名文件', async () => {
  const local = createLocalTools(runtime)
  await real.mkdir(join(cwd, 'physical', 'nested'), { recursive: true })
  await real.symlink('physical/nested', join(cwd, 'alias'))
  await real.symlink('alias/../note.txt', join(cwd, 'link'))
  await real.writeFile(join(cwd, 'note.txt'), 'do not touch')
  await expect(local.read({ path: 'link' }, context())).rejects.toMatchObject({ code: 'ENOENT' })
  await local.write({ path: 'link', content: 'real target' }, context())
  await expect(local.read({ path: 'alias/../note.txt' }, context())).resolves.toBe('real target')
  const recordFileChange = vi.fn()
  await local.edit({ path: 'alias/../note.txt', edits: [{ oldText: 'real target', newText: 'edited' }] }, { ...context(), recordFileChange })
  expect(recordFileChange).toHaveBeenCalledWith(expect.objectContaining({ displayPath: 'physical/note.txt' }), join(cwd, 'physical/note.txt'))
  expect(await real.readFile(join(cwd, 'physical/note.txt'), 'utf8')).toBe('edited')
  expect(await real.readFile(join(cwd, 'note.txt'), 'utf8')).toBe('do not touch')
})

it.skipIf(process.platform === 'win32')('带目录后缀的路径和符号链接不能读取或覆盖普通文件', async () => {
  const local = createLocalTools(runtime)
  const target = join(cwd, 'note.txt')
  await real.writeFile(target, 'original')
  await local.read({ path: 'note.txt' }, context())
  await real.symlink('note.txt/', join(cwd, 'link'))
  for (const path of ['note.txt/', 'note.txt/.', 'link']) {
    await expect(local.read({ path }, context())).rejects.toMatchObject({ code: 'ENOTDIR' })
    await expect(local.write({ path, content: 'must not overwrite' }, context())).rejects.toMatchObject({ code: 'ENOTDIR' })
  }
  expect(await real.readFile(target, 'utf8')).toBe('original')
})

it.skipIf(process.platform === 'win32')('带目录后缀的缺失路径和符号链接不能创建普通文件', async () => {
  const local = createLocalTools(runtime)
  await real.symlink('absent.txt/', join(cwd, 'link'))
  for (const path of ['absent.txt/', 'absent.txt/.', 'link']) {
    await expect(local.read({ path }, context())).rejects.toMatchObject({ code: 'ENOENT' })
    await expect(local.write({ path, content: 'must not create' }, context())).rejects.toMatchObject({ code: 'ENOENT' })
  }
  await expect(real.stat(join(cwd, 'absent.txt'))).rejects.toMatchObject({ code: 'ENOENT' })
})

for (const [original, alias] of [
  ['New.txt', 'new.txt'],
  ['Édition.txt', 'édition.txt'],
  ['Σ.txt', 'ς.txt'],
  ['Straße.txt', 'STRASSE.txt'],
  ['e\u0301criture.txt', 'écriture.txt'],
]) it(`同批新建和后续编辑使用同一文件队列（${original} / ${alias}）`, async test => {
  await real.writeFile(join(cwd, original + '.probe'), '')
  if (!await real.stat(join(cwd, alias + '.probe')).catch(() => undefined)) return test.skip('当前测试卷将两种拼写视为不同文件')
  const { sessions, run } = openSessions()
  const { id } = await sessions.create('workspace')
  const viewer = sessions.tryAcquirePublic(id)!
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.mocked(fs.writeFile).mockImplementation(async (...args) => {
    if (args[0] === join(cwd, original)) {
      entered.resolve()
      await release.promise
    }
    return real.writeFile(...args)
  })
  const output = run(viewer.session, write('new', original, 'before'), edit('edit', alias, 'before', 'after'),
    write('other', 'other.txt', 'parallel'))
  try {
    await Promise.race([entered.promise, output])
    await vi.waitFor(async () => expect(await real.readFile(join(cwd, 'other.txt'), 'utf8')).toBe('parallel'))
    await expect(real.stat(join(cwd, alias))).rejects.toMatchObject({ code: 'ENOENT' })
  } finally { release.resolve(); viewer.release() }
  expect(await output).toMatchObject([
    { toolCallId: 'new', isError: false }, { toolCallId: 'edit', isError: false }, { toolCallId: 'other', isError: false },
  ])
  expect(await real.readFile(join(cwd, alias), 'utf8')).toBe('after')
})

it('在大小写敏感卷上，同名异大小写的两个文件可以并行新建', async test => {
  await real.writeFile(join(cwd, 'CaseProbe'), '')
  if (await real.stat(join(cwd, 'caseprobe')).catch(() => undefined)) return test.skip('当前测试卷不区分大小写')
  const local = createLocalTools(runtime)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.mocked(fs.writeFile).mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return real.writeFile(...args)
  })
  const first = local.write({ path: 'New.txt', content: 'upper' }, context())
  await Promise.race([entered.promise, first])
  const second = local.write({ path: 'new.txt', content: 'lower' }, context())
  try {
    await vi.waitFor(async () => expect(await real.readFile(join(cwd, 'new.txt'), 'utf8')).toBe('lower'))
  } finally {
    release.resolve()
    await Promise.allSettled([first, second])
  }
  expect(await real.readFile(join(cwd, 'New.txt'), 'utf8')).toBe('upper')
})

it('中止卡住的路径查询后，随后的文件调用可继续，迟到的查询不会写盘', async () => {
  const target = join(cwd, 'held.txt')
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const late = Promise.withResolvers<void>()
  vi.mocked(fs.realpath).mockImplementation(async path => {
    if (path === target) {
      entered.resolve()
      await release.promise
      late.resolve()
    }
    return real.realpath(path)
  })
  const local = createLocalTools(runtime)
  const stop = new AbortController()
  const first = local.write({ path: 'held.txt', content: 'must not write' }, context(stop.signal))
  const interrupted = expect(first).rejects.toMatchObject({ name: 'AbortError' })
  await entered.promise
  const other = local.write({ path: 'other.txt', content: 'done' }, context())
  try {
    stop.abort()
    await vi.waitFor(async () => expect(await real.readFile(join(cwd, 'other.txt'), 'utf8')).toBe('done'))
    await interrupted
  } finally {
    release.resolve()
    await late.promise
    await Promise.allSettled([first, other])
  }
  await expect(real.stat(target)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('工具结果归档的分页读取也按原始字节核对版本', async () => {
  const root = join(cwd, 'tool-results')
  const folder = join(root, 'a'.repeat(64))
  const path = join(folder, '12345678-1234-1234-1234-123456789abc.txt')
  await real.mkdir(folder, { recursive: true })
  await real.writeFile(path, 'visible\r\noriginal\n')
  const local = createLocalTools(runtime, 'session', root)
  expect(await local.read({ path, limit: 1 }, context())).toContain('visible')
  await real.writeFile(path, 'visible\r\nupdated!\n')
  await expect(local.write({ path, content: 'overwrite' }, context())).rejects.toThrow('Use read again')
  expect(await local.read({ path, limit: 1 }, context())).toContain('visible')
  await local.write({ path, content: 'overwrite' }, context())
  expect(await real.readFile(path, 'utf8')).toBe('overwrite')
})

it('排队登记后的实际读取路径也要通过长期记忆权限核对', async () => {
  const target = join(cwd, 'note.txt')
  const memory = join(cwd, 'memory')
  const protectedPath = join(memory, 'private.txt')
  await real.mkdir(memory)
  await real.writeFile(protectedPath, 'private text')
  await real.writeFile(target, 'ordinary text')
  const tool = createTools(runtime, web, cwd).find(tool => tool.name === 'read')!
  const guarded = protectMemoryRead(tool, cwd, new MemoryStore(memory), () => ({ enabled: false }))
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const output = guarded.execute({ path: 'note.txt' }, {
    signal: context().signal, toolCallId: 'guarded-read', contentIndex: 0, recordDetails() {},
    async registerExecution<T>(submit: () => Promise<T>) {
      entered.resolve()
      await release.promise
      return submit()
    },
  })
  const rejected = expect(output).rejects.toMatchObject({ code: 'permission_denied' })
  try {
    await Promise.race([entered.promise, output])
    await real.unlink(target)
    await real.symlink(protectedPath, target)
  } finally { release.resolve() }
  await rejected
})

it('已登记的别名在等待期间被改指向时提示重试', async () => {
  const target = join(cwd, 'a.txt')
  const alias = join(cwd, 'alias.txt')
  await real.writeFile(target, 'original')
  await real.writeFile(join(cwd, 'b.txt'), 'different')
  await real.symlink(target, alias)
  const local = createLocalTools(runtime)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  vi.mocked(fs.readFile).mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return real.readFile(...args)
  })
  const first = local.read({ path: 'a.txt' }, context())
  await entered.promise
  const queued = local.write({ path: 'alias.txt', content: 'replace' }, context())
  const rejected = expect(queued).rejects.toThrow('File path changed')
  try {
    await local.write({ path: 'other.txt', content: 'parallel' }, context())
    await real.unlink(alias)
    await real.symlink(join(cwd, 'b.txt'), alias)
  } finally { release.resolve() }
  await Promise.all([first, rejected])
  expect(await real.readFile(target, 'utf8')).toBe('original')
  expect(await real.readFile(alias, 'utf8')).toBe('different')
})

it('队首匹配失败和排队取消后，后续修改仍能完成', async () => {
  const target = join(cwd, 'a.txt')
  await real.writeFile(target, 'before')
  const local = createLocalTools(runtime)
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const cancelled = new AbortController()
  vi.mocked(fs.readFile).mockImplementationOnce(async (...args) => {
    entered.resolve()
    await release.promise
    return real.readFile(...args)
  })
  const reading = local.read({ path: 'a.txt' }, context())
  await entered.promise
  const fail = local.edit({ path: 'a.txt', edits: [{ oldText: 'wrong', newText: 'never' }] }, context())
  const failed = expect(fail).rejects.toThrow(/oldText.*read\(offset=1/)
  const drop = local.write({ path: 'a.txt', content: 'cancelled' }, context(cancelled.signal))
  const dropped = expect(drop).rejects.toMatchObject({ name: 'AbortError' })
  const next = local.edit({ path: 'a.txt', edits: [{ oldText: 'before', newText: 'after' }] }, context())
  try {
    await local.write({ path: 'other.txt', content: 'parallel' }, context())
    cancelled.abort()
    await dropped
    expect(await real.readFile(target, 'utf8')).toBe('before')
  } finally { release.resolve() }
  await Promise.all([reading, failed, dropped, next])
  expect(await real.readFile(target, 'utf8')).toBe('after')
})
