import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { watch } from 'node:fs'
import * as fs from 'node:fs/promises'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { createTools } from '../src/tools.js'
import { createLocalTools, type FileVersions } from '../src/local-tools.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { ToolResultRetention } from '../src/tool-result-retention.js'

vi.mock('node:fs/promises', { spy: true })

let cwd: string
let runtime: ToolRuntime
let versions: Map<string, FileVersions>

beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), 'agent-tool-test-'))
  runtime = new ToolRuntime()
  versions = new Map()
})

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  await runtime.close()
  await rm(cwd, { recursive: true, force: true })
})

function tool(name: string, sessionId = 'thread-a', toolResultsRoot?: string) {
  let sessionVersions = versions.get(sessionId)
  if (!sessionVersions) versions.set(sessionId, sessionVersions = new Map())
  const tools = createTools(runtime, { web_search: async () => 'search', web_fetch: async () => 'fetch' }, cwd, sessionId, toolResultsRoot, sessionVersions)
  return tools.find(tool => tool.name === name)!.execute
}

function context(signal = new AbortController().signal) {
  return { signal, recordDetails: (_details: unknown) => {} }
}

it('reads UTF-8 lines from task cwd and from an absolute path', async () => {
  await writeFile(join(cwd, 'note.txt'), '甲\r\n乙\r\n丙\r\n丁\r\n')
  const read = tool('read')
  expect(await read({ path: 'note.txt', offset: 2, limit: 2 }, context())).toContain('乙\n丙')
  expect(await read({ path: join(cwd, 'note.txt'), offset: 4 }, context())).toContain('丁')
  await expect(read({ path: 'note.txt', offset: 1.5 }, context())).rejects.toThrow('offset')
  await expect(read({ path: 'note.txt', offset: 5 }, context())).rejects.toThrow('offset')
})

it.each(['png', 'jpeg', 'webp'] as const)('returns original %s bytes even when the file has no extension', async format => {
  const path = join(cwd, 'capture')
  const source = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).toFormat(format).toBuffer()
  await writeFile(path, source)
  await expect(tool('read')({ path: 'capture' }, context())).resolves.toEqual([
    { type: 'text', text: expect.stringContaining(path) },
    { type: 'image', mimeType: `image/${format}`, data: source.toString('base64') },
  ])
})

it.each(['dimensions', 'encoded size'] as const)('resizes an image that exceeds the %s budget', async condition => {
  const path = join(cwd, 'large.png')
  const source = condition === 'dimensions'
    ? await sharp({ create: { width: 2400, height: 1200, channels: 3, background: 'white' } }).png().toBuffer()
    : await sharp(randomBytes(1400 * 1400 * 3), { raw: { width: 1400, height: 1400, channels: 3 } }).png().toBuffer()
  if (condition === 'encoded size') expect(source.length).toBeGreaterThan(4 * 1024 * 1024)
  await writeFile(path, source)
  const output = await tool('read')({ path }, context())
  const image = typeof output === 'string' ? undefined : output.find(block => block.type === 'image')
  expect(image?.type).toBe('image')
  if (image?.type !== 'image') throw new Error('missing Read image')
  expect(image.data.length).toBeLessThanOrEqual(512 * 1024)
  const resized = sharp(Buffer.from(image.data, 'base64'))
  const { width, height, format } = await resized.metadata()
  expect(image.mimeType).toBe(`image/${format}`)
  expect(Math.max(width!, height!)).toBeLessThanOrEqual(2000)
  expect(width).toBe(condition === 'dimensions' ? 2 * height! : height)
  await resized.stats()
  expect((await readFile(path)).equals(source)).toBe(true)
})

it('returns a decoding error and records no successful read for a truncated image', async () => {
  const path = join(cwd, 'broken.png')
  const source = await sharp({ create: { width: 16, height: 16, channels: 3, background: 'red' } }).png().toBuffer()
  await writeFile(path, source.subarray(0, 40))
  const recordDetails = vi.fn()
  await expect(tool('read')({ path }, { ...context(), recordDetails })).rejects.toThrow(/Could not decode.*broken\.png/)
  expect(recordDetails).not.toHaveBeenCalled()
})

it('bounds the source file read for an oversized image', async () => {
  const path = join(cwd, 'huge.png')
  await writeFile(path, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
  await truncate(path, 50 * 1024 * 1024 + 1)
  const recordDetails = vi.fn()
  await expect(tool('read')({ path }, { ...context(), recordDetails })).rejects.toThrow(/Source image exceeds 50 MiB/)
  expect(recordDetails).not.toHaveBeenCalled()
})

it('records the resolved path of an empty read and omits a failed read', async () => {
  const path = join(cwd, 'empty.txt')
  await writeFile(path, '')
  await mkdir(join(cwd, 'nested'))
  const details: unknown[] = []
  const execution = { ...context(), recordDetails: (value: unknown) => details.push(value) }
  const read = tool('read')
  expect(await read({ path: 'nested/../empty.txt' }, execution)).toBe('')
  await expect(read({ path: 'empty.txt', offset: 2 }, execution)).rejects.toThrow('offset')
  expect(details).toEqual([{ kind: 'read', path: await realpath(path) }])
})

it('shows the next offset for a caller-limited read and preserves a final newline at EOF', async () => {
  await writeFile(join(cwd, 'note.txt'), 'first\nsecond\n')
  const read = tool('read')
  expect(await read({ path: 'note.txt', limit: 1 }, context())).toMatch(/^first[\s\S]*offset=2/)
  expect(await read({ path: 'note.txt', offset: 2 }, context())).toBe('second\n')
})

it('keeps read output within the limit without returning a partial line', async () => {
  await writeFile(join(cwd, 'note.txt'), '完整一行\n' + '汉'.repeat(20000) + '\n第三行\n')
  const output = await tool('read')({ path: 'note.txt' }, context())
  expect(output).toContain('完整一行')
  expect(output).toContain('offset=2')
  expect(output).not.toContain('汉')
  expect(output).not.toContain('第三行')
})

it('resumes an oversized UTF-8 line without losing bytes or splitting characters', async () => {
  const json = JSON.stringify({ log: '汉😀'.repeat(20_000), marker: 'EOF-981' })
  await writeFile(join(cwd, 'note.json'), 'first\r\n' + json + '\r\nnext\r\n')
  const read = tool('read')
  const parts: string[] = []
  let column = 1
  for (let attempt = 0; attempt < 4; attempt++) {
    const output = await read({ path: 'note.json', offset: 2, column, limit: 1 }, context())
    expect(typeof output).toBe('string')
    const [content, notice = ''] = String(output).split('\n\n')
    parts.push(content)
    const resume = /offset=2 column=(\d+)/.exec(notice)
    if (!resume) {
      expect(notice).toContain('offset=3')
      break
    }
    expect(Buffer.byteLength(String(output))).toBeLessThanOrEqual(50 * 1024)
    expect(Number(resume[1])).toBe(column + Buffer.byteLength(content))
    column = Number(resume[1])
  }
  expect(parts.join('')).toBe(json)
  expect(await read({ path: 'note.json', offset: 3 }, context())).toBe('next\n')
  await expect(read({ path: 'note.json', offset: 2, column: 10 }, context())).rejects.toThrow('column')
})

it('creates missing parent directories and accepts an empty overwrite', async () => {
  const write = tool('write')
  const path = join(cwd, 'notes', 'note.txt')
  expect(await write({ path: 'notes/note.txt', content: '青禾\n' }, context())).toContain(path)
  expect(await readFile(path, 'utf8')).toBe('青禾\n')
  await write({ path, content: '' }, context())
  expect(await readFile(path)).toHaveLength(0)
})

it('matches edits against the original file and preserves untouched CRLF and BOM', async () => {
  const path = join(cwd, 'note.txt')
  await writeFile(path, '\uFEFF状态：开发中  \r\n负责人：青禾\r\n保留  \r\n')
  await tool('read')({ path }, context())
  const result = await tool('edit')({
    path: 'note.txt',
    edits: [
      { oldText: '状态：开发中\n负责人：青禾', newText: '状态：测试中\n负责人：松柏' },
      { oldText: '保留  ', newText: '仍保留  ' },
    ],
  }, context())
  expect(result).toContain('2')
  expect(await readFile(path, 'utf8')).toBe('\uFEFF状态：测试中\r\n负责人：松柏\r\n仍保留  \r\n')
})

it('uses an exact edit candidate before considering space-only fallback candidates', async () => {
  const path = join(cwd, 'note.txt')
  await writeFile(path, '标题  \n正文\n标题\n正文\n')
  await tool('read')({ path }, context())
  await tool('edit')({ path, edits: [{ oldText: '标题\n正文', newText: '替换' }] }, context())
  expect(await readFile(path, 'utf8')).toBe('标题  \n正文\n替换\n')
})

it('uses the unique tab-trimmed candidate while preserving mixed line endings and BOM', async () => {
  const path = join(cwd, 'note.txt')
  await writeFile(path, '\uFEFF保留\n标题\t\r\n正文\r不动\r尾行')
  await tool('read')({ path }, context())
  const result = await tool('edit')({ path, edits: [
    { oldText: '尾行', newText: '尾行\n末尾' },
    { oldText: '标题\n正文', newText: '新标题\n新正文' },
  ] }, context())
  expect(result).toContain('Replacements: 2')
  expect(await readFile(path)).toEqual(Buffer.from('\uFEFF保留\n新标题\r\n新正文\r不动\r尾行\r末尾'))
})

it('reports the number and final line ranges for exact replaceAll and the original line of a deletion', async () => {
  const path = join(cwd, 'note.txt')
  await writeFile(path, 'xylophone x\nremove\nx\nx\nx\nx\n')
  await tool('read')({ path }, context())
  const result = await tool('edit')({ path, edits: [
    { oldText: 'remove\n', newText: '' },
    { oldText: 'x', newText: 'a\nb', replaceAll: true },
  ] }, context())
  expect(result).toContain('Replacements: 7')
  expect(result).toMatch(/1[–—-]2/)
  expect(result).toMatch(/original line 2/)
  expect(result).toMatch(/and \d+ more/)
  expect(await readFile(path)).toEqual(Buffer.from('a\nbylophone a\nb\na\nb\na\nb\na\nb\na\nb\n'))
})

it.each([
  { edits: [{ oldText: 'a', newText: 'X', replaceAll: 'true' }], reason: /do not match the schema/ },
  { edits: [{ oldText: 'a\n', newText: 'X', replaceAll: true }], reason: /was not found/ },
  { edits: [{ oldText: 'a', newText: 'X', replaceAll: true }, { oldText: 'ab', newText: 'Y' }], reason: /overlap/ },
])('leaves the original bytes intact when replaceAll fails with $reason', async ({ edits, reason }) => {
  const path = join(cwd, 'note.txt')
  const original = Buffer.from('\uFEFFa\t\r\nab\n')
  await writeFile(path, original)
  await tool('read')({ path }, context())
  await expect(tool('edit')({ path, edits }, context())).rejects.toThrow(reason)
  expect(await readFile(path)).toEqual(original)
})

it('reports the first five exact match lines and the total, with replaceAll guidance', async () => {
  const path = join(cwd, 'note.txt')
  const original = Buffer.from('abc\nabc\r\nabc\nabc\nabc\nabc\n')
  await writeFile(path, original)
  await tool('read')({ path }, context())
  await expect(tool('edit')({ path, edits: [{ oldText: 'abc', newText: 'X' }] }, context()))
    .rejects.toThrow(/6[\s\S]*1[、,， ]+2[、,， ]+3[、,， ]+4[、,， ]+5[\s\S]*replaceAll/)
  expect(await readFile(path)).toEqual(original)
})

it('keeps missing-match hints bounded and attaches original text only when it is readable', async () => {
  const path = join(cwd, 'note.txt')
  const original = Buffer.from(Array.from({ length: 3 }, (_, index) => [
    `before-${index}`, '\tx '.repeat(150) + 'hidden-tail', '\tfunction matchMe()', `secret-${index}`, `after-${index}`,
  ].join('\n')).join('\n'))
  await writeFile(path, original)
  const args = { path, edits: [{ oldText: '    function matchMe()', newText: 'new' }] }
  const { read, edit } = createLocalTools(runtime)
  const cwdContext = { cwd, signal: new AbortController().signal }
  await read({ path }, cwdContext)
  await expect(edit(args, cwdContext)).rejects.toThrow(/Candidate lines[\s\S]*3[\s\S]*offset=1[\s\S]*limit=5/)
  await expect(edit(args, cwdContext)).rejects.not.toThrow(/secret|before-|matchMe/)
  const previewError = await edit(args, { ...cwdContext, canReadEditPreview: async () => true }).catch(error => error as Error)
  expect(previewError).toBeInstanceOf(Error)
  const message = (previewError as Error).message
  expect(message).toContain('→function·matchMe()')
  expect(message).toContain('secret-0')
  expect(message).not.toMatch(/secret-2|hidden-tail/)
  expect(Math.max(...message.split('\n').map(line => line.length))).toBeLessThanOrEqual(200)
  expect(await readFile(path)).toEqual(original)
})

it.each([
  ['标题  \n正文\n标题   \n正文\n', [{ oldText: '标题\n正文', newText: '替换' }], /must match once/],
  ['“青禾”\n', [{ oldText: '"青禾"', newText: '替换' }], /was not found/],
  ['foobar\n', [{ oldText: 'foo\t', newText: 'X' }], /was not found/],
  ['abc\n', [{ oldText: 'ab', newText: 'X' }, { oldText: 'bc', newText: 'Y' }], /overlap/],
  ['abc\n', [{ oldText: 'abc', newText: 'abc' }], /did not change/],
  ['abc\r\nabc\n', [{ oldText: 'abc', newText: 'X' }], /must match once/],
] as const)('protects the original bytes when an edit fails for %j', async (original, edits, error) => {
  const path = join(cwd, 'note.txt')
  await writeFile(path, original)
  await tool('read')({ path }, context())
  await expect(tool('edit')({ path, edits: edits.map(edit => ({ ...edit })) }, context())).rejects.toThrow(error)
  expect(await readFile(path, 'utf8')).toBe(original)
})

it('returns Bash stdout, stderr and the actual exit code', async () => {
  await writeFile(join(cwd, 'note.txt'), '青禾')
  const bash = tool('bash')
  const output = await bash({ command: 'cat note.txt; printf " stderr" >&2' }, context())
  expect(output).toContain('青禾')
  expect(output).toContain('stderr')
  expect(output).toContain('Exit code 0')
  await expect(bash({ command: 'printf "partial"; exit 7' }, context())).rejects.toThrow(/partial[\s\S]*Exit code 7/)
})

it('captures stdout and stderr directly to one file in Bash write order', async () => {
  vi.stubEnv('SI_TEST_NODE', process.execPath)
  await writeFile(join(cwd, 'capture.cjs'), `
    const assert = require('node:assert/strict')
    const { fstatSync, writeSync } = require('node:fs')
    const stdout = fstatSync(1), stderr = fstatSync(2)
    assert.ok(stdout.isFile() && stderr.isFile())
    assert.deepEqual([stdout.dev, stdout.ino], [stderr.dev, stderr.ino])
    writeSync(1, 'A')
    writeSync(2, 'B')
    writeSync(1, 'C\\x1b[3')
    writeSync(2, '1')
    writeSync(1, 'm正文')
  `)
  await expect(tool('bash')({ command: '"$SI_TEST_NODE" capture.cjs' }, context())).resolves.toBe('ABC正文\nExit code 0')
})

it('sets no-color defaults for Bash and strips forced color from both streams', async () => {
  vi.stubEnv('FORCE_COLOR', '3')
  vi.stubEnv('NO_COLOR', '')
  const output = await tool('bash')({
    command: [
      'printf "%s/%s\\n" "$NO_COLOR" "${FORCE_COLOR-unset}"',
      "printf '\\033[31m青禾\\033[0m\\033[K\\t%s\\n' '\\x1b'",
      "printf '\\033[32m错误\\033[0m\\n' >&2",
    ].join('; '),
  }, context())
  expect(output).toBe('1/unset\n青禾\t\\x1b\n错误\n\nExit code 0')
  expect(process.env.FORCE_COLOR).toBe('3')
  expect(process.env.NO_COLOR).toBe('')
})

it.each([
  ["grep 'one|two' /dev/null", 'Exit code 1 (No matches found)'],
  ['diff /dev/null note.txt', 'Exit code 1 (Files differ)'],
  ['false && grep missing /dev/null', 'Exit code 1'],
  ['printf x | grep missing', 'Exit code 1'],
  ['grep missing /dev/null\nexit 1', 'Exit code 1'],
  ['grep missing /dev/null < absent.txt', 'Exit code 1'],
  ['exit 1', 'Exit code 1'],
  ['./not-executable', 'Exit code 126 (Usually means the command could not be executed)'],
  ['si-missing-command-for-test', 'Exit code 127 (Usually means the command was not found)'],
  ['exit 137', 'Exit code 137 (May indicate SIGKILL, including an out-of-memory kill. The program can also return 137 directly.)'],
  ['exit 139', 'Exit code 139 (May indicate SIGSEGV. The program can also return 139 directly.)'],
  ['kill -KILL $$', 'Process terminated by SIGKILL (Forcibly terminated)'],
  ['ulimit -c 0; kill -SEGV $$', 'Process terminated by SIGSEGV (Segmentation fault, usually due to invalid memory access)'],
])('Bash reports the actual failure and supported explanation for %s', async (command, status) => {
  await writeFile(join(cwd, 'note.txt'), 'note\n')
  await writeFile(join(cwd, 'not-executable'), '#!/bin/bash\n', { mode: 0o600 })
  const error = await tool('bash')({ command }, context()).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error.message.split('\n').at(-1)).toBe(status)
})

const standardRg = ['/usr/bin/rg', '/bin/rg', '/opt/homebrew/opt/ripgrep/bin/rg', '/usr/local/opt/ripgrep/bin/rg'].find(installed)
it.skipIf(!standardRg)('explains exit code 1 from a recognized rg installation', async () => {
  vi.stubEnv('PATH', dirname(standardRg!))
  await expect(tool('bash')({ command: 'rg missing /dev/null' }, context())).rejects.toThrow('Exit code 1 (No matches found)')
})

it('ends the Bash process group on timeout and reports existing output', async () => {
  const command = "printf '\\033[31mpartial\\033[0m'; (sleep 0.6; touch survived) & wait"
  await expect(tool('bash')({ command, timeout: 0.1 }, context())).rejects.toThrow('partial\nTimed out after 0.1 seconds')
  await new Promise(resolve => setTimeout(resolve, 650))
  await expect(readFile(join(cwd, 'survived'))).rejects.toHaveProperty('code', 'ENOENT')
})

it('默认前台时限为 240 秒，终止真实进程组并保留输出', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
  const controller = new AbortController()
  const ready = Promise.withResolvers<void>()
  const watcher = watch(cwd, (_event, filename) => { if (filename === 'ready') ready.resolve() })
  const output = tool('bash')({
    command: 'printf partial; (while [[ ! -f go ]]; do sleep 0.01; done; touch survived) & echo "$!" > child; touch ready; wait',
  }, context(controller.signal))
  const result = output.catch(error => error)
  try {
    await Promise.race([ready.promise, result.then(() => { throw new Error('命令在就绪前退出') })])
    const pid = Number(await readFile(join(cwd, 'child'), 'utf8'))
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(239_999)
    expect(() => process.kill(pid, 0)).not.toThrow()
    await vi.advanceTimersByTimeAsync(1)
    expect(await result).toMatchObject({ message: expect.stringMatching(/partial[\s\S]*Timed out after 240 seconds/) })
    await writeFile(join(cwd, 'go'), '')
    await expect(readFile(join(cwd, 'survived'))).rejects.toHaveProperty('code', 'ENOENT')
  } finally {
    controller.abort()
    await result
    watcher.close()
    vi.useRealTimers()
  }
  await vi.waitFor(async () => {
    const pid = Number(await readFile(join(cwd, 'child'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  })
})

it('后台 Bash 启动后脱离原轮次，同会话可读日志及重复停止', async () => {
  const controller = new AbortController()
  const command = 'echo "$$" > pid; printf "\\033[31mready\\033[0m\\n" >&2; sleep 60'
  const started = await tool('bash')({ command, background: true, timeout: 2 }, context(controller.signal))
  const { jobId } = JSON.parse(started)
  expect(JSON.parse(started).message).toBe('Background job started. Use process to check status or logs.')
  controller.abort()
  const manage = (action: string, sessionId = 'thread-a') => tool('process', sessionId)({ action, jobId }, context())
  await vi.waitFor(async () => expect(await manage('log')).toContain('ready'))
  const pid = Number(await readFile(join(cwd, 'pid'), 'utf8'))
  expect(JSON.parse(await manage('status'))).toMatchObject({ jobId, command, status: 'running' })
  expect(JSON.parse(await tool('process')({ action: 'list' }, context()))).toMatchObject([{ jobId }])
  await expect(manage('stop', 'thread-b')).rejects.toThrow('job record unavailable')
  expect(() => process.kill(pid, 0)).not.toThrow()
  const results = await Promise.all([manage('stop'), manage('stop')])
  expect(results[0]).toBe(results[1])
  expect(JSON.parse(results[0]!)).toMatchObject({ jobId, status: 'stopped', signal: 'SIGKILL', reason: 'Stopped' })
  expect(await manage('stop')).toBe(results[0])
  expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  expect(await manage('log')).toBe('ready\n')
})

it('explains a natural background exit in process status', async () => {
  const { jobId } = JSON.parse(await tool('bash')({ command: 'grep missing /dev/null', background: true }, context()))
  await vi.waitFor(async () => expect(JSON.parse(await tool('process')({ action: 'status', jobId }, context()))).toMatchObject({
    jobId, status: 'exited', exitCode: 1, signal: null, reason: 'Exit code 1 (No matches found)',
  }))
})

it.each(['./grep', 'grep', '\u00a0grep'])('reports the real exit of a workspace script invoked as %s in both modes', async command => {
  vi.stubEnv('PATH', cwd + ':' + process.env.PATH)
  // A non-breaking space is part of a Bash command name, even though JS trim removes it.
  const path = join(cwd, command)
  if (command === '\u00a0grep') vi.stubEnv('PATH', cwd + ':/usr/bin:/bin')
  await writeFile(path, '#!/bin/bash\nprintf "script error\\n" >&2\nexit 1\n', { mode: 0o700 })
  const bash = tool('bash')
  const error = await bash({ command }, context()).catch(error => error)
  expect(error.message).toBe('script error\n\nExit code 1')
  const { jobId } = JSON.parse(await bash({ command, background: true }, context()))
  await vi.waitFor(async () => {
    const status = JSON.parse(await tool('process')({ action: 'status', jobId }, context()))
    expect(status).toMatchObject({ status: 'exited', exitCode: 1, signal: null })
    expect(status.reason).toBeUndefined()
  })
})

it('strips raw and UTF-8 CSI and OSC in both modes', async () => {
  const command = [
    "printf '\\233'; sleep 0.05; printf '31m\\345'",
    "sleep 0.05; printf '\\233\\233\\2330m\\302\\23332m绿\\302\\2330m'",
    "printf '\\033]10;#ff00'; sleep 0.05; printf 'ff\\007色\\033]110\\033'",
    "sleep 0.05; printf '\\\\'; printf '\\n'",
  ].join('; ')
  const bash = tool('bash')
  await expect(bash({ command }, context())).resolves.toBe('四绿色\n\nExit code 0')
  const { jobId } = JSON.parse(await bash({ command, background: true }, context()))
  await vi.waitFor(async () => {
    expect(JSON.parse(await tool('process')({ action: 'status', jobId }, context()))).toMatchObject({ status: 'exited', exitCode: 0 })
  })
  await expect(tool('process')({ action: 'log', jobId }, context())).resolves.toBe('四绿色\n')
})

it('preserves error text inside an invalid OSC while stripping complete colors in write order', async () => {
  const command = [
    "printf 'A\\033]10;'",
    'printf error >&2',
    "printf '#ffffff\\007B\\033]10;rgb:ff/ff/ff\\007\\033]11;navy blue\\007\\033]110\\007C'",
  ].join('; ')
  const output = await tool('bash')({ command }, context())
  expect(output).toBe('A\x1b]10;error#ffffff\x07BC\nExit code 0')
})

it.each(['write', 'read', 'close'] as const)('preserves interruption on Bash capture %s failure', async operation => {
  const controller = new AbortController()
  const releaseWrite = Promise.withResolvers<void>()
  const { open } = await vi.importActual<typeof fs>('node:fs/promises')
  const diskError = new Error('磁盘错误')
  vi.mocked(fs.open).mockImplementation(async (path, ...args) => {
    const file = await open(path, ...args)
    if (String(path).includes('/bash-')) {
      if (operation === 'write') {
        vi.spyOn(file, 'write').mockImplementation(async () => {
          await releaseWrite.promise
          throw diskError
        })
      } else if (operation === 'read') {
        vi.spyOn(file, 'read').mockRejectedValueOnce(diskError)
      } else {
        const close = file.close.bind(file)
        vi.spyOn(file, 'close').mockImplementationOnce(async () => {
          await close()
          throw diskError
        })
      }
    }
    return file
  })
  const output = tool('bash')({
    command: "printf '\\033[31mpartial\\033[0m'; touch ready; sleep 30",
  }, context(controller.signal)).catch(error => error)
  try {
    await vi.waitFor(() => readFile(join(cwd, 'ready')))
    controller.abort()
    releaseWrite.resolve()
    const expected = {
      write: 'Failed to save Bash output: 磁盘错误',
      read: 'Failed to read Bash output: 磁盘错误',
      close: 'partial',
    }
    expect(await output).toMatchObject({ code: 'interrupted', message: expected[operation] + '\nTask cancelled' })
  } finally {
    controller.abort()
    releaseWrite.resolve()
    await output
    vi.mocked(fs.open).mockReset()
  }
})

it('后台 Bash 启动失败和启动中取消时不登记任务', async () => {
  const controller = new AbortController()
  const starting = tool('bash')({ command: 'sleep 60', background: true, timeout: 1 }, context(controller.signal))
  controller.abort()
  await expect(starting).rejects.toHaveProperty('code', 'interrupted')
  const tools = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, join(cwd, 'missing'), 'thread-a')
  await expect(tools.find(tool => tool.name === 'bash')!.execute({ command: 'pwd', background: true }, context())).rejects.toThrow('ENOENT')
  expect(await tool('process')({ action: 'list' }, context())).toBe('[]')
})

it('后台时限与退出码可查询，日志仅保留最近 50 KiB', async () => {
  const bash = tool('bash')
  const status = async (jobId: string) => JSON.parse(await tool('process')({ action: 'status', jobId }, context()))
  const { jobId: timed } = JSON.parse(await bash({ command: "printf '\\033[31mready\\033[0m'; sleep 30", background: true, timeout: 0.2 }, context()))
  const { jobId: exited } = JSON.parse(await bash({
    command: 'echo first; yes 汉 | head -n 15000; echo last; exit 7', background: true,
  }, context()))
  await vi.waitFor(async () => {
    expect(await status(timed)).toMatchObject({ status: 'stopped', reason: 'Timed out after 0.2 seconds' })
    expect(await status(exited)).toMatchObject({ status: 'exited', exitCode: 7 })
  })
  const log = await tool('process')({ action: 'log', jobId: exited }, context())
  expect(Buffer.byteLength(log)).toBeLessThanOrEqual(50 * 1024)
  expect(log).toContain('last')
  expect(log).not.toMatch(/first|�/)
  expect(await tool('process')({ action: 'log', jobId: timed }, context())).toBe('ready')
})

it('后台日志去掉跨块颜色码并保留交错输出中的 UTF-8 字符', async () => {
  vi.stubEnv('FORCE_COLOR', '3')
  const command = [
    'printf "%s/%s\\n" "$NO_COLOR" "${FORCE_COLOR-unset}"',
    "printf '\\033'",
    "sleep 0.05; printf '\\033[32mX\\033[0m' >&2",
    "sleep 0.05; printf '[31m\\xe6'",
    "sleep 0.05; printf '\\xb1\\x89\\033[0m'",
  ].join('; ')
  const { jobId } = JSON.parse(await tool('bash')({ command, background: true }, context()))
  const manage = (action: string) => tool('process')({ action, jobId }, context())
  await vi.waitFor(async () => expect(JSON.parse(await manage('status'))).toMatchObject({ status: 'exited', exitCode: 0 }))
  const log = await manage('log')
  expect(log).toBe('1/unset\nX汉')
})

it('stops a running Bash process group when the service closes', async () => {
  const output = tool('bash')({
    command: "printf '\\033[32mstarted\\033[0m'; touch ready; (sleep 0.6; touch survived) & wait",
  }, context())
  const result = expect(output).rejects.toThrow(/^started\nServer shutting down$/)
  await vi.waitFor(async () => { await readFile(join(cwd, 'ready')) })
  await runtime.close()
  await result
  await delay(650)
  await expect(readFile(join(cwd, 'survived'))).rejects.toHaveProperty('code', 'ENOENT')
})

it.each(['foreground', 'timeout', 'background'] as const)('finishes Bash with a detached descendant (%s)', async mode => {
  vi.stubEnv('SI_TEST_NODE', process.execPath)
  await writeFile(join(cwd, 'detach.cjs'), `
    const { spawn } = require('node:child_process')
    const { writeFileSync } = require('node:fs')
    const code = process.argv[2] === 'noisy'
      ? 'const timer = setInterval(() => console.log("tick"), 35); setTimeout(() => console.log("late"), 750); setTimeout(() => clearInterval(timer), 1600)'
      : 'setTimeout(() => {}, 3000)'
    const child = spawn(process.execPath, ['-e', code], { detached: true, stdio: 'inherit' })
    writeFileSync('descendant', String(child.pid))
    child.unref()
    console.log('done')
  `)
  const deadline = new AbortController()
  const timeout = mode === 'timeout'
  const background = mode === 'background'
  const command = timeout ? '"$SI_TEST_NODE" detach.cjs noisy; sleep 30' : '"$SI_TEST_NODE" detach.cjs'
  const output = tool('bash')(background
    ? { command: command + ' noisy', background }
    : { command, timeout: timeout ? 0.45 : 2 }, context()).catch(error => error)
  try {
    if (background) {
      const { jobId } = JSON.parse(await output)
      await vi.waitFor(async () => {
        expect(JSON.parse(await tool('process')({ action: 'status', jobId }, context()))).toMatchObject({
          status: 'exited', exitCode: 0, signal: null,
        })
      }, { timeout: 700 })
      expect(await tool('process')({ action: 'log', jobId }, context())).toContain('done\n')
      return
    }
    const result = await Promise.race([output, delay(1200, 'still waiting', { signal: deadline.signal })])
    if (timeout) {
      expect(result).toMatchObject({ message: expect.stringMatching(/done[\s\S]*Timed out after 0\.45 seconds/) })
      expect(result.message).not.toContain('late')
    } else {
      expect(result).toBe('done\n\nExit code 0')
    }
  } finally {
    deadline.abort()
    const pid = await readFile(join(cwd, 'descendant'), 'utf8').catch(() => '')
    if (pid) {
      try { process.kill(Number(pid), 'SIGKILL') }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error }
    }
    await output
  }
})

it('keeps Bash tail output, saves the complete bytes and cleans up on runtime close', async () => {
  const output = await tool('bash')({ command: 'echo first; yes filler | head -n 9000; echo last' }, context())
  expect(output).toContain('last')
  expect(output).not.toContain('first')
  const path = output.match(/Full output saved to (.+)/)![1]!
  expect(await readFile(path, 'utf8')).toBe('first\n' + 'filler\n'.repeat(9000) + 'last\n')
  await runtime.close()
  await expect(readFile(path)).rejects.toHaveProperty('code', 'ENOENT')
})

it('exposes the full Bash capture with the exit state to result retention without publishing the temporary path', async () => {
  const recordOutput = vi.fn()
  const error = await runtime.bash('echo first; yes filler | head -n 30000; echo last; exit 7', cwd, context().signal,
    undefined, 'thread-a', { record: recordOutput }).catch(error => error)
  expect(error).toBeInstanceOf(Error)
  expect(error.message).toContain('Exit code 7')
  expect(recordOutput).toHaveBeenCalledTimes(1)
  const { source: { path, size }, status } = recordOutput.mock.calls[0][0]
  expect(status).toBe('Exit code 7')
  expect(error.message).not.toContain(path)
  await runtime.releaseSession('thread-a')
  const raw = await readFile(path)
  expect(raw.length).toBe(size)
  expect(raw.toString()).toBe('first\n' + 'filler\n'.repeat(30000) + 'last\n\nExit code 7')
})

it('releases only the outgoing session’s Bash and web output caches', async () => {
  const output = await tool('bash', 'thread-a')({ command: 'yes filler | head -n 2100' }, context())
  const bash = output.match(/Full output saved to (.+)/)![1]!
  const own = await runtime.saveTemporary('first', 'thread-a')
  const other = await runtime.saveTemporary('second', 'thread-b')
  await runtime.releaseSession('thread-a')
  await expect(readFile(bash)).rejects.toHaveProperty('code', 'ENOENT')
  await expect(readFile(own)).rejects.toHaveProperty('code', 'ENOENT')
  expect(await readFile(other, 'utf8')).toBe('second')
})

it('refuses file writes when the task is already cancelled', async () => {
  const controller = new AbortController()
  controller.abort()
  const path = join(cwd, 'should-not-exist')
  await expect(tool('write')({ path, content: 'test' }, context(controller.signal))).rejects.toThrow()
  await expect(readFile(path)).rejects.toHaveProperty('code', 'ENOENT')
})

function installed(binary: string) {
  try {
    execFileSync(binary, ['--version'], { stdio: 'ignore' })
    return true
  } catch {
    return false
  }
}

it.each(['bash', 'find', 'grep'])('user cancellation stops the real %s process before its delayed file change', async name => {
  const bin = join(cwd, 'bin')
  await mkdir(bin)
  if (name !== 'bash') {
    const binary = name === 'find' ? 'fd' : 'rg'
    await writeFile(join(bin, binary), '#!/bin/bash\n[ "$1" = --version ] && exit 0\ntouch ready\nwhile [[ ! -f go ]]; do :; done\ntouch survived\n', { mode: 0o700 })
    vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  }
  const controller = new AbortController()
  const args = name === 'bash' ? { command: "printf '\\033[31mpartial\\033[0m'; touch ready; while [[ ! -f go ]]; do :; done; touch survived" } : { pattern: 'anything' }
  const ready = Promise.withResolvers<void>()
  const watcher = watch(cwd, (_event, filename) => {
    if (filename === 'ready') void readFile(join(cwd, 'ready')).then(() => ready.resolve(), ready.reject)
  })
  watcher.on('error', ready.reject)
  const output = tool(name)(args, context(controller.signal))
  const settled = output.then(() => undefined, error => error)
  try {
    await Promise.race([ready.promise, output.then(() => { throw new Error('工具未通知 ready 就已结束') })])
    controller.abort()
    expect(await settled).toMatchObject({ code: 'interrupted', message: expect.stringMatching(name === 'bash' ? /^partial\nTask cancelled$/ : /Task cancelled/) })
    await writeFile(join(cwd, 'go'), '')
    await expect(readFile(join(cwd, 'survived'))).rejects.toHaveProperty('code', 'ENOENT')
  } finally {
    watcher.close()
    controller.abort()
    await settled
  }
})

it.skipIf(!installed('fd') && !installed('fdfind'))('find applies path globs, reports relative hidden paths and honors nested ignore rules', async () => {
  await mkdir(join(cwd, 'src'))
  await writeFile(join(cwd, 'src', '.gitignore'), 'ignored.txt\n')
  for (const name of ['keep.txt', '.hidden.txt', 'ignored.txt', 'other.md']) {
    await writeFile(join(cwd, 'src', name), '')
  }
  const result = await tool('find')({ pattern: 'src/*.txt' }, context())
  expect(result.split('\n').sort()).toEqual(['src/.hidden.txt', 'src/keep.txt'])
})

it.skipIf(!installed('fd') && !installed('fdfind'))('find keeps long paths up to the requested count and warns only if another path exists', async () => {
  const names = Array.from({ length: 360 }, (_, index) => 'x'.repeat(190) + `-${index}.txt`)
  for (const name of names) await writeFile(join(cwd, name), '')

  const all = await tool('find')({ pattern: '*.txt', limit: 360 }, context())
  expect(Buffer.byteLength(String(all))).toBeGreaterThan(50 * 1024)
  expect(String(all).split('\n').sort()).toEqual(names.sort())
  const limited = await tool('find')({ pattern: '*.txt', limit: 359 }, context())
  const rows = String(limited).split('\n')
  const notice = rows.pop()
  expect(notice).toContain('limit of 359')
  expect(new Set(rows).size).toBe(359)
  expect(names).toEqual(expect.arrayContaining(rows))
})

it('reports fd download failure when an existing binary is unavailable', async () => {
  vi.stubEnv('PATH', cwd)
  const fetch = vi.fn(async () => new Response('unavailable', { status: 503 }))
  vi.stubGlobal('fetch', fetch)
  await expect(tool('find')({ pattern: '*.txt' }, context())).rejects.toThrow(/fd.*503/)
})

it('retains fd partial results and distinguishes an execution failure', async () => {
  const bin = join(cwd, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'fd'), '#!/bin/sh\n[ "$1" = --version ] && exit 0\nprintf "known.txt\\000"; echo "read failed" >&2; exit 2\n', { mode: 0o700 })
  vi.stubEnv('PATH', bin)
  await expect(tool('find')({ pattern: '*.txt' }, context())).rejects.toThrow(/Partial results[\s\S]*known.txt[\s\S]*fd.*read failed/)
})

it('rejects altered release bytes before extracting a search executable', async () => {
  vi.stubEnv('PATH', cwd)
  vi.stubGlobal('fetch', async () => new Response('not the pinned bytes'))
  await expect(tool('find')({ pattern: '*.txt' }, context())).rejects.toThrow(/fd.*checksum mismatch/)
})

it.skipIf(!installed('rg'))('grep distinguishes matched lines from context and stops at the global limit', async () => {
  await writeFile(join(cwd, 'note.txt'), 'before\n-Hit.\nafter\n-hitX\n-hit.\n')
  const result = await tool('grep')({
    pattern: '-hit.', path: 'note.txt', literal: true, ignoreCase: true, context: 1, limit: 1,
  }, context())
  expect(result).toContain('note.txt-1- before\nnote.txt:2: -Hit.\nnote.txt-3- after')
  expect(result).not.toContain('note.txt:5:')
  expect(result).toContain('limit of 1')
  await expect(tool('grep')({ pattern: '[', path: 'note.txt' }, context())).rejects.toThrow(/rg/)
  expect(await tool('grep')({ pattern: '不存在', path: 'note.txt' }, context())).toContain('No matches')
})


it.skipIf(!installed('rg')).each([
  { name: 'LF', before: 'before\n', bom: '', archive: false, line: 2 },
  { name: 'CRLF', before: 'before\r\n', bom: '', archive: false, line: 2 },
  { name: 'CR', before: 'one\rtwo\r', bom: '', archive: false, line: 3 },
  { name: 'ordinary BOM', before: '', bom: '\uFEFF', archive: false, line: 1 },
  { name: 'archived BOM', before: '', bom: '\uFEFF', archive: true, line: 1 },
])('grep locates a long Unicode line by the exact read byte column ($name)', async ({ before, bom, archive, line }) => {
  const marker = 'KNOWN-LONG-MARKER'
  const prefix = '甲😀'.repeat(10_000)
  const body = bom + before + prefix + marker + '乙🙂'.repeat(1_000) + marker
  const root = archive ? join(cwd, 'tool-results') : undefined
  const path = root ? await new ToolResultRetention(root).saveText('thread-a', body) : join(cwd, 'source.txt')
  if (!root) await writeFile(path, body)

  const grep = tool('grep', 'thread-a', root)
  const found = await grep({ pattern: marker, path, literal: true }, context())
  expect(String(found)).toContain('甲😀' + marker + '乙🙂')
  const locator = /\[read (\{.*\})\]$/m.exec(String(found))
  expect(locator).not.toBeNull()
  const position = JSON.parse(locator![1]!)
  expect(position).toEqual({ path, offset: line, column: Buffer.byteLength((archive && !before ? bom : '') + prefix) + 1 })
  const page = await tool('read', 'thread-a', root)(position, context())
  expect(String(page).startsWith(marker)).toBe(true)
})

it.each(['timeout', 'failure', 'success'] as const)('T2 %s 原因已确定后再中止，不覆盖实际结果', async kind => {
  const returned = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const run = runtime.run.bind(runtime)
  const controller = new AbortController()
  vi.spyOn(runtime, 'run').mockImplementationOnce(async (...args) => {
    const result = await run(...args)
    returned.resolve()
    await release.promise
    return result
  })
  const output = tool('bash')({ command: kind === 'timeout' ? 'printf 开始处理; sleep 30' : kind === 'failure' ? 'echo 配置文件不存在; exit 1' : 'echo 项目名称：青禾', ...(kind === 'timeout' ? { timeout: 0.05 } : {}) }, context(controller.signal))
  const outcome = output.then(text => ({ text, code: undefined }), error => ({ text: error.message, code: error.code }))
  await returned.promise
  controller.abort()
  release.resolve()
  const result = await outcome
  expect(result.code).toBeUndefined()
  expect(result.text).toMatch(kind === 'timeout' ? /开始处理[\s\S]*Timed out/ : kind === 'failure' ? /配置文件不存在[\s\S]*Exit code 1/ : /项目名称：青禾[\s\S]*Exit code 0/)
})

it.each(['find', 'grep'] as const)('T1.2 %s 中止保留已产生的部分结果', async name => {
  const bin = join(cwd, 'bin')
  await mkdir(bin)
  const row = name === 'find' ? 'src/note.txt\\000' : JSON.stringify({ type: 'match', data: { path: { text: join(cwd, 'note.txt') }, lines: { text: '项目名称：青禾' }, line_number: 1 } }) + '\\n'
  await writeFile(join(bin, name === 'find' ? 'fd' : 'rg'), '#!/bin/bash\n[ "$1" = --version ] && exit 0\nprintf \'%b\' \'' + row + '\'\nwhile :; do :; done\n', { mode: 0o700 })
  vi.stubEnv('PATH', bin + ':' + process.env.PATH)
  const ready = Promise.withResolvers<void>()
  const delimiter = name === 'find' ? 0 : 10
  const run = runtime.run.bind(runtime)
  vi.spyOn(runtime, 'run').mockImplementation((command, args, options) => {
    const stdout = options.stdout
    if (!stdout) return run(command, args, options)
    return run(command, args, {
      ...options,
      stdout(chunk) {
        const result = stdout(chunk)
        if (chunk.includes(delimiter)) ready.resolve()
        return result
      },
    })
  })
  const controller = new AbortController()
  const output = tool(name)({ pattern: '*.txt' }, context(controller.signal))
  const outcome = output.catch(error => error)
  try {
    await Promise.race([ready.promise, output.then(() => { throw new Error('工具未输出匹配项就已结束') })])
    controller.abort()
    expect(await outcome).toMatchObject({ code: 'interrupted', message: expect.stringContaining('note.txt') })
  } finally {
    controller.abort()
    await outcome
  }
})

it('处理工具输出抛错时仍杀死进程，不能让后续取消失效', async () => {
  const entered = Promise.withResolvers<void>()
  const controller = new AbortController()
  let pid: number | undefined
  const output = runtime.run(process.execPath, ['-e', "process.stdout.write(String(process.pid) + '\\n'); setInterval(() => {}, 1000)"], {
    cwd, signal: controller.signal,
    stdout(chunk) { pid = Number(String(chunk).trim()); entered.resolve(); throw new Error('工具输出无法解析') },
  })
  const outcome = output.then(() => 'unexpected success', error => error.message)
  try {
    await entered.promise
    controller.abort()
    expect(await Promise.race([outcome, delay(300).then(() => 'process still running')])).toBe('工具输出无法解析')
  } finally {
    if (pid) { try { process.kill(pid, 'SIGKILL') } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error } }
    await outcome
  }
})

it.each([
  [{ path: '', limit: 2 }, 'a.txt\nB.txt', 'limit=4'],
  [{ limit: 2.9 }, 'a.txt\nB.txt', 'limit=4'],
  [{ limit: 0 }, 'a.txt', 'limit=2'],
  [{ limit: 3 }, 'a.txt\nB.txt\nc.txt', undefined],
])('lists directory entries with limits %j', async (params, expected, notice) => {
  await Promise.all(['c.txt', 'B.txt', 'a.txt'].map(name => writeFile(join(cwd, name), '')))
  const result = await tool('ls')(params, context())
  expect(typeof result).toBe('string')
  const [body, details] = (result as string).split('\n\n')
  expect(body).toBe(expected)
  if (notice) expect(details).toContain(notice)
  else expect(details).toBeUndefined()
})

it('lists only the first 500 entries by default', async () => {
  for (let i = 0; i <= 500; i++) await writeFile(join(cwd, String(i).padStart(3, '0')), '')
  const [body, notice] = String(await tool('ls')({}, context())).split('\n\n')
  expect(body.split('\n')).toHaveLength(500)
  expect(body.split('\n').at(-1)).toBe('499')
  expect(notice).toContain('limit=1000')
})

it('limits a multibyte directory listing to complete lines within 50 KiB', async () => {
  const names = Array.from({ length: 300 }, (_, i) => String(i).padStart(3, '0') + '青禾'.repeat(30))
  for (const name of names) await writeFile(join(cwd, name), '')
  const [body, notice] = String(await tool('ls')({}, context())).split('\n\n')
  const lines = body.split('\n')
  expect(lines.length).toBeLessThan(names.length)
  expect(lines).toEqual(names.slice(0, lines.length))
  expect(Buffer.byteLength(body)).toBeLessThanOrEqual(50 * 1024)
  expect(Buffer.byteLength(body + '\n' + names[lines.length])).toBeGreaterThan(50 * 1024)
  expect(notice).toContain('50 KiB')
})

it('lists hidden files, directory symlinks and empty directories', async () => {
  await mkdir(join(cwd, 'src'))
  await symlink('src', join(cwd, 'link'))
  await symlink('missing', join(cwd, 'broken'))
  await writeFile(join(cwd, '.gitignore'), '')
  expect(await tool('ls')({}, context())).toBe('.gitignore\nlink/\nsrc/')
  expect(await tool('ls')({ path: 'src' }, context())).toContain('Empty directory')
})

it('reports missing, unreadable and non-directory targets', async () => {
  await expect(tool('ls')({ path: 'missing' }, context())).rejects.toThrow('Path does not exist')
  await writeFile(join(cwd, 'file.txt'), '')
  await expect(tool('ls')({ path: 'file.txt' }, context())).rejects.toThrow('Not a directory')
  const locked = join(cwd, 'locked')
  await mkdir(locked, { mode: 0o000 })
  try { await expect(tool('ls')({ path: 'locked' }, context())).rejects.toThrow('Cannot read directory') }
  finally { await chmod(locked, 0o700) }
})
