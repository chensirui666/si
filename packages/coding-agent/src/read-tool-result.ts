import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, type FileHandle } from 'node:fs/promises'
import { estimateTextTokens } from '@agent-learning/model'
import { readToolOutputRange, TOOL_RESULT_TOKEN_LIMIT } from './tool-result-retention.js'
import { MAX_OUTPUT_BYTES, MAX_OUTPUT_LINES } from './tool-runtime.js'

function utf8ContinuationByte(byte: number) {
  return (byte & 0xc0) === 0x80
}

function newlineByte(byte: number) {
  return byte === 10 || byte === 13
}

function archiveCharacterStart(bytes: Buffer, index: number) {
  if (!utf8ContinuationByte(bytes[index])) return index
  let first = index - 1
  while (first > 0 && first > index - 3 && utf8ContinuationByte(bytes[first])) first--
  const lead = bytes[first]
  const length = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1
  const sequence = bytes.subarray(first, first + length)
  return first >= 0 && first + length > index && sequence.length === length && isUtf8(sequence) ? first : index
}

async function archiveReadPosition(file: FileHandle, size: number, offset: number, column: number, signal: AbortSignal) {
  if (offset === 1 && column === 1) return 0
  let line = 1
  let byteColumn = 1
  let afterCR = false
  for (let position = 0; position < size;) {
    const bytes = await readToolOutputRange(file, position, Math.min(64 * 1024, size - position), signal)
    if (!bytes.length) break
    for (let index = 0; index < bytes.length; index++) {
      const byte = bytes[index]!
      if (afterCR && byte === 10) { afterCR = false; continue }
      afterCR = byte === 13
      if (line === offset && byteColumn === column && (column === 1 || !newlineByte(byte))) {
        const target = position + index
        if (column > 1 && utf8ContinuationByte(byte)) {
          const before = Math.max(0, target - 3)
          const around = await readToolOutputRange(file, before, Math.min(7, size - before), signal)
          if (archiveCharacterStart(around, target - before) !== target - before) {
            throw new Error('column must point to the first byte of a UTF-8 character on the starting line')
          }
        }
        return target
      }
      if (!newlineByte(byte)) { byteColumn++; continue }
      if (line === offset) throw new Error('column is beyond the starting line')
      line++
      byteColumn = 1
    }
    position += bytes.length
  }
  if (line === offset && column > 1 && byteColumn > 1) throw new Error('column is beyond the starting line')
  throw new Error('offset exceeds file length')
}

// Ripgrep reports byte offsets after stripping a UTF-8 BOM. Archived read counts that BOM.
export async function locateTextMatchPositions(path: string, byteOffsets: number[], keepBom: boolean, signal: AbortSignal) {
  const positions = new Map<number, { offset: number; column: number }>()
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const details = await file.stat()
    if (!details.isFile()) return positions
    const prefix = await readToolOutputRange(file, 0, Math.min(3, details.size), signal)
    const encodingMarker = prefix.length >= 2 ? prefix.readUInt16BE(0) : 0
    // Ripgrep also decodes UTF-16 with a BOM, but read requires UTF-8.
    if (encodingMarker === 0xfffe || encodingMarker === 0xfeff) return positions
    const bomLength = prefix.equals(Buffer.from([0xef, 0xbb, 0xbf])) ? 3 : 0
    const offsets = [...new Set(byteOffsets)].sort((left, right) => left - right)
    const end = Math.min(details.size, (offsets.at(-1) ?? -1) + bomLength + 1)
    let next = 0
    let line = 1
    let lineStart = keepBom ? 0 : bomLength
    let afterCR = false
    let position = bomLength
    while (position < end) {
      const bytes = await readToolOutputRange(file, position, Math.min(64 * 1024, end - position), signal)
      if (!bytes.length) break
      for (let index = 0; index < bytes.length; index++) {
        const byte = bytes[index]!
        const absolute = position + index
        if (offsets[next] === absolute - bomLength) {
          positions.set(offsets[next]!, { offset: line, column: newlineByte(byte) ? 1 : absolute - lineStart + 1 })
          next++
        }
        if (newlineByte(byte)) {
          if (byte !== 10 || !afterCR) line++
          lineStart = absolute + 1
        }
        afterCR = byte === 13
      }
      position += bytes.length
    }
    return positions
  } finally { await file.close() }
}

const nextArchiveLine = (offset: number) => `\n\n[Output truncated. Continue with offset=${offset}]`

function archiveLineSegment(bytes: Buffer, end: number, offset: number, column: number) {
  const segment = (size: number) => bytes.toString('utf8', 0, size)
    + `\n\n[Line continues. Use offset=${offset} column=${column + size}]`
  let low = 1
  let high = Math.min(end - 1, MAX_OUTPUT_BYTES)
  let best = 1
  while (low <= high) {
    const middle = Math.floor((low + high) / 2)
    const length = archiveCharacterStart(bytes, middle)
    if (estimateTextTokens(segment(length)) <= TOOL_RESULT_TOKEN_LIMIT) {
      best = Math.max(best, length)
      low = middle + 1
    } else high = middle - 1
  }
  return segment(best)
}

async function readArchivedWindow(file: FileHandle, size: number, offset: number, column: number, limit: number, signal: AbortSignal) {
  const position = await archiveReadPosition(file, size, offset, column, signal)
  const bytes = await readToolOutputRange(file, position, Math.min(MAX_OUTPUT_BYTES + 4, size - position), signal)
  const endOfFile = position + bytes.length >= size
  let content = ''
  let start = 0
  let rows = 0
  while (start < bytes.length && rows < Math.min(limit, MAX_OUTPUT_LINES)) {
    let end = start
    while (end < bytes.length && !newlineByte(bytes[end]!)) end++
    const hasNewline = end < bytes.length
    const next = hasNewline ? end + (bytes[end] === 13 && bytes[end + 1] === 10 ? 2 : 1) : end
    const hasMore = position + next < size
    const candidate = content + (rows ? '\n' : '') + bytes.toString('utf8', start, end)
    const notice = hasMore ? nextArchiveLine(offset + rows + 1) : hasNewline ? '\n' : ''
    if ((!hasNewline && !endOfFile) || end > MAX_OUTPUT_BYTES || estimateTextTokens(candidate + notice) > TOOL_RESULT_TOKEN_LIMIT) {
      if (!rows) return archiveLineSegment(bytes, end, offset, column)
      break
    }
    if (!hasMore) return candidate + notice
    content = candidate
    start = next
    rows++
  }
  return rows ? content + nextArchiveLine(offset + rows) : content
}

export async function readArchivedToolResult(path: string, offset: number, column: number, limit: number, signal: AbortSignal) {
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const before = await file.stat({ bigint: true })
    if (!before.isFile()) throw new Error(`Not a file: ${path}`)
    const content = await readArchivedWindow(file, Number(before.size), offset, column, limit, signal)
    const hash = createHash('sha256')
    // The preview is bounded even when the fingerprint covers the complete archive.
    for await (const bytes of file.createReadStream({ start: 0, autoClose: false, signal })) hash.update(bytes)
    const after = await file.stat({ bigint: true })
    if (before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new Error(`File changed while being read: ${path}. Use read again.`)
    }
    return { content, version: hash.digest('hex') }
  } finally { await file.close() }
}
