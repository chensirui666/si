import { execFile } from 'node:child_process'
import { constants, type BigIntStats, type ReadStream } from 'node:fs'
import { open, stat, type FileHandle } from 'node:fs/promises'
import { basename, extname } from 'node:path'
import { promisify } from 'node:util'
import { DeliverablePathError, imageMimeType, resolveDeliverablePath } from '@agent-learning/coding-agent'
import type { SessionFileActionResult, SessionFileErrorCode, SessionFileMetadata } from './protocol.js'

const textLimit = 2 * 1024 * 1024
const imageLimit = 20 * 1024 * 1024
const downloadLimit = 128 * 1024 * 1024
const documents = new Set('pdf doc docx xls xlsx ppt pptx rtf odt ods odp pages numbers key epub'.split(' '))
const sourceDocuments = new Set(['html', 'htm', 'csv', 'tsv', 'svg'])
const markdown = new Set(['md', 'markdown', 'mdx'])
const openableText = new Set(['md', 'markdown', 'txt', ...sourceDocuments])
const media = new Set('png jpeg jpg gif webp bmp ico avif tiff tif heic heif mp3 wav flac m4a aac ogg opus mp4 mov m4v webm mpeg mpg avi'.split(' '))
const raster = new Set('png jpeg jpg gif webp'.split(' '))
const executableMagic = new Set([
  '7f454c46', 'feedface', 'feedfacf', 'cefaedfe', 'cffaedfe', 'cafebabe', 'bebafeca', 'cafebabf', 'bfbafeca',
  '0061736d', '6465780a',
])
const textDecoder = new TextDecoder('utf-8', { fatal: true })
const exec = promisify(execFile)

export const fileContentCsp = "default-src 'none'; sandbox"
export type FileDesktopExecutor = (command: string, args: string[], signal: AbortSignal) => Promise<unknown>

export class SessionFileError extends Error {
  constructor(readonly status: number, readonly code: SessionFileErrorCode) { super(code) }
}

const pathStatus = { outside_workspace: 403, invalid_path: 400, not_found: 404, symlink: 403, not_file: 403, protected_path: 403, unreadable: 403 }

export function fileError(error: unknown): SessionFileError {
  if (error instanceof SessionFileError) return error
  if (error instanceof DeliverablePathError) return new SessionFileError(pathStatus[error.code], error.code)
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case 'ENOENT': return new SessionFileError(404, 'not_found')
    case 'ELOOP': return new SessionFileError(403, 'symlink')
    case 'EACCES': case 'EPERM': return new SessionFileError(403, 'unreadable')
    default: return new SessionFileError(500, 'request_failed')
  }
}

function version(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].map(value => value.toString(36)).join('-')
}

function assertVersion(actual: BigIntStats, expected: string): void {
  if (!actual.isFile() || version(actual) !== expected) throw new SessionFileError(409, 'changed')
}

function bitmapType(bytes: Buffer): string | undefined {
  return imageMimeType(bytes) ?? (/^GIF8[79]a/.test(bytes.toString('latin1', 0, 6)) ? 'image/gif' : undefined)
}

function isExecutable(bytes: Buffer, st: BigIntStats): boolean {
  return (st.mode & 0o111n) !== 0n
    || executableMagic.has(bytes.toString('hex', 0, 4))
    || bytes.toString('latin1', 0, 2) === 'MZ'
    || /^\s*#!/.test(bytes.toString('utf8'))
}

function isText(bytes: Buffer, partial = false): boolean {
  if (/[\x00-\x08\x0b\x0e-\x1f\x7f]/.test(bytes.toString('latin1'))) return false
  try {
    // A sampled prefix can end in the middle of a UTF-8 character.
    if (partial) new TextDecoder('utf-8', { fatal: true }).decode(bytes, { stream: true })
    else textDecoder.decode(bytes)
    return true
  } catch { return false }
}

function kindFor(extension: string, bytes: Buffer, image: string | undefined, partial: boolean): SessionFileMetadata['kind'] {
  if (extension === 'svgz') return 'unsupported'
  if (sourceDocuments.has(extension) || extension === 'mdx') {
    if (!isText(bytes, partial)) return 'unsupported'
    return extension === 'mdx' ? 'markdown' : 'text'
  }
  if (image) return 'image'
  if (raster.has(extension)) return 'unsupported'
  if (documents.has(extension) || media.has(extension)) return 'external'
  if (/^\s*(?:<!doctype\s+html\b|<html\b|<svg\b|<\?xml[^>]*>\s*<svg\b)/i.test(bytes.toString('utf8'))) return 'unsupported'
  if (!isText(bytes, partial)) return 'unsupported'
  return markdown.has(extension) ? 'markdown' : 'text'
}

function attachmentHeader(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, '_')
  const encoded = encodeURIComponent(name).replace(/['()*]/g, char => '%' + char.charCodeAt(0).toString(16).toUpperCase())
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`
}

async function desktopExecutor(setting: FileDesktopExecutor | false | undefined): Promise<FileDesktopExecutor | undefined> {
  if (setting !== undefined) return setting || undefined
  if (process.platform !== 'darwin') return
  const uid = process.getuid?.()
  if (!uid) return
  const console = await stat('/dev/console').catch(() => undefined)
  if (console?.uid !== uid) return
  return (command, args, signal) => exec(command, args, { signal, timeout: 10_000 })
}

export type FileInput = {
  cwd: string
  path: string
  protectedPaths: readonly string[]
  desktop?: FileDesktopExecutor | false
  signal: AbortSignal
}
type FileResponse = { body: Buffer; headers: Record<string, string> }

async function withFile<T>(input: FileInput, operation: (file: {
  handle: FileHandle; path: string; info: BigIntStats; verifyPath: () => Promise<void>
}) => Promise<T>): Promise<T> {
  const { path: requestedPath, cwd, protectedPaths, signal } = input
  try {
    signal.throwIfAborted()
    const { path, stat: info } = await resolveDeliverablePath(requestedPath, cwd, protectedPaths)
    if (info.size > BigInt(downloadLimit)) throw new SessionFileError(413, 'too_large')
    const expected = version(info)
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const verifyPath = async () => {
        signal.throwIfAborted()
        const current = await resolveDeliverablePath(requestedPath, cwd, protectedPaths)
        if (current.path !== path) throw new SessionFileError(409, 'changed')
        assertVersion(current.stat, expected)
        assertVersion(await handle.stat({ bigint: true }), expected)
      }
      await verifyPath()
      return await operation({ handle, path, info, verifyPath })
    } finally { await handle.close() }
  } catch (error) { throw fileError(error) }
}

async function readBytes(handle: FileHandle, length: number, signal: AbortSignal): Promise<Buffer> {
  const bytes = Buffer.alloc(length)
  let offset = 0
  while (offset < bytes.length) {
    signal.throwIfAborted()
    const { bytesRead } = await handle.read(bytes, offset, Math.min(bytes.length - offset, 1024 * 1024), offset)
    if (!bytesRead) throw new SessionFileError(409, 'changed')
    offset += bytesRead
  }
  return bytes
}

function inspectionSize(extension: string, size: number) {
  return (openableText.has(extension) || extension === 'mdx') && size <= textLimit ? size : Math.min(size, 8192)
}

export function sessionFileMetadata(input: FileInput): Promise<SessionFileMetadata> {
  return withFile(input, async ({ handle, path, info }) => {
    const size = Number(info.size)
    const extension = extname(path).slice(1).toLowerCase()
    const bytes = await readBytes(handle, inspectionSize(extension, size), input.signal)
    assertVersion(await handle.stat({ bigint: true }), version(info))
    const image = bitmapType(bytes)
    return {
      path, name: basename(path), size, version: version(info),
      kind: kindFor(extension, bytes, image, bytes.length < size),
      desktopAvailable: Boolean(await desktopExecutor(input.desktop)),
      canOpen: canOpen(extension, bytes, info),
    }
  })
}

function canOpen(extension: string, bytes: Buffer, info: BigIntStats): boolean {
  if (extension === 'svg' && info.size > BigInt(textLimit)) return false
  const supported = documents.has(extension) || media.has(extension)
    || openableText.has(extension) && isText(bytes, BigInt(bytes.length) < info.size)
  return supported && (!raster.has(extension) || !!bitmapType(bytes)) && !isExecutable(bytes, info)
}

export function sessionFileContent(input: FileInput, imageOnly: boolean, expected?: string): Promise<FileResponse> {
  return withFile(input, async ({ handle, path, info }) => {
    if (expected !== undefined) assertVersion(info, expected)
    const size = Number(info.size)
    const sample = await readBytes(handle, Math.min(size, 8192), input.signal)
    const image = bitmapType(sample)
    const kind = kindFor(extname(path).slice(1).toLowerCase(), sample, image, sample.length < size)
    if (imageOnly && kind !== 'image' || kind === 'external' || kind === 'unsupported') {
      throw new SessionFileError(415, 'unsupported_content')
    }
    if (size > (kind === 'image' ? imageLimit : textLimit)) throw new SessionFileError(413, 'too_large')
    const body = size === sample.length ? sample : await readBytes(handle, size, input.signal)
    assertVersion(await handle.stat({ bigint: true }), version(info))
    if (kind !== 'image' && !isText(body)) throw new SessionFileError(415, 'unsupported_content')
    return { body, headers: { 'content-type': kind === 'image' ? image! : 'text/plain; charset=utf-8' } }
  })
}

export function downloadSessionFile(input: FileInput, send: (file: {
  headers: Record<string, string>; stream?: ReadStream
}) => Promise<void>): Promise<void> {
  return withFile(input, async ({ handle, path, info }) => {
    const size = Number(info.size)
    await send({
      headers: {
        'content-type': 'application/octet-stream',
        'content-disposition': attachmentHeader(basename(path)),
        'content-length': String(size),
      },
      stream: size ? handle.createReadStream({ start: 0, end: size - 1, autoClose: false }) : undefined,
    })
  })
}

export function desktopSessionFile(input: FileInput, action: 'open' | 'reveal'): Promise<SessionFileActionResult> {
  return withFile(input, async ({ handle, path, info, verifyPath }) => {
    if (action === 'open') {
      const extension = extname(path).slice(1).toLowerCase()
      const bytes = await readBytes(handle, inspectionSize(extension, Number(info.size)), input.signal)
      if (!canOpen(extension, bytes, info)) throw new SessionFileError(403, 'open_blocked')
    }
    const run = await desktopExecutor(input.desktop)
    if (!run) return { status: 'download' }
    await verifyPath()
    try { await run('/usr/bin/open', action === 'reveal' ? ['-R', path] : [path], input.signal) }
    catch { throw new SessionFileError(502, 'open_failed') }
    return { status: action === 'reveal' ? 'revealed' : 'opened' }
  })
}
