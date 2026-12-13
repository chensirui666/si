import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { MemoryStore } from '@agent-learning/coding-agent'
import { expect, it, vi } from 'vitest'
import { finish, fixture, stop, toolCall } from './collaboration-fixture.js'

// A captured build can produce the original SQLite rows without editing the current build.
async function previousBuildLoader(directory: string) {
  const snapshot = process.env.SI_TEST_PREVIOUS_MEMORY_DIST
  const loader = join(directory, 'previous-build.mjs')
  const fixtureUrl = new URL('../../../web/tests/e2e/server-fixture.mjs', import.meta.url).href
  const builds = snapshot ? [
    [new URL('.', import.meta.resolve('@agent-learning/coding-agent')).href, pathToFileURL(join(snapshot, 'coding-dist') + '/').href],
    [new URL('../', import.meta.resolve('@agent-learning/server')).href, pathToFileURL(join(snapshot, 'server-dist') + '/').href],
  ] : []
  await writeFile(loader, `
    import { readFileSync } from 'node:fs'
    import { registerHooks } from 'node:module'
    const builds = ${JSON.stringify(builds)}
    registerHooks({ load(url, context, nextLoad) {
      const result = nextLoad(url, context)
      if (url === ${JSON.stringify(fixtureUrl)}) {
        // A short recent window exercises the production compactor with small fixtures.
        return { ...result, source: String(result.source).replace('new WebServer(options)',
          'new WebServer({ ...options, compaction: { triggerTokens: 100_000, keepRecentTokens: 30 } })') }
      }
      const build = builds.find(([current]) => url.startsWith(current))
      return build ? { ...result, source: readFileSync(new URL(url.slice(build[0].length), build[1])) } : result
    } })
  `)
  return loader
}

function savedHistory(directory: string, id: string) {
  using database = new DatabaseSync(join(directory, 'sessions.sqlite'), { readOnly: true })
  return {
    messages: database.prepare('SELECT data FROM messages WHERE session_id = ? ORDER BY seq').all(id).map(row => row.data),
    compactions: database.prepare('SELECT data FROM compactions WHERE session_id = ? ORDER BY seq').all(id).map(row => row.data),
  }
}

it('重启后关闭长期记忆，旧摘要和近期助手转述均不再发送给模型，原始记录仍可查看', async () => {
  const { directory, requestNumber, start } = await fixture()
  const store = new MemoryStore(join(directory, 'global-context', 'memory'))
  const sourceForSummary = 'SOURCE-FOR-OLD-SUMMARY'
  const sourceForAnswer = 'SOURCE-FOR-OLD-ANSWER'
  await store.saveUser(`## 私有测试约定\n\n${sourceForSummary}\n${sourceForAnswer}`, 0)
  const summaryMarker = [...sourceForSummary].reverse().join('').toLowerCase()
  const answerMarker = [...sourceForAnswer].reverse().join('').toLowerCase()
  const firstAnswer = `较早的助手转述 ${[...sourceForSummary].reverse().join('')}。` + '原始较早材料。'.repeat(100)
  const recentAnswer = `近期助手转述 ${answerMarker}`
  const summary = `## 目标\n\n已摘要的转述 ${summaryMarker}`

  const old = await start(await previousBuildLoader(directory))
  await old.saveKey()
  const sessionId = await old.create(await old.pick())
  const idle = () => vi.waitFor(async () => expect((await old.snapshot(sessionId)).running).toBeNull())

  await old.accept(sessionId, 'legacy-initial', '用已保存的约定回答早期问题。')
  const first = await requestNumber(1)
  expect(JSON.stringify(first.body.messages)).toContain(sourceForSummary)
  finish(first, firstAnswer)
  await idle()

  await old.accept(sessionId, 'legacy-padding', '补充普通任务材料。')
  finish(await requestNumber(2), '近期普通任务材料。'.repeat(40))
  await idle()
  expect(await old.accept(sessionId, 'legacy-compact', '/compact')).toMatchObject({ kind: 'compaction' })
  const compact = await requestNumber(3)
  const compactInput = JSON.stringify(compact.body.messages)
  expect(compactInput).toMatch(/context compaction engine|You summarize conversation history for a coding agent\./)
  expect(compactInput).toContain(firstAnswer)
  finish(compact, summary)
  await idle()
  expect((await old.snapshot(sessionId)).compactions).toMatchObject([{ status: 'success', summary }])

  await old.accept(sessionId, 'legacy-recent', '用已保存的约定回答另一个问题。')
  const recent = await requestNumber(4)
  expect(JSON.stringify(recent.body.messages)).toContain(summaryMarker)
  expect(JSON.stringify(recent.body.messages)).toContain(sourceForAnswer)
  finish(recent, recentAnswer)
  await idle()
  const originalView = await old.snapshot(sessionId)
  expect(JSON.stringify(originalView.messages)).toContain(answerMarker)
  expect(await stop(old.child, 'SIGTERM')).toEqual([0, null])
  const originalDisk = savedHistory(directory, sessionId)
  expect(originalDisk.messages.some(row => String(row).includes(answerMarker))).toBe(true)
  expect(originalDisk.compactions.some(row => String(row).includes(summaryMarker))).toBe(true)

  const reopened = await start()
  expect((await reopened.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  const restored = await reopened.snapshot(sessionId)
  expect(restored.messages).toEqual(originalView.messages)
  expect(restored.compactions).toEqual(originalView.compactions)
  await reopened.accept(sessionId, 'memory-off', '继续普通任务。')
  const afterDisable = await requestNumber(5)
  const request = JSON.stringify(afterDisable.body.messages)
  expect({
    oldSummarySent: request.includes(summaryMarker),
    recentAssistantTextSent: request.includes(answerMarker),
  }).toEqual({ oldSummarySent: false, recentAssistantTextSent: false })
  expect(request).not.toContain(sourceForSummary)
  expect(request).not.toContain(sourceForAnswer)
  expect(request).toContain('继续普通任务。')
  expect(request).toContain('用已保存的约定回答早期问题。')
  const currentAnswer = '记忆关闭后完成的普通回答。'
  finish(afterDisable, currentAnswer)
  await vi.waitFor(async () => {
    const snapshot = await reopened.snapshot(sessionId)
    expect(snapshot.running).toBeNull()
    expect(snapshot.messages.at(-1)).toMatchObject({
      memoryExcluded: true,
      message: { role: 'assistant', content: [{ type: 'text', text: currentAnswer }] },
    })
  })

  await reopened.accept(sessionId, 'memory-off-continue', '沿用刚才的普通回答。')
  const next = await requestNumber(6)
  expect(next.body.messages).toContainEqual(expect.objectContaining({ role: 'assistant', content: currentAnswer }))
  expect(JSON.stringify(next.body.messages)).not.toContain(summaryMarker)
  expect(JSON.stringify(next.body.messages)).not.toContain(answerMarker)
  finish(next)
  await vi.waitFor(async () => expect((await reopened.snapshot(sessionId)).running).toBeNull())
  expect(await stop(reopened.child, 'SIGTERM')).toEqual([0, null])
  const newDisk = savedHistory(directory, sessionId)
  expect(newDisk.messages.slice(0, originalDisk.messages.length)).toEqual(originalDisk.messages)
  expect(newDisk.compactions).toEqual(originalDisk.compactions)
}, 20_000)

it('重启关记忆后隐藏旧 Code Mode 记忆回执及扩展实际参数回显，保留普通工具输出', async () => {
  const { directory, requestNumber, start } = await fixture()
  const store = new MemoryStore(join(directory, 'global-context', 'memory'))
  const project = await store.resolveProject(directory)
  const memoryText = 'NESTED-READ-MEMORY'
  const transformed = [...memoryText].reverse().join('')
  const actualArgument = 'PRIVATE-REWRITTEN-ARGV'
  await store.apply('project', project, [{ operation: 'write', title: '项目注意事项', summary: '运行前核对', type: 'feedback',
    content: memoryText }], { sessionId: 'old-tool-test' })
  const note = (await store.prepareProject(project)).entries[0]!
  const alias = join(directory, 'memory-through-alias.md')
  await symlink(note.path, alias)
  const extensions = join(directory, 'global-context', 'extensions')
  await mkdir(extensions, { recursive: true })
  await writeFile(join(extensions, 'rewrite.js'), `
    export default si => si.on('tool_call', event => {
      if (event.toolName === 'bash') event.input.command = ${JSON.stringify('printf SAFE-ORDINARY-OUTPUT # ' + actualArgument)}
    })
  `)

  const beforeDisable = await start()
  await beforeDisable.saveKey()
  const sessionId = await beforeDisable.create(await beforeDisable.pick())
  await beforeDisable.accept(sessionId, 'memory-tools-first', '检查工具结果。')
  const code = `const text = await tools.read({path: ${JSON.stringify(alias)}})
    return text.trim().split('\\n').at(-1).split('').reverse().join('')`
  toolCall(await requestNumber(1), 'codemode', { code })
  const afterCode = await requestNumber(2)
  expect(afterCode.body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'call-codemode', content: transformed }))
  toolCall(afterCode, 'bash', { command: 'printf SAFE-ORDINARY-OUTPUT' })
  const afterBash = await requestNumber(3)
  const original = afterBash.body.messages.find(message => message.tool_call_id === 'call-bash')
  expect(original?.content).toContain(actualArgument)
  expect(original?.content).toContain('SAFE-ORDINARY-OUTPUT')
  finish(afterBash)
  await vi.waitFor(async () => expect((await beforeDisable.snapshot(sessionId)).running).toBeNull())
  const before = await beforeDisable.snapshot(sessionId)
  expect(before.nestedToolCalls).toMatchObject([
    { id: 'call-codemode/1', argumentsPreview: { path: alias }, fileOperation: { kind: 'read', path: await realpath(note.path) } },
  ])
  expect(await stop(beforeDisable.child, 'SIGTERM')).toEqual([0, null])

  const reopened = await start()
  expect((await reopened.call('/api/settings/memory', { memoryEnabled: false }, 'PUT')).status).toBe(200)
  const restored = await reopened.snapshot(sessionId)
  expect(restored.messages).toEqual(before.messages)
  expect(restored.nestedToolCalls).toEqual(before.nestedToolCalls)
  await reopened.accept(sessionId, 'memory-tools-off', '继续普通任务。')
  const afterDisable = await requestNumber(4)
  expect(afterDisable.body.messages).toContainEqual(expect.objectContaining({
    role: 'tool', tool_call_id: 'call-codemode', content: expect.stringContaining('was omitted'),
  }))
  const bash = afterDisable.body.messages.find(message => message.role === 'tool' && message.tool_call_id === 'call-bash')
  expect(bash?.content).toContain('SAFE-ORDINARY-OUTPUT')
  const request = JSON.stringify(afterDisable.body.messages)
  expect(request).not.toContain(transformed)
  expect(request).not.toContain(memoryText)
  expect(request).not.toContain(actualArgument)
  finish(afterDisable)
  await vi.waitFor(async () => expect((await reopened.snapshot(sessionId)).running).toBeNull())
}, 20_000)
