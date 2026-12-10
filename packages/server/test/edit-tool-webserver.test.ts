import { mkdir, readFile, symlink, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { MemoryStore } from '@agent-learning/coding-agent'
import { expect, it, vi } from 'vitest'
import { finish, fixture, stop, toolCall, type Exchange } from './collaboration-fixture.js'

function resultText(exchange: Exchange, id: string) {
  const messages = exchange.body.messages.filter(message => message.role === 'tool' && message.tool_call_id === id)
  expect(messages).toHaveLength(1)
  const content = messages[0]!.content
  expect(typeof content).toBe('string')
  return content as string
}

function readThenCall(exchange: Exchange, path: string, name: string, args: object) {
  exchange.delta({ role: 'assistant', tool_calls: [
    { index: 0, id: 'call-read-setup', type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path, limit: 1 }) } },
    { index: 1, id: 'call-' + name, type: 'function', function: { name, arguments: JSON.stringify(args) } },
  ] })
  exchange.finish('tool_calls')
}

it('从正式会话入口修正 edit 数组字符串并按原调用编号回填替换结果', async () => {
  const { directory, requestNumber, start } = await fixture()
  const target = join(directory, 'notes.txt')
  await writeFile(target, '\uFEFF上一行\r\n旧内容\n下一行\r\n')
  const app = await start()
  await app.saveKey()
  const sessionId = await app.create(await app.pick())
  const edits = [{ oldText: '旧内容', newText: '新版第一行\n新版第二行' }]
  const original = { path: 'notes.txt', edits: JSON.stringify(edits) }
  await app.accept(sessionId, 'edit-single', '替换说明并确认修改位置')
  readThenCall(await requestNumber(1), 'notes.txt', 'edit', original)

  const followup = await requestNumber(2)
  const content = resultText(followup, 'call-edit')
  expect(content).toMatch(/Replacements: 1/)
  expect(content).toMatch(/2\s*[-–—至]\s*3/)
  expect(content).not.toContain('Actual tool arguments')
  expect(await readFile(target)).toEqual(Buffer.from('\uFEFF上一行\r\n新版第一行\n新版第二行\n下一行\r\n'))
  finish(followup)

  await vi.waitFor(async () => {
    const snapshot = await app.snapshot(sessionId)
    expect(snapshot.running).toBeNull()
    const calls = snapshot.messages.flatMap(entry => entry.message.role === 'assistant' ? entry.message.content : [])
    expect(calls).toContainEqual(expect.objectContaining({ type: 'toolCall', id: 'call-edit', name: 'edit', arguments: original }))
    const result = snapshot.messages.find(({ message }) => message.role === 'toolResult' && message.toolCallId === 'call-edit')
    expect(result).toMatchObject({
      toolCall: { actualArguments: { path: original.path, edits } },
      fileOperation: { kind: 'modified', path: expect.stringMatching(/notes[.]txt$/) },
      message: { role: 'toolResult', toolCallId: 'call-edit', isError: false, content: [{ type: 'text', text: content }] },
    })
  })
}, 20_000)

it('Code Mode 子调用的全替换与另一编辑重叠时，按父子编号记录失败且字节不变', async () => {
  const { directory, requestNumber, start } = await fixture()
  const target = join(directory, 'notes.txt')
  const before = Buffer.from('\uFEFF状态：旧\r\n状态：旧（保留）\r\n末行')
  await writeFile(target, before)
  const app = await start()
  await app.saveKey()
  const sessionId = await app.create(await app.pick())
  const edits = [
    { oldText: '状态：旧', newText: '状态：新', replaceAll: true },
    { oldText: '旧（保留）', newText: '原注释' },
  ]
  const code = `try { return await tools.edit(${JSON.stringify({ path: 'notes.txt', edits })}) } catch (error) { return error.message }`
  await app.accept(sessionId, 'edit-overlap', '核对冲突时的编辑结果')
  readThenCall(await requestNumber(1), 'notes.txt', 'codemode', { code })

  const followup = await requestNumber(2)
  const content = resultText(followup, 'call-codemode')
  expect(content).toContain('overlap')
  expect(followup.body.messages.some(message => message.tool_call_id === 'call-codemode/1')).toBe(false)
  expect(await readFile(target)).toEqual(before)
  finish(followup)

  await vi.waitFor(async () => {
    const snapshot = await app.snapshot(sessionId)
    expect(snapshot.running).toBeNull()
    expect(snapshot.nestedToolCalls).toMatchObject([
      { id: 'call-codemode/1', name: 'edit', status: 'failed', argumentsPreview: { path: 'notes.txt' }, resultPreview: expect.stringContaining('overlap') },
    ])
    expect(snapshot.nestedToolCalls?.[0]).not.toHaveProperty('fileOperation')
  })
}, 20_000)

it.each([false, true])('匹配失败提供回读范围并遵守扩展的读取限制（限制：%s）', async restricted => {
  const { directory, requestNumber, start } = await fixture()
  const target = join(directory, 'notes.txt')
  const surrounding = '相邻行内容 PREVIEW-CHECK'
  const before = '标题\n' + surrounding + '\n\t目标行\n末行\n'
  await writeFile(target, before)
  if (restricted) {
    const extensions = join(directory, 'global-context', 'extensions')
    await mkdir(extensions, { recursive: true })
    await writeFile(join(extensions, 'protect.js'), `
      export default si => si.on('tool_call', event => {
        if (event.toolName === 'read' && event.input.path === 'notes.txt') return { block: true, reason: '禁止读取测试文件' }
      })
    `)
  }
  const app = await start()
  await app.saveKey()
  const sessionId = await app.create(await app.pick())
  expect((await app.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  await app.accept(sessionId, 'edit-preview', '查找修改失败的位置')
  readThenCall(await requestNumber(1), './notes.txt', 'edit', { path: 'notes.txt', edits: [{ oldText: '  目标行', newText: '更新内容' }] })

  const followup = await requestNumber(2)
  const content = resultText(followup, 'call-edit')
  expect(content).toMatch(/Edit 1:/)
  expect(content).toContain('read')
  expect(content).toMatch(/offset[\s":=]*1/)
  if (restricted) expect(content).not.toContain('PREVIEW-CHECK')
  else expect(content).toContain('PREVIEW-CHECK')
  expect(await readFile(target, 'utf8')).toBe(before)

  toolCall(followup, 'read', { path: 'notes.txt', offset: 1, limit: 5 })
  const afterRead = await requestNumber(3)
  const read = resultText(afterRead, 'call-read')
  if (restricted) expect(read).toBe('禁止读取测试文件')
  else expect(read).toContain(surrounding)
  finish(afterRead)
  await vi.waitFor(async () => expect((await app.snapshot(sessionId)).running).toBeNull())
}, 20_000)

it.each(['edit', 'codemode'] as const)('关闭长期记忆后，历史 edit 失败结果不会继续回填记忆原文（%s）', async tool => {
  const { directory, requestNumber, start } = await fixture()
  const store = new MemoryStore(join(directory, 'global-context', 'memory'))
  const project = await store.resolveProject(directory)
  const privateText = 'MEMORY-PREVIEW-PRIVATE'
  await store.apply('project', project, [{ operation: 'write', title: '配置说明', summary: '配置版本', type: 'feedback',
    content: '核对配置版本\n' + privateText }], { sessionId: 'edit-test' })
  const note = (await store.prepareProject(project)).entries[0]!
  const alias = join(directory, 'note-alias.md')
  await symlink(note.path, alias)

  const app = await start()
  await app.saveKey()
  const sessionId = await app.create(await app.pick())
  await app.accept(sessionId, 'edit-memory', '定位修改失败的位置')
  const input = { path: tool === 'edit' ? note.path : alias, edits: [{ oldText: '  核对配置版本', newText: '更新版本说明' }] }
  const first = await requestNumber(1)
  if (tool === 'edit') readThenCall(first, alias, 'edit', input)
  else readThenCall(first, alias, 'codemode', { code: `try { await tools.edit(${JSON.stringify(input)}) } catch (error) { return error.message }` })
  const followup = await requestNumber(2)
  const editResult = resultText(followup, 'call-' + tool)
  expect(editResult).toContain('Candidate lines')
  expect(editResult).toContain('read')
  expect(editResult).not.toContain(privateText)
  finish(followup)
  await vi.waitFor(async () => expect((await app.snapshot(sessionId)).running).toBeNull())

  expect((await app.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  await app.accept(sessionId, 'memory-off', '继续处理')
  const afterDisable = await requestNumber(3)
  expect(resultText(afterDisable, 'call-' + tool)).not.toContain(privateText)
  toolCall(afterDisable, 'read', { path: 'note-alias.md' })
  const afterRead = await requestNumber(4)
  expect(resultText(afterRead, 'call-read')).toContain('Long-term memory is off')
  expect(JSON.stringify(afterRead.body.messages)).not.toContain(privateText)
  finish(afterRead)
  await vi.waitFor(async () => expect((await app.snapshot(sessionId)).running).toBeNull())
}, 20_000)

const oldPreviewHeader = '原文片段（→ 表示 Tab，· 表示空格）'

async function legacyEditPreviewPolicy(directory: string) {
  const loader = join(directory, 'legacy-edit-preview.mjs')
  const agentPackage = import.meta.resolve('@agent-learning/coding-agent')
  const sessionUrl = new URL('./agent-session.js', agentPackage).href
  const editFileUrl = new URL('./edit-file.js', agentPackage).href
  const localToolsUrl = new URL('./local-tools.js', agentPackage).href
  // Reproduce the old edit behavior only in the legacy subprocess.
  const fixed = 'if (memoryStore?.isManagedPath(target) || memoryStore?.isManagedPath(actual))\n                    return false;'
  const legacy = `if (memoryStore?.isManagedPath(target) || memoryStore?.isManagedPath(actual)) {
                    const { enabled, project } = memoryReadAccess();
                    if (!enabled) return false;
                    try { await memoryStore.validateRead(project, actual); } catch { return false; }
                }`
  await writeFile(loader, `
    import { registerHooks } from 'node:module'
    registerHooks({ load(url, context, nextLoad) {
      const init = nextLoad(url, context)
      if (url === ${JSON.stringify(localToolsUrl)}) {
        const source = String(init.source)
        const guard = 'const bytes = await checkedFileBytes(file, signal);'
        if (!source.includes(guard)) throw new Error('未找到需还原的 edit 版本核对')
        return { ...init, source: source.replace(guard, 'const bytes = await readBytes(actual, signal);') }
      }
      if (url === ${JSON.stringify(editFileUrl)}) {
        const source = String(init.source)
        const header = ${JSON.stringify('Readable source excerpts (→ = tab, · = space)')}
        if (!source.includes(header)) throw new Error('未找到需还原的 edit 预览标题')
        return { ...init, source: source.replace(header, ${JSON.stringify(oldPreviewHeader)}) }
      }
      if (url !== ${JSON.stringify(sessionUrl)}) return init
      const source = String(init.source)
      const guard = ${JSON.stringify(fixed)}
      if (!source.includes(guard)) throw new Error('未找到需还原的 edit 预览守卫')
      return { ...init, source: source.replace(guard, ${JSON.stringify(legacy)}) }
    } })
  `)
  return loader
}

function savedToolRecords(directory: string, sessionId: string) {
  using database = new DatabaseSync(join(directory, 'sessions.sqlite'), { readOnly: true })
  const results = database.prepare(`
    SELECT data FROM messages
    WHERE session_id = ? AND json_extract(data, '$.message.role') = 'toolResult'
    ORDER BY seq
  `).all(sessionId).map(row => row.data)
  const children = database.prepare('SELECT data FROM nested_tool_calls WHERE session_id = ? ORDER BY seq')
    .all(sessionId).map(row => row.data)
  return { results, children }
}

it('重启并关闭记忆后，不回填旧版已保存的 edit 与改写过的 Code Mode 结果', async () => {
  const { directory, requestNumber, start } = await fixture()
  const memory = new MemoryStore(join(directory, 'global-context', 'memory'))
  const project = await memory.resolveProject(directory)
  const privateText = 'OLD-SQLITE-MEMORY-ONLY'
  const transformedText = [...privateText].reverse().join('')
  await memory.apply('project', project, [{ operation: 'write', title: '配置说明', summary: '配置版本', type: 'feedback',
    content: '核对配置版本\n' + privateText }], { sessionId: 'legacy-edit-test' })
  const note = (await memory.prepareProject(project)).entries[0]!
  const alias = join(directory, 'old-note-alias.md')
  await symlink(note.path, alias)
  const edits = [{ oldText: '  核对配置版本', newText: '更新版本说明' }]

  const legacy = await start(await legacyEditPreviewPolicy(directory))
  await legacy.saveKey()
  const sessionId = await legacy.create(await legacy.pick())
  await legacy.accept(sessionId, 'legacy-edit', '定位两次编辑失败的位置')
  toolCall(await requestNumber(1), 'edit', { path: note.path, edits })
  const afterEdit = await requestNumber(2)
  const originalEdit = resultText(afterEdit, 'call-edit')
  expect(originalEdit).toContain(oldPreviewHeader)
  expect(originalEdit).toContain(privateText)
  const code = `try { await tools.edit(${JSON.stringify({ path: alias, edits })}) }
    catch (error) { return error.message.split('\\n').at(-1).replace(/^\\d+: /, '').split('').reverse().join('') }`
  toolCall(afterEdit, 'codemode', { code })
  const afterCodemode = await requestNumber(3)
  expect(resultText(afterCodemode, 'call-codemode')).toBe(transformedText)
  finish(afterCodemode)
  await vi.waitFor(async () => expect((await legacy.snapshot(sessionId)).running).toBeNull())
  expect(await stop(legacy.child, 'SIGTERM')).toEqual([0, null])
  const original = savedToolRecords(directory, sessionId)
  expect(original.results).toHaveLength(2)
  expect(original.children).toHaveLength(1)
  expect(original.results[0]).toContain(privateText)
  expect(original.results[1]).toContain(transformedText)
  expect(original.children[0]).toContain(privateText)

  await unlink(alias)
  const reopened = await start()
  expect((await reopened.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  await reopened.accept(sessionId, 'legacy-memory-off', '继续处理')
  const afterDisable = await requestNumber(4)
  const safeEdit = resultText(afterDisable, 'call-edit')
  expect(safeEdit).toContain('Candidate lines')
  expect(safeEdit).toContain('read')
  expect(safeEdit).not.toContain(privateText)
  const safeCode = resultText(afterDisable, 'call-codemode')
  expect(safeCode).toContain('was omitted')
  expect(safeCode).not.toContain(transformedText)
  expect(JSON.stringify(afterDisable.body.messages)).not.toContain(privateText)
  expect(afterDisable.body.messages.some(message => message.tool_call_id === 'call-codemode/1')).toBe(false)
  finish(afterDisable)
  await vi.waitFor(async () => {
    const snapshot = await reopened.snapshot(sessionId)
    expect(snapshot.running).toBeNull()
    const results = snapshot.messages.flatMap(({ message }) => message.role === 'toolResult' ? [message] : [])
    expect(results.map(({ toolCallId, content }) => ({ toolCallId, content }))).toEqual([
      { toolCallId: 'call-edit', content: [{ type: 'text', text: originalEdit }] },
      { toolCallId: 'call-codemode', content: [{ type: 'text', text: transformedText }] },
    ])
    expect(snapshot.nestedToolCalls).toMatchObject([
      { id: 'call-codemode/1', name: 'edit', resultPreview: expect.stringContaining(privateText) },
    ])
  })
  expect(await stop(reopened.child, 'SIGTERM')).toEqual([0, null])
  expect(savedToolRecords(directory, sessionId)).toEqual(original)
}, 20_000)

it('sends diffs to browser snapshots and restores them after restarting the server', async () => {
  const { directory, requestNumber, start } = await fixture()
  await writeFile(join(directory, 'diff.txt'), 'read preview\ndiff-only context\nold\n')
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  const assertClean = (exchange: Exchange) => {
    expect(JSON.stringify(exchange.body.messages)).not.toMatch(/diff-only context|fileChange|"hunks"/)
  }
  await app.accept(id, 'file-change', 'Edit and create files')
  readThenCall(await requestNumber(1), 'diff.txt', 'edit', { path: 'diff.txt', oldText: 'old', newText: 'new' })
  const continuation = await requestNumber(2)
  assertClean(continuation)
  expect(resultText(continuation, 'call-edit')).toMatch(/Replacements: 1/)
  toolCall(continuation, 'write', { path: 'created.txt', content: 'one\n\n' })
  const answer = await requestNumber(3)
  assertClean(answer)
  expect(resultText(answer, 'call-write')).toMatch(/^Wrote /)
  finish(answer, 'Done')
  await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  const changes = (await app.snapshot(id)).messages.flatMap(entry => entry.fileChange ?? [])
  expect(changes).toMatchObject([
    { operation: 'edit', added: 1, removed: 1, hunks: [{ oldStart: 1, newStart: 1, lines: [' read preview', ' diff-only context', '-old', '+new'] }] },
    { operation: 'create', added: 2, removed: 0, hunks: [{ lines: ['+one', '+'] }] },
  ])

  await stop(app.child, 'SIGTERM')
  const reopened = await start()
  expect((await reopened.snapshot(id)).messages.flatMap(entry => entry.fileChange ?? [])).toEqual(changes)
  await reopened.accept(id, 'continued', 'Continue from the saved work')
  const continued = await requestNumber(4)
  assertClean(continued)
  expect(resultText(continued, 'call-edit')).toMatch(/Replacements: 1/)
  finish(continued, 'Ready. ' + 'The files are saved. '.repeat(80))
  await vi.waitFor(async () => expect((await reopened.snapshot(id)).running).toBeNull())
}, 20_000)
