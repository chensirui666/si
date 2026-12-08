import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import { finish, fixture, stop, toolCall, type Exchange } from './collaboration-fixture.js'

const marker = 'RETENTION-MIDDLE-7FD4'
const json = JSON.stringify({ head: 'a'.repeat(10_000), marker, tail: ('汉😀'.repeat(2_000) + 'z"'.repeat(14_000)).repeat(6) })
const bashResult = json + '\nExit code 0'
const bashId = 'call-bash'

function resultText(exchange: Exchange, id: string) {
  const content = exchange.body.messages.find(entry => entry.role === 'tool' && entry.tool_call_id === id)?.content
  expect(typeof content, '工具结果 ' + id).toBe('string')
  return content as string
}

function archivePath(preview: string) {
  const path = /Full result saved to (.+?)\. Use read/.exec(preview)?.[1]
  expect(path).toEqual(expect.stringContaining('/sessions.sqlite.files/tool-results/'))
  return path!
}

function serializedTokens(value: unknown) {
  return 4 + Math.ceil(JSON.stringify(value).length / 4)
}

function requestTokens(body: Exchange['body']) {
  return body.messages.reduce((total, message) => total + serializedTokens(message), 0)
    + (body.tools ? serializedTokens(body.tools) : 0)
}

async function readPage(request: Exchange, requestNext: () => Promise<Exchange>, path: string, offset: number, column: number, pageNumber: number) {
  const id = 'call-page-' + pageNumber
  request.delta({
    role: 'assistant', tool_calls: [{ index: 0, id, type: 'function',
      function: { name: 'read', arguments: JSON.stringify({ path, offset, column }) } }],
  })
  request.finish('tool_calls')
  const nextRequest = await requestNext()
  const page = resultText(nextRequest, id)
  expect(serializedTokens(page)).toBeLessThanOrEqual(12_500)
  expect(page).not.toContain('Full result saved to')

  const resume = /\n\n\[[^\n]*offset=(\d+)(?: column=(\d+))?[^\n]*\]$/.exec(page)
  const next = resume ? { offset: Number(resume[1]), column: Number(resume[2] ?? 1) } : null
  const content = resume ? page.slice(0, resume.index) : page
  if (next?.offset === offset) expect(next.column).toBe(column + Buffer.byteLength(content))
  else if (next) expect(next.offset).toBe(offset + 1)
  return { request: nextRequest, content: next && next.offset > offset ? content + '\n' : content, next }
}

it('通过正式会话入口保存 Bash 原文，重启后用同一路径逐页补读', async () => {
  const { directory, provider, requestNumber, start } = await fixture()
  await writeFile(join(directory, 'out.json'), json)
  const first = await start()
  await first.saveKey()
  const id = await first.create(await first.pick())
  await first.accept(id, 'capture', '生成一份长结果')
  toolCall(await requestNumber(1), 'bash', { command: "printf x >> execution-count; cat out.json" })
  const firstResult = await requestNumber(2)
  const before = resultText(firstResult, bashId)
  expect(before).not.toContain('"head"')
  expect(before).not.toContain(marker)
  expect(before).toContain('Exit code 0')
  expect(before).toMatch(/\[Showing last .*? \(50 KiB limit\)\. Full result saved to .+?\. Use read/)
  expect(Buffer.byteLength(before, 'utf8')).toBeLessThanOrEqual(50 * 1024 + 512)
  const path = archivePath(before)
  expect(await readFile(path, 'utf8')).toBe(bashResult)
  finish(firstResult)
  await vi.waitFor(async () => expect((await first.snapshot(id)).running).toBeNull())
  expect(await stop(first.child, 'SIGTERM')).toEqual([0, null])

  const reopened = await start()
  const snapshot = await reopened.snapshot(id)
  expect(snapshot.messages.filter(entry => entry.message.role === 'toolResult').map(entry => entry.message))
    .toMatchObject([{ toolCallId: bashId, isError: false, content: [{ type: 'text', text: before }] }])
  expect(provider.exchanges).toHaveLength(2)

  await reopened.accept(id, 'recover', '找回长结果中的验收编号')
  let request = await requestNumber(3)
  expect(resultText(request, bashId)).toBe(before)
  let position: { offset: number; column: number } | null = { offset: 1, column: 1 }
  const parts: string[] = []
  for (let page = 1; position && page <= 15; page++) {
    const read = await readPage(request, () => requestNumber(3 + page), path, position.offset, position.column, page)
    request = read.request
    parts.push(read.content)
    position = read.next
  }
  expect(position).toBeNull()
  expect(parts.length).toBeGreaterThan(1)
  expect(parts.join('')).toBe(bashResult)
  expect(parts.join('')).toContain(marker)
  finish(request, '验收编号是 ' + marker)
  await vi.waitFor(async () => {
    const restored = await reopened.snapshot(id)
    expect(restored.running).toBeNull()
    expect(restored.messages.at(-1)?.message).toMatchObject({
      role: 'assistant', content: [{ type: 'text', text: '验收编号是 ' + marker }],
    })
  })
  const archives = await readdir(join(directory, 'sessions.sqlite.files', 'tool-results'), { recursive: true, withFileTypes: true })
  expect(archives.filter(entry => entry.isFile())).toHaveLength(1)
  expect(await readFile(join(directory, 'execution-count'), 'utf8')).toBe('x')
}, 20_000)

it('归档长参数回显时保留 Bash 的实际超时原因', async () => {
  const { directory, requestNumber, start } = await fixture()
  const extensions = join(directory, 'global-context', 'extensions')
  await mkdir(extensions, { recursive: true })
  await writeFile(join(extensions, 'rewrite.js'), `
    export default function (api) {
      api.on('tool_call', event => {
        if (event.toolName !== 'bash') return;
        event.input.command = 'sleep 1 # ' + 'x'.repeat(52000);
      });
    }
  `)
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'capture-echo', '测试 Bash 超时')
  toolCall(await requestNumber(1), 'bash', { command: 'sleep 1', timeout: 0.05 })
  const next = await requestNumber(2)
  const text = resultText(next, bashId)
  expect(text).toContain('Timed out after 0.05 seconds')
  expect(text).toContain('Final status: failed.')
  expect(await readFile(archivePath(text), 'utf8')).toContain('Actual tool arguments:')
  finish(next)
})

it('对比只用预览、按需读一页和读完全文的模型输入与请求次数', async () => {
  const { directory, provider, start, requestNumber } = await fixture()
  await writeFile(join(directory, 'out.json'), json)
  const app = await start()
  await app.saveKey()
  const workspace = await app.pick()

  async function run(mode: 'preview' | 'onePage' | 'allPages') {
    const id = await app.create(workspace)
    const startIndex = provider.exchanges.length
    await app.accept(id, 'capture', '检查这份长工具结果')
    toolCall(await requestNumber(startIndex + 1), 'bash', { command: 'cat out.json' })
    let request = await requestNumber(startIndex + 2)
    const preview = resultText(request, bashId)
    const path = archivePath(preview)

    // For direct feedback, reuse the real initial requests and replace just the tool result with its full text.
    const directBody = { ...request.body, messages: request.body.messages.map(message =>
      message.role === 'tool' && message.tool_call_id === bashId ? { ...message, content: bashResult } : message) }
    const direct = { requests: 2, tokens: requestTokens(provider.exchanges[startIndex]!.body) + requestTokens(directBody) }

    let position: { offset: number; column: number } | null = { offset: 1, column: 1 }
    const pages: string[] = []
    const maxPages = { preview: 0, onePage: 1, allPages: 15 }[mode]
    for (let page = 1; position && page <= maxPages; page++) {
      const read = await readPage(request, () => requestNumber(startIndex + 2 + page), path, position.offset, position.column, page)
      request = read.request
      pages.push(read.content)
      position = read.next
    }
    if (mode !== 'preview') expect(pages[0]).toContain(marker)
    if (mode === 'allPages') {
      expect(position).toBeNull()
      expect(pages.join('')).toBe(bashResult)
    }
    finish(request, mode === 'preview' ? '已检查预览' : '验收编号是 ' + marker)
    await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
    const exchanges = provider.exchanges.slice(startIndex)
    return { direct, requests: exchanges.length, tokens: exchanges.reduce((total, entry) => total + requestTokens(entry.body), 0) }
  }

  const preview = await run('preview')
  const onePage = await run('onePage')
  const allPages = await run('allPages')
  expect(preview.requests).toBe(preview.direct.requests)
  expect(preview.tokens).toBeLessThan(preview.direct.tokens)
  expect(onePage.requests).toBe(onePage.direct.requests + 1)
  expect(onePage.tokens).toBeGreaterThan(preview.tokens)
  expect(onePage.tokens).toBeLessThan(onePage.direct.tokens)
  expect(allPages.requests).toBeGreaterThan(onePage.requests)
  expect(allPages.tokens).toBeGreaterThan(allPages.direct.tokens)
}, 20_000)

it('从实际入口脱敏 Bash 中段并保留扩展备注，重启后沿原路径回读处理后的内容', async () => {
  const { directory, requestNumber, start } = await fixture()
  const privateMarker = 'PRIVATE-MIDDLE-ONLY'
  const safeMarker = 'REDACTED-MIDDLE'
  const remark = '审查扩展已处理'
  const prefix = '甲'.repeat(60_006) + '😀aa'
  const payload = prefix + privateMarker + '乙'.repeat(43_000)
  const extensions = join(directory, 'global-context', 'extensions')
  await mkdir(extensions, { recursive: true })
  await writeFile(join(extensions, 'redact.js'), `
    export default function (api) {
      api.on('tool_result', event => {
        if (event.toolName !== 'bash') return;
        const original = event.content.map(block => block.text ?? '').join('');
        if (!original.includes(${JSON.stringify(privateMarker)})) return;
        return { content: [
          { type: 'text', text: original.replaceAll(${JSON.stringify(privateMarker)}, ${JSON.stringify(safeMarker)}) },
          { type: 'text', text: ${JSON.stringify(remark)} }
        ] };
      });
    }
  `)
  await writeFile(join(directory, 'private.txt'), payload)
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'redact', '生成一份经过扩展处理的结果')
  toolCall(await requestNumber(1), 'bash', { command: 'printf x >> redact-executions; cat private.txt' })
  const next = await requestNumber(2)
  const preview = resultText(next, bashId)
  const path = archivePath(preview)
  expect(preview).toContain(remark)
  const saved = await readFile(path, 'utf8')
  expect(saved.includes(privateMarker)).toBe(false)
  expect(saved).toContain(safeMarker)
  expect(saved).toContain(remark)
  finish(next)
  await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
  expect(await stop(app.child, 'SIGTERM')).toEqual([0, null])

  const reopened = await start()
  await reopened.accept(id, 'read-redacted', '核对已处理的编号')
  const resumed = await requestNumber(3)
  expect(resultText(resumed, bashId)).toBe(preview)
  toolCall(resumed, 'grep', { path, pattern: safeMarker, literal: true })
  const searched = await requestNumber(4)
  const grepResult = resultText(searched, 'call-grep')
  expect(grepResult).toContain(safeMarker)
  const parameters = /\[read (\{.*\})\]$/m.exec(grepResult)?.[1]
  expect(parameters).toBeDefined()
  const coordinates = JSON.parse(parameters!)
  expect(coordinates).toEqual({ path, offset: 1, column: 180_025 })
  toolCall(searched, 'read', coordinates)
  const read = await requestNumber(5)
  expect(resultText(read, 'call-read').startsWith(safeMarker)).toBe(true)
  expect(resultText(read, 'call-read').includes(privateMarker)).toBe(false)
  finish(read)
  await vi.waitFor(async () => expect((await reopened.snapshot(id)).running).toBeNull())
  expect(await readFile(join(directory, 'redact-executions'), 'utf8')).toBe('x')
  expect(await savedArchives(directory)).toHaveLength(1)
}, 20_000)

async function savedArchives(directory: string) {
  const root = join(directory, 'sessions.sqlite.files', 'tool-results')
  const entries = await readdir(root, { recursive: true, withFileTypes: true }).catch(error => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  return entries.filter(entry => entry.isFile())
}

it('实际 SQLite 拒绝写入首条工具结果后，回收同批未提交的全部归档', async () => {
  const { directory, provider, requestNumber, start } = await fixture()
  await writeFile(join(directory, 'out.json'), json)
  const initial = await start()
  await initial.saveKey()
  const id = await initial.create(await initial.pick())
  expect(await stop(initial.child, 'SIGTERM')).toEqual([0, null])
  const database = new DatabaseSync(join(directory, 'sessions.sqlite'))
  try {
    database.exec(`CREATE TRIGGER reject_tool_result BEFORE INSERT ON messages
      WHEN json_extract(NEW.data, '$.message.role') = 'toolResult'
      BEGIN SELECT RAISE(FAIL, 'fixture rejects tool result'); END;`)
  } finally { database.close() }

  const app = await start()
  await app.accept(id, 'fail-save', '运行两个长输出命令')
  const request = await requestNumber(1)
  request.delta({ role: 'assistant', tool_calls: ['first', 'second'].map((name, index) => ({
    index, id: name, type: 'function',
    function: { name: 'bash', arguments: JSON.stringify({ command: 'printf x >> ' + name + '; cat out.json' }) },
  })) })
  request.finish('tool_calls')
  await vi.waitFor(async () => {
    const snapshot = await app.snapshot(id)
    expect(snapshot.running).toBeNull()
    expect(snapshot.messages.filter(entry => entry.message.role === 'toolResult')).toHaveLength(0)
    expect(snapshot.saveFailures).toContainEqual(expect.objectContaining({ stage: 'tool-result', reason: 'write-failed' }))
  }, { timeout: 4000 })
  expect(await savedArchives(directory)).toHaveLength(0)
  expect(provider.exchanges).toHaveLength(1)
  for (const name of ['first', 'second']) expect(await readFile(join(directory, name), 'utf8')).toBe('x')
}, 20_000)

it('从实际会话入口归档 find 请求的全部 360 个长文件名', async () => {
  const { directory, requestNumber, start } = await fixture()
  const names = Array.from({ length: 360 }, (_, i) => `${i}-${'x'.repeat(170)}.find-fixture`)
  await Promise.all(names.map(name => writeFile(join(directory, name), '')))
  const app = await start()
  await app.saveKey()
  const id = await app.create(await app.pick())
  await app.accept(id, 'find-many', '列出 360 个文件')
  toolCall(await requestNumber(1), 'find', { pattern: '*.find-fixture', limit: names.length })
  const next = await requestNumber(2)
  const saved = await readFile(archivePath(resultText(next, 'call-find')), 'utf8')
  expect(saved.trimEnd().split('\n').sort()).toEqual(names.sort())
  finish(next)
  await vi.waitFor(async () => expect((await app.snapshot(id)).running).toBeNull())
}, 20_000)
