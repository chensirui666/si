import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, open, readFile, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { estimateTextTokens, type ToolResultMessage } from '@agent-learning/model'
import type { ToolOutputFile } from './tool-runtime.js'

export type { ToolOutputFile } from './tool-runtime.js'

export const TOOL_RESULT_TOKEN_LIMIT = 12_500
export const BASH_TAIL_MAX_BYTES = 50 * 1024
export const BASH_TAIL_MAX_LINES = 2000
const headLength = 1500
const tailLength = 500
const previewLength = headLength + tailLength
// UTF-8 uses at most three bytes per UTF-16 code unit, even for supplementary characters.
const maxInlineSourceBytes = (TOOL_RESULT_TOKEN_LIMIT - 4) * 4 * 3

export type BashTailResult = {
  content: string
  truncated: boolean
  truncatedBy: 'lines' | 'bytes' | null
  totalLines?: number
  outputLines: number
  outputBytes: number
  partialFirstLine: boolean
}

function splitLinesForCounting(text: string): string[] {
  if (!text.length) return []
  const lines = text.split('\n')
  if (text.endsWith('\n')) lines.pop()
  return lines
}

function decodeUtf8Tail(bytes: Buffer): string {
  let start = 0
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

function sliceUtf8Tail(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  return decodeUtf8Tail(bytes.subarray(bytes.length - maxBytes))
}

export function countBufferNewlines(bytes: Buffer): number {
  let count = 0
  for (let index = 0; index < bytes.length; index++) {
    if (bytes[index] === 0x0a) count++
  }
  return count
}

function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1).replace(/\.0$/, '')} KiB`
  return `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MiB`
}

export function truncateBashTail(text: string, maxBytes = BASH_TAIL_MAX_BYTES, maxLines = BASH_TAIL_MAX_LINES): BashTailResult {
  const totalBytes = Buffer.byteLength(text, 'utf8')
  const lines = splitLinesForCounting(text)
  const totalLines = lines.length
  if (totalLines <= maxLines && totalBytes <= maxBytes) {
    return {
      content: text, truncated: false, truncatedBy: null,
      totalLines, outputLines: totalLines, outputBytes: totalBytes, partialFirstLine: false,
    }
  }

  const kept: string[] = []
  let outputBytes = 0
  let truncatedBy: 'lines' | 'bytes' = 'lines'
  let partialFirstLine = false

  for (let index = lines.length - 1; index >= 0 && kept.length < maxLines; index--) {
    const line = lines[index]!
    const lineBytes = Buffer.byteLength(line, 'utf8')
    const separator = kept.length > 0 ? 1 : 0
    if (outputBytes + lineBytes + separator > maxBytes) {
      truncatedBy = 'bytes'
      const remaining = maxBytes - outputBytes - separator
      // Keep the UTF-8-safe tail of a single over-long line instead of dropping it behind a short trailer.
      if ((kept.length === 0 || lineBytes > maxBytes) && remaining > 0) {
        const sliced = sliceUtf8Tail(line, remaining)
        kept.unshift(sliced)
        outputBytes += Buffer.byteLength(sliced, 'utf8') + separator
        partialFirstLine = true
      }
      break
    }
    kept.unshift(line)
    outputBytes += lineBytes + separator
  }

  const content = kept.join('\n')
  return {
    content, truncated: true, truncatedBy, totalLines,
    outputLines: kept.length, outputBytes: Buffer.byteLength(content, 'utf8'), partialFirstLine,
  }
}

export function formatBashTailRange(tail: BashTailResult, maxBytes = BASH_TAIL_MAX_BYTES): string {
  const limit = formatByteSize(maxBytes)
  if (tail.partialFirstLine) return `Showing last ${formatByteSize(tail.outputBytes)} (${limit} limit)`
  if (tail.totalLines !== undefined) {
    const start = Math.max(1, tail.totalLines - tail.outputLines + 1)
    const end = tail.totalLines
    const suffix = tail.truncatedBy === 'bytes' ? ` (${limit} limit)` : ''
    return `Showing lines ${start}-${end} of ${tail.totalLines}${suffix}`
  }
  return `Showing last ${tail.outputLines} lines (${limit} limit)`
}

export async function bashTailFromFile(file: FileHandle, size: number, options: {
  bodySize?: number
  newlines?: number
  suffix?: string
  maxBytes?: number
  maxLines?: number
} = {}): Promise<BashTailResult> {
  const { bodySize = size, newlines, suffix = '', maxBytes = BASH_TAIL_MAX_BYTES, maxLines = BASH_TAIL_MAX_LINES } = options
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const suffixNewlines = suffixBytes ? countBufferNewlines(Buffer.from(suffix, 'utf8')) : 0
  const fileBudget = maxBytes - suffixBytes

  if (fileBudget <= 0) {
    const tail = truncateBashTail(suffix, maxBytes, maxLines)
    const lastByte = suffix.charCodeAt(suffix.length - 1)
    const totalLines = newlines !== undefined ? newlines + suffixNewlines + (lastByte === 0x0a ? 0 : 1) : undefined
    return { ...tail, truncated: true, truncatedBy: tail.truncatedBy ?? 'bytes', totalLines }
  }

  if (size <= fileBudget + 1) {
    const bytes = await readToolOutputRange(file, 0, size)
    return truncateBashTail(bytes.toString('utf8') + suffix, maxBytes, maxLines)
  }

  const readLen = fileBudget + 1
  const startOffset = size - readLen
  const chunk = await readToolOutputRange(file, startOffset, readLen)
  const lastByte = suffixBytes ? suffix.charCodeAt(suffix.length - 1) : chunk[chunk.length - 1]
  const totalLines = newlines !== undefined ? newlines + suffixNewlines + (lastByte === 0x0a ? 0 : 1) : undefined

  const startsMidLine = chunk[0] !== 0x0a
  const windowBytes = chunk.subarray(1)
  if (startsMidLine) {
    const bodyEndInWindow = Math.max(0, bodySize - (startOffset + 1))
    const firstNewline = windowBytes.indexOf(0x0a)
    if (firstNewline !== -1 && firstNewline < bodyEndInWindow - 1) {
      const complete = windowBytes.subarray(firstNewline + 1).toString('utf8') + suffix
      const tail = truncateBashTail(complete, maxBytes, maxLines)
      return { ...tail, truncated: true, truncatedBy: tail.truncatedBy ?? 'bytes', totalLines }
    }
    const partial = decodeUtf8Tail(windowBytes) + suffix
    const tail = truncateBashTail(partial, maxBytes, maxLines)
    return { ...tail, truncated: true, truncatedBy: 'bytes', partialFirstLine: true, totalLines }
  }

  const complete = windowBytes.toString('utf8') + suffix
  const tail = truncateBashTail(complete, maxBytes, maxLines)
  return { ...tail, truncated: true, truncatedBy: tail.truncatedBy ?? 'bytes', totalLines }
}

async function bashSourceTailPreview(source: ToolOutputFile, suffix: string): Promise<BashTailResult> {
  const file = await open(source.path, 'r')
  try {
    return await bashTailFromFile(file, source.size, {
      bodySize: source.bodySize, newlines: source.newlines, suffix,
    })
  } finally { await file.close() }
}

type RetainOptions = {
  archiveLabel?: string
  recordArchive?: (path: string) => void
  notice?: string
  forceArchive?: boolean
  previewText?: string
  bashStatus?: string
}

function resultTextBlocks(content: ToolResultMessage['content']) {
  return content.flatMap(block => block.type === 'text' ? [block.text] : [])
}

function headOf(text: string) {
  return Array.from(text.slice(0, headLength * 2)).slice(0, headLength).join('')
}

function tailOf(text: string) {
  return Array.from(text.slice(-tailLength * 2)).slice(-tailLength).join('')
}

function formatEnds(head: string, tail: string) {
  return `${head}\n[Middle of tool result omitted]\n${tail}`
}

function boundedPreview(text: string) {
  if (text.length <= previewLength || (text.length <= previewLength * 2 && Array.from(text).length <= previewLength)) return text
  return formatEnds(headOf(text), tailOf(text))
}

export async function readToolOutputRange(file: FileHandle, position: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return bytes.subarray(0, offset)
}

async function sourcePreview(source: ToolOutputFile, suffix: string) {
  const file = await open(source.path, 'r')
  try {
    const first = await readToolOutputRange(file, 0, headLength * 4)
    const tailBytes = tailLength * 4 + 3
    const last = await readToolOutputRange(file, source.size - tailBytes, tailBytes)
    return formatEnds(headOf(new StringDecoder('utf8').write(first)), tailOf(last.toString('utf8') + suffix))
  } finally { await file.close() }
}

export class ToolResultRetention {
  constructor(readonly root?: string) {}

  private async destination(sessionId: string) {
    if (!this.root) throw new Error('Tool result archive directory is not configured')
    const directory = join(this.root, createHash('sha256').update(sessionId).digest('hex'))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return join(directory, randomUUID() + '.txt')
  }

  async saveText(sessionId: string, text: string) {
    const path = await this.destination(sessionId)
    const file = await open(path, 'wx', 0o600)
    try {
      try {
        await file.writeFile(text, 'utf8')
        await file.sync()
      } finally { await file.close() }
      return path
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async saveSource(sessionId: string, source: ToolOutputFile, suffix: string) {
    const path = await this.destination(sessionId)
    await copyFile(source.path, path, constants.COPYFILE_EXCL)
    try {
      const file = await open(path, 'a')
      try {
        await file.chmod(0o600)
        if (suffix) await file.writeFile(suffix, 'utf8')
        await file.sync()
      } finally { await file.close() }
      return path
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async retain(result: ToolResultMessage, sessionId: string, source?: ToolOutputFile, options?: RetainOptions): Promise<ToolResultMessage> {
    if (result.toolName === 'read') return result
    const { archiveLabel = 'Full result', recordArchive, notice, forceArchive, previewText, bashStatus } = options ?? {}
    const noticeBlock = notice ? { type: 'text' as const, text: '\n\n' + notice } : undefined
    const preview = (text: string, path?: string): ToolResultMessage => {
      const footer = path
        ? `[${archiveLabel} saved to ${path}. Use read with offset/column or search with grep.]`
        : '[Full result was not saved.]'
      return { ...result, content: [
        { type: 'text', text: (text ? text + '\n\n' : '') + footer + (noticeBlock?.text ?? '') },
        ...result.content.filter(block => block.type === 'image'),
      ] }
    }

    const trailingBlocks = source ? resultTextBlocks(result.content.slice(1)) : []
    const suffix = trailingBlocks.length ? '\n' + trailingBlocks.join('\n') : ''

    if (result.toolName === 'bash') {
      const bashPreview = (tail: BashTailResult, path?: string): ToolResultMessage => {
        const range = tail.truncated ? `${formatBashTailRange(tail)}. ` : ''
        const footer = path
          ? `[${range}${archiveLabel} saved to ${path}. Use read with offset/column or search with grep.]`
          : `[${range}Full result was not saved.]`
        const status = bashStatus && !tail.content.split('\n').includes(bashStatus) ? '\n\n' + bashStatus : ''
        return { ...result, content: [
          { type: 'text', text: (tail.content ? tail.content + '\n\n' : '') + footer + status + (noticeBlock?.text ?? '') },
          ...result.content.filter(block => block.type === 'image'),
        ] }
      }

      let fullText = ''
      let tail: BashTailResult
      try {
        if (source && source.size > BASH_TAIL_MAX_BYTES) {
          tail = await bashSourceTailPreview(source, suffix)
        } else {
          const inline = source ? {
            ...result, content: [{ type: 'text' as const, text: await readFile(source.path, 'utf8') }, ...result.content.slice(1)],
          } : result
          fullText = resultTextBlocks(inline.content).join('\n')
          tail = truncateBashTail(fullText)
          if (!forceArchive && !tail.truncated) {
            return noticeBlock ? { ...inline, content: [...inline.content, noticeBlock] } : inline
          }
        }
      } catch {
        return bashPreview(truncateBashTail(resultTextBlocks(result.content).join('\n')))
      }

      let path: string | undefined
      try {
        path = source ? await this.saveSource(sessionId, source, suffix) : await this.saveText(sessionId, fullText)
        recordArchive?.(path)
      } catch {
        if (path) await rm(path, { force: true }).catch(() => undefined)
        path = undefined
      }
      return bashPreview(tail, path)
    }

    let fullText = ''
    let displayText: string
    try {
      if (source && source.size > maxInlineSourceBytes) {
        displayText = forceArchive && previewText !== undefined ? boundedPreview(previewText) : await sourcePreview(source, suffix)
      } else {
        const inline = source ? {
          ...result, content: [{ type: 'text' as const, text: await readFile(source.path, 'utf8') }, ...result.content.slice(1)],
        } : result
        const blocks = resultTextBlocks(inline.content)
        // Charge the text blocks individually so the estimate also covers routes that add separators or preserve multiple blocks.
        const overBudget = blocks.reduce((total, block) => total + estimateTextTokens(block), 0) > TOOL_RESULT_TOKEN_LIMIT
        if (!forceArchive && !overBudget) {
          return noticeBlock ? { ...inline, content: [...inline.content, noticeBlock] } : inline
        }
        fullText = blocks.join('\n')
        const display = forceArchive && previewText !== undefined ? previewText : fullText
        const shouldBound = overBudget || (forceArchive && previewText === undefined) || estimateTextTokens(display) > TOOL_RESULT_TOKEN_LIMIT
        displayText = shouldBound ? boundedPreview(display) : display
      }
    } catch {
      return preview(boundedPreview(resultTextBlocks(result.content).join('\n')))
    }

    let path: string | undefined
    try {
      path = source ? await this.saveSource(sessionId, source, suffix) : await this.saveText(sessionId, fullText)
      recordArchive?.(path)
    } catch {
      if (path) await rm(path, { force: true }).catch(() => undefined)
      path = undefined
    }
    return preview(displayText, path)
  }
}
