import { constants } from 'node:fs'
import { access, mkdir, open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { addAbortListener } from 'node:events'
import { homedir } from 'node:os'
import { basename, dirname, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ToolResultMessage } from '@agent-learning/model'
import { imageMimeType, MAX_IMAGE_SOURCE_BYTES, prepareReadImage } from './read-image.js'
import { locateTextMatchPositions, readArchivedToolResult } from './read-tool-result.js'
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, type BashOutputMode, type ToolRuntime } from './tool-runtime.js'
import type { BashParams, EditParams, FindParams, GrepParams, LsParams, ProcessParams, ReadParams, WriteParams } from './tools.js'

export type LocalToolContext = {
  cwd: string
  signal: AbortSignal
  recordFileOperation?: (path: string) => void
  recordOutputFile?: BashOutputMode
}

function nonEmpty(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} 不能为空`)
  return value
}

function integer(value: number, name: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} 必须是大于等于 ${minimum} 的整数`)
  return value
}

export function pathFrom(cwd: string, value: string): string {
  nonEmpty(value, 'path')
  if (value.includes('\0')) throw new Error('path 不能包含空字符')
  if (value === '~') return homedir()
  if (value.startsWith('~/')) return resolve(homedir(), '.' + value.slice(1))
  return resolve(cwd, value)
}

async function readBytes(path: string, signal: AbortSignal, allowImages = false): Promise<Buffer> {
  signal.throwIfAborted()
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`不是文件：${path}`)
  signal.throwIfAborted()
  if (allowImages && info.size >= 3) {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (!opened.isFile()) throw new Error(`不是文件：${path}`)
      signal.throwIfAborted()
      const prefix = Buffer.alloc(12)
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0)
      if (imageMimeType(prefix.subarray(0, bytesRead))) {
        if (opened.size > MAX_IMAGE_SOURCE_BYTES) throw new Error(`原始图片超过 50 MiB：${path}`)
        const bytes = Buffer.allocUnsafe(opened.size + 1)
        let offset = 0
        while (offset < bytes.length) {
          signal.throwIfAborted()
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset !== opened.size) throw new Error(`图片大小在读取期间发生变化：${path}`)
        return bytes.subarray(0, offset)
      }
    } finally { await file.close() }
  }
  signal.throwIfAborted()
  const bytes = await readFile(path, { signal })
  signal.throwIfAborted()
  return bytes
}

function decodeText(path: string, bytes: Buffer, keepBom = false): string {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: keepBom }).decode(bytes)
    if (text.includes('\0')) throw new Error('binary')
    return text
  } catch {
    throw new Error(`文件不是有效的 UTF-8 文本：${path}`)
  }
}

async function readText(path: string, signal: AbortSignal, keepBom = false): Promise<string> {
  return decodeText(path, await readBytes(path, signal), keepBom)
}

async function readWithAbort<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let subscription: ReturnType<typeof addAbortListener> | undefined
  try {
    return await Promise.race([
      read(),
      new Promise<never>((_, reject) => { subscription = addAbortListener(signal, () => reject(signal.reason)) }),
    ])
  } finally { subscription?.[Symbol.dispose]() }
}

function linesOf(text: string): string[] {
  const lines = text.split(/\r\n|\n|\r/)
  if (lines.at(-1) === '') lines.pop()
  return lines
}

class OutputLines {
  readonly lines: string[] = []
  private bytes = 0

  constructor(private readonly maxBytes = MAX_OUTPUT_BYTES) {}

  append(line: string): boolean {
    const bytes = Buffer.byteLength(line) + (this.lines.length ? 1 : 0)
    if (this.bytes + bytes > this.maxBytes) return false
    this.bytes += bytes
    this.lines.push(line)
    return true
  }

  text(): string {
    return this.lines.join('\n')
  }
}

function utf8ContinuationByte(byte: number) {
  return (byte & 0xc0) === 0x80
}

function readLineSegment(bytes: Buffer, from: number, offset: number) {
  const continuation = (next: number) => `\n\n[该行尚未读完，可用 offset=${offset} column=${next + 1} 继续读取]`
  let end = from + MAX_OUTPUT_BYTES - Buffer.byteLength(continuation(from + MAX_OUTPUT_BYTES))
  while (utf8ContinuationByte(bytes[end])) end--
  return bytes.toString('utf8', from, end) + continuation(end)
}

async function isArchivedToolResult(root: string, path: string) {
  const inRoot = (directory: string) => /^[a-f0-9]{64}[/\\][a-f0-9-]{36}\.txt$/.test(relative(directory, path))
  return inRoot(root) || inRoot(await realpath(root).catch(() => root))
}

async function read({ path, offset = 1, column = 1, limit }: ReadParams, { cwd, signal, recordFileOperation }: LocalToolContext, toolResultsRoot?: string): Promise<string | ToolResultMessage['content']> {
  const start = integer(offset, 'offset') - 1
  const from = integer(column, 'column') - 1
  const count = limit === undefined ? Infinity : integer(limit, 'limit')
  const target = pathFrom(cwd, path)
  if (toolResultsRoot && await isArchivedToolResult(toolResultsRoot, target)) {
    const content = await readArchivedToolResult(target, offset, column, count, signal)
    signal.throwIfAborted()
    recordFileOperation?.(target)
    return content
  }
  const bytes = await readWithAbort(signal, () => readBytes(target, signal, true))
  signal.throwIfAborted()
  const mimeType = imageMimeType(bytes)
  if (mimeType) {
    const image = await readWithAbort(signal, () => prepareReadImage(target, bytes, mimeType, signal))
    signal.throwIfAborted()
    recordFileOperation?.(target)
    return [{ type: 'text', text: `已读取图片：${target}` }, image]
  }
  const text = decodeText(target, bytes)
  const lines = linesOf(text)
  if (start >= lines.length && (lines.length || start > 0)) throw new Error(`offset 超出文件范围（共 ${lines.length} 行）`)
  const first = lines[start] ?? ''
  const firstBytes = from ? Buffer.from(first) : undefined
  if (firstBytes && (from >= firstBytes.length || utf8ContinuationByte(firstBytes[from]))) {
    throw new Error('column 必须指向起始行中一个完整 UTF-8 字符的首字节')
  }
  recordFileOperation?.(target)
  if (firstBytes && firstBytes.length - from > MAX_OUTPUT_BYTES) return readLineSegment(firstBytes, from, offset)

  const output = new OutputLines()
  const requested = Math.min(lines.length - start, count)
  for (let i = 0; i < Math.min(requested, MAX_OUTPUT_LINES); i++) {
    const line = i === 0 && firstBytes ? firstBytes.toString('utf8', from) : lines[start + i]
    if (!output.append(line)) break
  }
  const content = output.text()
  const next = start + output.lines.length
  if (output.lines.length < requested) {
    if (!output.lines.length) return readLineSegment(Buffer.from(first), from, offset)
    return `${content}\n\n[输出已截断，可用 offset=${next + 1} 继续读取]`
  }
  if (next < lines.length) return `${content}\n\n[剩余 ${lines.length - next} 行，可用 offset=${next + 1} 继续读取]`
  if (/[\r\n]$/.test(text) && Buffer.byteLength(content) < MAX_OUTPUT_BYTES) return content + '\n'
  return content
}

async function write({ path, content }: WriteParams, { cwd, signal, recordFileOperation }: LocalToolContext) {
  const target = pathFrom(cwd, path)
  signal.throwIfAborted()
  await mkdir(dirname(target), { recursive: true })
  signal.throwIfAborted()
  await writeFile(target, content, 'utf8')
  // Cancellation cannot undo a completed write.
  recordFileOperation?.(target)
  signal.throwIfAborted()
  return `已写入 ${target}`
}

type Span = { start: number; end: number }

function findSpans(text: string, fragment: string, accept: (end: number) => boolean = () => true): Span[] {
  const spans: Span[] = []
  for (let start = text.indexOf(fragment); start >= 0; start = text.indexOf(fragment, start + 1)) {
    const end = start + fragment.length
    if (accept(end)) spans.push({ start, end })
    if (spans.length === 2) break
  }
  return spans
}

function trailingSpaces(text: string) {
  return text.replace(/ +(?=\n|$)/g, '')
}

function withoutTrailingSpaces(text: string) {
  const positions: number[] = []
  const pieces: string[] = []
  let start = 0
  for (const line of text.split('\n')) {
    const trimmed = trailingSpaces(line)
    pieces.push(trimmed)
    for (let i = 0; i < trimmed.length; i++) positions.push(start + i)
    positions.push(start + line.length)
    start += line.length + 1
  }
  return { text: pieces.join('\n'), positions }
}

async function edit({ path, edits }: EditParams, { cwd, signal, recordFileOperation }: LocalToolContext) {
  const target = pathFrom(cwd, path)
  if (!edits.length || edits.some(({ oldText }) => !oldText.length)) throw new Error('edits 至少需要一项，且 oldText 不能为空')
  const original = await readText(target, signal, true)
  const newlines = new Set(original.match(/\r\n|\n|\r/g))
  if (newlines.size > 1) throw new Error('文件使用混合换行，无法安全修改')
  const newline = newlines.values().next().value ?? '\n'
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const text = original.slice(bom.length).replace(/\r\n|\r/g, '\n')
  let fallback: ReturnType<typeof withoutTrailingSpaces> | undefined
  const replacements = edits.map(({ oldText, newText }, index) => {
    const needle = oldText.replace(/\r\n|\r/g, '\n')
    let spans = findSpans(text, needle)
    if (!spans.length) {
      fallback ??= withoutTrailingSpaces(text)
      const trimmed = trailingSpaces(needle)
      if (trimmed) {
        spans = findSpans(fallback.text, trimmed, end =>
          !needle.endsWith(' ') || fallback!.text[end] === '\n' || end === fallback!.text.length,
        ).map(({ start, end }) => ({
          start: fallback!.positions[start]!,
          end: fallback!.positions[end - 1]! + 1,
        }))
      }
    }
    if (!spans.length) throw new Error(`第 ${index + 1} 项未找到 oldText`)
    if (spans.length !== 1) throw new Error(`第 ${index + 1} 项的 oldText 必须唯一`)
    return { ...spans[0]!, newText: newText.replace(/\r\n|\r/g, '\n') }
  }).sort((a, b) => a.start - b.start)

  const parts: string[] = []
  let cursor = 0
  for (const { start, end, newText } of replacements) {
    if (start < cursor) throw new Error('edits 的替换范围重叠')
    parts.push(text.slice(cursor, start), newText)
    cursor = end
  }
  parts.push(text.slice(cursor))
  const updated = parts.join('')
  if (updated === text) throw new Error('编辑后文件没有变化')
  signal.throwIfAborted()
  await writeFile(target, bom + updated.replaceAll('\n', newline), 'utf8')
  recordFileOperation?.(target)
  signal.throwIfAborted()
  return `已在 ${target} 完成 ${edits.length} 处替换`
}

async function bash(runtime: ToolRuntime, sessionId: string | undefined, { command, timeout, background }: BashParams,
  { cwd, signal, recordOutputFile }: LocalToolContext) {
  nonEmpty(command, 'command')
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout 必须是正数')
  if (background) {
    const job = await runtime.startBashJob(nonEmpty(sessionId ?? '', 'sessionId'), command, cwd, signal, timeout)
    return JSON.stringify({ ...job, message: '后台进程已启动。可用 process 查询状态或日志。' })
  }
  return runtime.bash(command, cwd, signal, timeout, sessionId, recordOutputFile)
}

async function manageProcess(runtime: ToolRuntime, owner: string | undefined, { action, jobId }: ProcessParams) {
  const sessionId = nonEmpty(owner ?? '', 'sessionId')
  if (action === 'list') return JSON.stringify(runtime.listJobs(sessionId))
  const id = nonEmpty(jobId ?? '', 'jobId')
  const result = action === 'log' ? runtime.jobLog(sessionId, id)
    : action === 'stop' ? await runtime.stopJob(sessionId, id) : runtime.jobStatus(sessionId, id)
  if (result === undefined) throw new Error('后台任务记录不可用')
  return typeof result === 'string' ? result : JSON.stringify(result)
}

function splitOutput(separator: string, receive: (entry: string) => boolean | void) {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  return (chunk: Buffer) => {
    const entries = (pending + decoder.write(chunk)).split(separator)
    pending = entries.pop()!
    for (const entry of entries) {
      if (receive(entry) === false) return false
    }
  }
}

async function insideGit(directory: string): Promise<boolean> {
  for (let current = directory; ; current = dirname(current)) {
    if (await access(resolve(current, '.git')).then(() => true, () => false)) return true
    if (current === dirname(current)) return false
  }
}

async function find(runtime: ToolRuntime, { pattern, path = '.', limit = 1000 }: FindParams, { cwd, signal }: LocalToolContext) {
  nonEmpty(pattern, 'pattern')
  integer(limit, 'limit')
  const directory = pathFrom(cwd, path)
  if (!(await stat(directory)).isDirectory()) throw new Error(`不是目录：${directory}`)
  const command = await runtime.prepare('fd', directory, signal)
  const args = ['--glob', '--color=never', '--hidden', '--show-errors', '--print0']
  if (!(await insideGit(directory))) args.push('--no-require-git')
  if (pattern.includes('/')) {
    args.push('--full-path')
    if (!pattern.startsWith('/') && !pattern.startsWith('**/')) pattern = '**/' + pattern
  }
  args.push('--', pattern)
  const paths: string[] = []
  let exceededLimit = false
  const result = await runtime.run(command, args, {
    cwd: directory, signal,
    stdout: splitOutput('\0', entry => {
      if (paths.length === limit) {
        exceededLimit = true
        return false
      }
      const path = entry.replace(/^\.\//, '')
      paths.push(path.includes('\n') || path.includes('\r') ? JSON.stringify(path) : path)
    }),
  })
  const text = paths.join('\n')
  const reachedLimit = result.stopped === '达到结果上限'
  if (result.stderr || (!reachedLimit && result.stopped) || (result.code !== 0 && (!reachedLimit || result.code !== null))) {
    const failure = result.stderr || (!reachedLimit && result.stopped) || `退出码 ${result.code ?? result.signal}`
    throw Object.assign(new Error([text && `部分结果（不完整）\n${text}`, `fd 执行失败：${failure}`].filter(Boolean).join('\n')), result.aborted ? { code: 'interrupted' } : {})
  }
  return [text || '未找到匹配路径', exceededLimit && `[超过 ${limit} 条结果上限，已省略其余路径]`].filter(Boolean).join('\n')
}

type RgValue = { text?: string; bytes?: string }
type RgEvent = { type: string; data: {
  path: RgValue; lines: RgValue; line_number: number; absolute_offset?: number; submatches?: { start: number }[]
} }
type Match = { path: string; line: number; text: string; byteOffset?: number; column?: number }

function rgText(value: RgValue) {
  return value.text ?? Buffer.from(value.bytes ?? '', 'base64').toString('utf8')
}

const GREP_PREVIEW_CHARACTERS = 500

function grepHitPreview(text: string, byteStart: number) {
  const bytes = Buffer.from(text)
  let start = Math.min(byteStart, bytes.length - 1)
  if (start < 0) return undefined
  while (utf8ContinuationByte(bytes[start]!)) start--
  const previousCR = start > 0 ? bytes.lastIndexOf(13, start - 1) : -1
  const nextCR = bytes.indexOf(13, start)
  const lineEnd = nextCR < 0 ? bytes.length : nextCR
  const lineStart = previousCR + 1

  const leftLimit = 180
  let windowStart = Math.max(lineStart, start - leftLimit * 4)
  while (utf8ContinuationByte(bytes[windowStart]!)) windowStart++
  const leftChars = Array.from(bytes.toString('utf8', windowStart, start)).slice(-leftLimit)
  const left = leftChars.join('')
  const leftEllipsis = Buffer.byteLength(left) < start - lineStart ? '…' : ''
  const rightLimit = GREP_PREVIEW_CHARACTERS - leftChars.length - leftEllipsis.length
  let windowEnd = Math.min(lineEnd, start + rightLimit * 4)
  while (utf8ContinuationByte(bytes[windowEnd]!)) windowEnd--
  const rightChars = Array.from(bytes.toString('utf8', start, windowEnd))
  const cutRight = windowEnd < lineEnd || rightChars.length > rightLimit
  const right = rightChars.slice(0, rightLimit - Number(cutRight)).join('') + (cutRight ? '…' : '')
  return { text: leftEllipsis + left + right, byteStart: start }
}

async function grep(runtime: ToolRuntime, params: GrepParams, { cwd, signal }: LocalToolContext, toolResultsRoot?: string) {
  const { pattern, path = '.', glob, ignoreCase, literal, context = 0, limit = 100 } = params
  nonEmpty(pattern, 'pattern')
  integer(context, 'context', 0)
  integer(limit, 'limit')
  if (glob !== undefined) nonEmpty(glob, 'glob')
  const search = pathFrom(cwd, path)
  const stats = await stat(search)
  if (!stats.isDirectory() && !stats.isFile()) throw new Error(`不是文件或目录：${search}`)

  const command = await runtime.prepare('rg', cwd, signal)
  const args = ['--no-config', '--json', '--line-number', '--color=never', '--hidden']
  if (ignoreCase) args.push('--ignore-case')
  if (literal) args.push('--fixed-strings')
  if (glob !== undefined) args.push('--glob', glob)
  args.push('--', pattern, search)
  const matches: Match[] = []
  let matchBytes = 0
  let longLine = false
  let limitReached = false
  let bytesReached = false
  const shorten = (text: string) => {
    if (text.length <= GREP_PREVIEW_CHARACTERS) return text
    let index = 0
    let count = 0
    for (const character of text) {
      if (++count === GREP_PREVIEW_CHARACTERS) {
        if (index + character.length === text.length) break
        longLine = true
        return text.slice(0, index) + '…'
      }
      index += character.length
    }
    return text
  }
  const result = await runtime.run(command, args, {
    cwd, signal,
    stdout: splitOutput('\n', entry => {
      const event = JSON.parse(entry) as RgEvent
      if (event.type !== 'match') return
      const path = rgText(event.data.path)
      const line = event.data.line_number
      const rawLine = rgText(event.data.lines).replace(/\r?\n$/, '')
      const shortened = shorten(rawLine)
      const first = event.data.submatches?.[0]
      const rowStart = event.data.absolute_offset
      const preview = shortened !== rawLine && event.data.lines.text !== undefined && first && rowStart !== undefined
        ? grepHitPreview(rawLine, first.start) : undefined
      const match: Match = preview && rowStart !== undefined
        ? { path, line, text: preview.text, byteOffset: rowStart + preview.byteStart } : { path, line, text: shortened }
      const label = stats.isDirectory() ? relative(search, path) : basename(path)
      matchBytes += Buffer.byteLength(`${label}:${line}: ${match.text}\n`)
      matches.push(match)
      if (matches.length === limit) limitReached = true
      if (matchBytes > MAX_OUTPUT_BYTES) bytesReached = true
      if (limitReached || bytesReached) return false
    }),
  })
  const reachedLimit = result.stopped === '达到结果上限'
  if ((!reachedLimit && result.stopped) ||
      (result.code !== 0 && result.code !== 1 && (!reachedLimit || result.code !== null))) {
    const partial = matches.map(match => `${stats.isDirectory() ? relative(search, match.path) : basename(match.path)}:${match.line}: ${match.text}`).join('\n')
    throw Object.assign(new Error([partial && `部分结果（不完整）\n${partial}`, `rg 执行失败：${result.stopped ?? (result.stderr || `退出码 ${result.code}`)}`].filter(Boolean).join('\n')), result.aborted ? { code: 'interrupted' } : {})
  }
  if (!matches.length) return '未找到匹配项'

  const longMatches = new Map<string, Match[]>()
  for (const match of matches) {
    if (match.byteOffset === undefined) continue
    const sameFile = longMatches.get(match.path)
    if (sameFile) sameFile.push(match)
    else longMatches.set(match.path, [match])
  }
  for (const [path, hits] of longMatches) {
    try {
      const archived = toolResultsRoot !== undefined && await isArchivedToolResult(toolResultsRoot, path)
      const positions = await locateTextMatchPositions(path, hits.map(hit => hit.byteOffset!), archived, signal)
      for (const hit of hits) {
        const position = positions.get(hit.byteOffset!)
        if (position) {
          hit.line = position.offset
          hit.column = position.column
        }
      }
    } catch { signal.throwIfAborted() }
  }

  const output = new OutputLines()
  let contextPath: string | undefined
  let lines: string[] = []
  for (const match of matches) {
    signal.throwIfAborted()
    const label = stats.isDirectory() ? relative(search, match.path) : basename(match.path)
    if (context > 0 && contextPath !== match.path) {
      try {
        lines = linesOf(await readWithAbort(signal, () => readText(match.path, signal)))
      } catch {
        signal.throwIfAborted()
        lines = []
      }
      contextPath = match.path
    }
    const start = lines.length ? Math.max(1, match.line - context) : match.line
    const end = lines.length ? Math.max(match.line, Math.min(lines.length, match.line + context)) : match.line
    const locator = match.column === undefined ? ''
      : ` [read ${JSON.stringify({ path: match.path, offset: match.line, column: match.column })}]`
    let full = false
    for (let line = start; line <= end; line++) {
      const row = line === match.line ? `${label}:${line}: ${match.text}${locator}` : `${label}-${line}- ${shorten(lines[line - 1]!)}`
      if (!output.append(row)) {
        full = true
        break
      }
    }
    if (full) {
      bytesReached = true
      break
    }
  }

  return [
    output.text(),
    limitReached && `[已达到 ${limit} 条命中上限]`,
    bytesReached && '[已达到 50 KiB 输出上限]',
    longLine && '[部分行已截断至 500 字符，可用 read 按显示的位置读取]',
  ].filter(Boolean).join('\n')
}

async function ls({ path, limit = 500 }: LsParams, { cwd, signal }: LocalToolContext, retainOutput: boolean) {
  const directory = pathFrom(cwd, path || '.')
  const maxEntries = Math.max(1, Math.floor(limit))
  return readWithAbort(signal, async () => {
    const info = await stat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`路径不存在：${directory}`, { cause: error })
      throw new Error(`无法读取目录：${directory}`, { cause: error })
    })
    if (!info.isDirectory()) throw new Error(`不是目录：${directory}`)
    signal.throwIfAborted()
    const entries = await readdir(directory).catch(error => { throw new Error(`无法读取目录：${directory}`, { cause: error }) })
    entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    const output = new OutputLines(retainOutput ? Infinity : MAX_OUTPUT_BYTES)
    let count = 0
    let bytesReached = false
    const notices: string[] = []
    for (const entry of entries) {
      signal.throwIfAborted()
      if (count >= maxEntries) {
        notices.push(`已达到 ${maxEntries} 项上限，可用 limit=${maxEntries * 2} 查看更多`)
        break
      }
      const child = await stat(resolve(directory, entry)).catch(() => undefined)
      if (!child) continue
      count++
      if (!bytesReached) bytesReached = !output.append(entry + (child.isDirectory() ? '/' : ''))
    }
    if (bytesReached) notices.push('已达到 50 KiB 输出上限')
    return (output.text() || '（空目录）') + (notices.length ? `\n\n[${notices.join('。')}]` : '')
  })
}

export function createLocalTools(runtime: ToolRuntime, sessionId?: string, toolResultsRoot?: string) {
  return {
    read: (params: ReadParams, context: LocalToolContext) => read(params, context, toolResultsRoot),
    ls: (params: LsParams, context: LocalToolContext) => ls(params, context, toolResultsRoot !== undefined),
    write,
    edit,
    bash: (params: BashParams, context: LocalToolContext) => bash(runtime, sessionId, params, context),
    process: (params: ProcessParams) => manageProcess(runtime, sessionId, params),
    find: (params: FindParams, context: LocalToolContext) => find(runtime, params, context),
    grep: (params: GrepParams, context: LocalToolContext) => grep(runtime, params, context, toolResultsRoot),
  }
}
