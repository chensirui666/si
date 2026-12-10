import { constants } from 'node:fs'
import { access, mkdir, open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { basename, dirname, relative, resolve } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import type { ToolResultMessage } from '@agent-learning/model'
import type { FileChange } from './file-change.js'
import { computeFileChange } from './file-diff.js'
import { applyFileEdits } from './edit-file.js'
import { physicalPath, type FileMutationPath } from './file-mutation-path.js'
import { withFileMutationQueue } from './file-mutation-queue.js'
import { withAbort } from './with-abort.js'
import { imageMimeType, MAX_IMAGE_SOURCE_BYTES, prepareReadImage } from './read-image.js'
import { locateTextMatchPositions, readArchivedToolResult } from './read-tool-result.js'
import { errorCode } from './regular-file.js'
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES, type BashOutputMode, type ToolRuntime } from './tool-runtime.js'
import type { BashParams, EditParams, FindParams, GrepParams, LsParams, ProcessParams, ReadParams, WriteParams } from './tools.js'

export type EditPreviewPermission = (target: string, actual: string, signal: AbortSignal) => Promise<boolean>
export type ReadAccessCheck = (target: string, actual: string, signal: AbortSignal) => Promise<void>
/** Null records a read that confirmed the file was missing. */
export type FileVersions = Map<string, string | null>

export type LocalToolContext = {
  cwd: string
  signal: AbortSignal
  registerExecution?<T>(submit: () => Promise<T>): Promise<T>
  startExecution?<T>(execute: () => Promise<T>): Promise<T>
  recordFileChange?: (change: FileChange, actualPath: string) => void
  recordFileOperation?: (path: string) => void
  recordOutputFile?: BashOutputMode
  checkReadAccess?: ReadAccessCheck
  canReadEditPreview?: EditPreviewPermission
}

function nonEmpty(value: string, name: string): string {
  if (!value.trim()) throw new Error(`${name} must not be empty`)
  return value
}

function integer(value: number, name: string, minimum = 1): number {
  if (!Number.isSafeInteger(value) || value < minimum) throw new Error(`${name} must be an integer of at least ${minimum}`)
  return value
}

export function pathFrom(cwd: string, value: string, preserveParentTraversal = false): string {
  nonEmpty(value, 'path')
  if (value.includes('\0')) throw new Error('path must not contain a null character')
  if (value === '~') return homedir()
  if (value.startsWith('~/')) {
    cwd = homedir()
    value = '.' + value.slice(1)
  }
  return preserveParentTraversal ? physicalPath(cwd, value) : resolve(cwd, value)
}

async function readBytes(path: string, signal: AbortSignal, allowImages = false): Promise<Buffer> {
  signal.throwIfAborted()
  const info = await stat(path)
  if (!info.isFile()) throw new Error(`Not a file: ${path}`)
  signal.throwIfAborted()
  if (allowImages && info.size >= 3) {
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const opened = await file.stat()
      if (!opened.isFile()) throw new Error(`Not a file: ${path}`)
      signal.throwIfAborted()
      const prefix = Buffer.alloc(12)
      const { bytesRead } = await file.read(prefix, 0, prefix.length, 0)
      if (imageMimeType(prefix.subarray(0, bytesRead))) {
        if (opened.size > MAX_IMAGE_SOURCE_BYTES) throw new Error(`Source image exceeds 50 MiB: ${path}`)
        const bytes = Buffer.allocUnsafe(opened.size + 1)
        let offset = 0
        while (offset < bytes.length) {
          signal.throwIfAborted()
          const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, offset)
          if (!bytesRead) break
          offset += bytesRead
        }
        if (offset !== opened.size) throw new Error(`Image size changed while reading: ${path}`)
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
    throw new Error(`File is not valid UTF-8 text: ${path}`)
  }
}

async function readText(path: string, signal: AbortSignal): Promise<string> {
  return decodeText(path, await readBytes(path, signal))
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
  const continuation = (next: number) => `\n\n[Line continues. Use offset=${offset} column=${next + 1}]`
  let end = from + MAX_OUTPUT_BYTES - Buffer.byteLength(continuation(from + MAX_OUTPUT_BYTES))
  while (utf8ContinuationByte(bytes[end])) end--
  return bytes.toString('utf8', from, end) + continuation(end)
}

async function isArchivedToolResult(root: string, path: string) {
  const inRoot = (directory: string) => /^[a-f0-9]{64}[/\\][a-f0-9-]{36}\.txt$/.test(relative(directory, path))
  return inRoot(root) || inRoot(await realpath(root).catch(() => root))
}

function fingerprint(bytes: Buffer) {
  return createHash('sha256').update(bytes).digest('hex')
}

type FileTarget = Pick<FileMutationPath, 'actual' | 'exact' | 'versionKey'> & { target: string; versions: FileVersions }

async function read({ offset = 1, column = 1, limit }: ReadParams, { signal, recordFileOperation, checkReadAccess }: LocalToolContext,
  { target, actual, versionKey, versions }: FileTarget, toolResultsRoot?: string): Promise<string | ToolResultMessage['content']> {
  if (checkReadAccess) await checkReadAccess(target, actual, signal)
  signal.throwIfAborted()
  const reportedPath = checkReadAccess || target !== resolve(target) ? actual : target
  const start = integer(offset, 'offset') - 1
  const from = integer(column, 'column') - 1
  const count = limit === undefined ? Infinity : integer(limit, 'limit')
  const observeMissing = (error: unknown): never => {
    signal.throwIfAborted()
    if (errorCode(error) === 'ENOENT') versions.set(versionKey, null)
    throw error
  }
  if (toolResultsRoot && await isArchivedToolResult(toolResultsRoot, actual)) {
    const { content, version } = await readArchivedToolResult(actual, offset, column, count, signal).catch(observeMissing)
    signal.throwIfAborted()
    versions.set(versionKey, version)
    recordFileOperation?.(reportedPath)
    return content
  }
  const bytes = await withAbort(signal, () => readBytes(actual, signal, true)).catch(observeMissing)
  signal.throwIfAborted()
  const mimeType = imageMimeType(bytes)
  if (mimeType) {
    const image = await withAbort(signal, () => prepareReadImage(reportedPath, bytes, mimeType, signal))
    signal.throwIfAborted()
    versions.set(versionKey, fingerprint(bytes))
    recordFileOperation?.(reportedPath)
    return [{ type: 'text', text: `Read image: ${reportedPath}` }, image]
  }
  const text = decodeText(reportedPath, bytes)
  const lines = linesOf(text)
  if (start >= lines.length && (lines.length || start > 0)) throw new Error(`offset exceeds file length (${lines.length} lines)`)
  const first = lines[start] ?? ''
  const firstBytes = from ? Buffer.from(first) : undefined
  if (firstBytes && (from >= firstBytes.length || utf8ContinuationByte(firstBytes[from]))) {
    throw new Error('column must point to the first byte of a UTF-8 character on the starting line')
  }
  versions.set(versionKey, fingerprint(bytes))
  recordFileOperation?.(reportedPath)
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
    return `${content}\n\n[Output truncated. Continue with offset=${next + 1}]`
  }
  if (next < lines.length) return `${content}\n\n[${lines.length - next} lines remain. Continue with offset=${next + 1}]`
  if (/[\r\n]$/.test(text) && Buffer.byteLength(content) < MAX_OUTPUT_BYTES) return content + '\n'
  return content
}

function changedFile(path: string) {
  return new Error(`File changed: ${path}. Use read again before modifying it.`)
}

async function checkedFileBytes({ target, actual, exact, versionKey, versions }: FileTarget, signal: AbortSignal) {
  const observed = versions.get(versionKey)
  const expected = observed === undefined ? versions.get(exact) : observed
  const info = await stat(actual).catch(error => {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  signal.throwIfAborted()
  if (!info) {
    if (typeof expected === 'string') throw changedFile(target)
    return undefined
  }
  if (!info.isFile()) {
    if (expected !== undefined) throw changedFile(target)
    throw new Error(`Not a regular file: ${target}`)
  }
  if (expected === undefined) throw new Error(`Use read before modifying this existing file: ${target}`)
  if (expected === null) throw changedFile(target)
  const bytes = await readFile(actual, { signal }).catch(error => {
    if (errorCode(error) === 'ENOENT') throw changedFile(target)
    throw error
  })
  signal.throwIfAborted()
  if (fingerprint(bytes) !== expected) throw changedFile(target)
  return bytes
}

async function persistFile({ target, actual, versionKey, versions }: FileTarget, context: LocalToolContext, bytes: Buffer, create: boolean) {
  const { signal, recordFileOperation } = context
  signal.throwIfAborted()
  try { await writeFile(actual, bytes, { flag: create ? 'wx' : 'w' }) }
  catch (error) {
    if (create && errorCode(error) === 'EEXIST') throw changedFile(target)
    throw error
  }
  // Record completed I/O before returning a cancellation.
  versions.set(versionKey, fingerprint(bytes))
  recordFileOperation?.(target)
  signal.throwIfAborted()
}

async function persistFileChange(file: FileTarget, context: LocalToolContext, before: Buffer | undefined, content: string,
  operation: FileChange['operation']) {
  const after = Buffer.from(content)
  const displayDirectory = context.recordFileChange ? await realpath(context.cwd).catch(() => context.cwd) : context.cwd
  context.signal.throwIfAborted()
  const change = context.recordFileChange && computeFileChange({
    operation, displayPath: relative(displayDirectory, file.actual) || file.actual, key: file.versionKey,
  }, before, after)
  if (operation === 'create') await mkdir(dirname(file.actual), { recursive: true })
  await persistFile(file, context, after, operation === 'create')
  context.signal.throwIfAborted()
  if (change) context.recordFileChange?.(change, file.actual)
}

async function write({ content }: WriteParams, context: LocalToolContext, file: FileTarget) {
  const before = await checkedFileBytes(file, context.signal)
  await persistFileChange(file, context, before, content, before ? 'overwrite' : 'create')
  const { target } = file
  return `Wrote ${target}`
}

async function edit({ edits }: EditParams, context: LocalToolContext, file: FileTarget) {
  const { signal, canReadEditPreview } = context
  const { target, actual } = file
  if (!edits.length || edits.some(({ oldText }) => !oldText.length)) throw new Error('Provide at least one edit with nonempty oldText')
  const bytes = await checkedFileBytes(file, signal)
  if (!bytes) throw new Error(`File does not exist: ${target}`)
  const original = decodeText(target, bytes, true)
  const result = applyFileEdits(original, edits)
  if (!result.ok) {
    const readable = result.previews && await canReadEditPreview?.(target, actual, signal)
    signal.throwIfAborted()
    throw new Error(readable ? `${result.message}\n${result.previews}` : result.message)
  }
  await persistFileChange(file, context, bytes, result.content, 'edit')
  return `Edited ${target}. ${result.receipt}`
}

async function bash(runtime: ToolRuntime, sessionId: string | undefined, { command, timeout, background }: BashParams,
  { cwd, signal, recordOutputFile }: LocalToolContext) {
  nonEmpty(command, 'command')
  if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout must be positive')
  if (background) {
    const job = await runtime.startBashJob(nonEmpty(sessionId ?? '', 'sessionId'), command, cwd, signal, timeout)
    return JSON.stringify({ ...job, message: 'Background job started. Use process to check status or logs.' })
  }
  return runtime.bash(command, cwd, signal, timeout, sessionId, recordOutputFile)
}

async function manageProcess(runtime: ToolRuntime, owner: string | undefined, { action, jobId }: ProcessParams) {
  const sessionId = nonEmpty(owner ?? '', 'sessionId')
  if (action === 'list') return JSON.stringify(runtime.listJobs(sessionId))
  const id = nonEmpty(jobId ?? '', 'jobId')
  const result = action === 'log' ? runtime.jobLog(sessionId, id)
    : action === 'stop' ? await runtime.stopJob(sessionId, id) : runtime.jobStatus(sessionId, id)
  if (result === undefined) throw new Error('Background job record unavailable')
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
  if (!(await stat(directory)).isDirectory()) throw new Error(`Not a directory: ${directory}`)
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
  const reachedLimit = result.stopped === 'Result limit reached'
  if (result.stderr || (!reachedLimit && result.stopped) || (result.code !== 0 && (!reachedLimit || result.code !== null))) {
    const failure = result.stderr || (!reachedLimit && result.stopped) || `Exit code ${result.code ?? result.signal}`
    throw Object.assign(new Error([text && `Partial results\n${text}`, `fd failed: ${failure}`].filter(Boolean).join('\n')), result.aborted ? { code: 'interrupted' } : {})
  }
  return [text || 'No matching paths', exceededLimit && `[Result limit of ${limit} reached. Remaining paths omitted.]`].filter(Boolean).join('\n')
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
  if (!stats.isDirectory() && !stats.isFile()) throw new Error(`Not a file or directory: ${search}`)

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
  const reachedLimit = result.stopped === 'Result limit reached'
  if ((!reachedLimit && result.stopped) ||
      (result.code !== 0 && result.code !== 1 && (!reachedLimit || result.code !== null))) {
    const partial = matches.map(match => `${stats.isDirectory() ? relative(search, match.path) : basename(match.path)}:${match.line}: ${match.text}`).join('\n')
    throw Object.assign(new Error([partial && `Partial results\n${partial}`, `rg failed: ${result.stopped ?? (result.stderr || `Exit code ${result.code}`)}`].filter(Boolean).join('\n')), result.aborted ? { code: 'interrupted' } : {})
  }
  if (!matches.length) return 'No matches'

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
        lines = linesOf(await withAbort(signal, () => readText(match.path, signal)))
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
    limitReached && `[Match limit of ${limit} reached]`,
    bytesReached && '[Output limit of 50 KiB reached]',
    longLine && '[Some lines were truncated to 500 characters. Use read at the displayed positions.]',
  ].filter(Boolean).join('\n')
}

async function ls({ path, limit = 500 }: LsParams, { cwd, signal }: LocalToolContext, retainOutput: boolean) {
  const directory = pathFrom(cwd, path || '.')
  const maxEntries = Math.max(1, Math.floor(limit))
  return withAbort(signal, async () => {
    const info = await stat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') throw new Error(`Path does not exist: ${directory}`, { cause: error })
      throw new Error(`Cannot read directory: ${directory}`, { cause: error })
    })
    if (!info.isDirectory()) throw new Error(`Not a directory: ${directory}`)
    signal.throwIfAborted()
    const entries = await readdir(directory).catch(error => { throw new Error(`Cannot read directory: ${directory}`, { cause: error }) })
    entries.sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()))
    const output = new OutputLines(retainOutput ? Infinity : MAX_OUTPUT_BYTES)
    let count = 0
    let bytesReached = false
    const notices: string[] = []
    for (const entry of entries) {
      signal.throwIfAborted()
      if (count >= maxEntries) {
        notices.push(`Entry limit of ${maxEntries} reached. Try limit=${maxEntries * 2}.`)
        break
      }
      const child = await stat(resolve(directory, entry)).catch(() => undefined)
      if (!child) continue
      count++
      if (!bytesReached) bytesReached = !output.append(entry + (child.isDirectory() ? '/' : ''))
    }
    if (bytesReached) notices.push('Output limit of 50 KiB reached')
    return (output.text() || '(Empty directory)') + (notices.length ? `\n\n[${notices.join('. ')}]` : '')
  })
}

export function createLocalTools(runtime: ToolRuntime, sessionId?: string, toolResultsRoot?: string, versions: FileVersions = new Map()) {
  const queued = <Params extends { path: string }, Output>(execute: (params: Params, context: LocalToolContext, file: FileTarget) => Promise<Output>) =>
    async (params: Params, context: LocalToolContext) => {
      const target = pathFrom(context.cwd, params.path, true)
      const submit = () => withFileMutationQueue(target, context.signal, file => {
        const run = () => execute(params, context, { ...file, target, versions })
        return context.startExecution ? context.startExecution(run) : run()
      })
      return context.registerExecution ? context.registerExecution(submit) : submit()
    }
  return {
    read: queued((params: ReadParams, context, file) => read(params, context, file, toolResultsRoot)),
    ls: (params: LsParams, context: LocalToolContext) => ls(params, context, toolResultsRoot !== undefined),
    write: queued(write),
    edit: queued(edit),
    bash: (params: BashParams, context: LocalToolContext) => bash(runtime, sessionId, params, context),
    process: (params: ProcessParams) => manageProcess(runtime, sessionId, params),
    find: (params: FindParams, context: LocalToolContext) => find(runtime, params, context),
    grep: (params: GrepParams, context: LocalToolContext) => grep(runtime, params, context, toolResultsRoot),
  }
}
