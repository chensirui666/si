import { isUtf8 } from 'node:buffer'
import { structuredPatch } from 'diff'
import { MAX_FILE_CHANGE_BYTES, MAX_FILE_CHANGE_LINES, NO_FINAL_NEWLINE, type FileChange, type FileChangeHunk } from './file-change.js'

const MAX_INPUT_BYTES = 512 * 1024
const MAX_CREATION_BYTES = 8 * 1024 * 1024
const MAX_INPUT_LINES = 20_000
const MAX_EDIT_DISTANCE = 1_000
const DIFF_TIMEOUT_MS = 30

type Location = Pick<FileChange, 'operation' | 'displayPath' | 'key'>

function isLineEnd(bytes: Buffer, index: number) {
  return bytes[index] === 10 || (bytes[index] === 13 && bytes[index + 1] !== 10)
}

function* textLines(bytes: Buffer) {
  let start = 0
  for (let index = 0; index < bytes.length; index++) {
    if (!isLineEnd(bytes, index)) continue
    yield { start, end: index }
    start = index + 1
  }
  if (start < bytes.length) yield { start, end: bytes.length }
}

function diffText(bytes: Buffer) {
  // jsdiff recognizes LF and CRLF. Normalize bare CR while preserving CRLF in the preview.
  return bytes.toString('utf8').replace(/\r(?!\n)/g, '\n')
}

function* createdLines(bytes: Buffer) {
  for (const { start, end } of textLines(bytes)) {
    // Avoid decoding an oversized line just to discard it.
    if (end - start >= MAX_FILE_CHANGE_BYTES) yield null
    else yield '+' + bytes.toString('utf8', start, end)
    if (end === bytes.length) yield NO_FINAL_NEWLINE
  }
}

export function computeFileChange(location: Location, before: Buffer | undefined, after: Buffer): FileChange {
  let added = 0
  let removed = 0
  const hunks: FileChangeHunk[] = []
  if (before?.equals(after)) return { ...location, added, removed, hunks, truncated: false }

  if ((before && (!isUtf8(before) || before.includes(0))) || !isUtf8(after) || after.includes(0)) {
    return { ...location, omittedReason: 'non-text' }
  }

  const sources: { oldStart: number; newStart: number; lines: Iterable<string | null> }[] = []
  if (!before) {
    if (after.length > MAX_CREATION_BYTES) return { ...location, omittedReason: 'budget' }
    for (let index = 0; index < after.length; index++) {
      if (isLineEnd(after, index)) added++
    }
    if (after.length && !isLineEnd(after, after.length - 1)) added++
    if (added) sources.push({ oldStart: 1, newStart: 1, lines: createdLines(after) })
  } else {
    if (before.length + after.length > MAX_INPUT_BYTES) return { ...location, omittedReason: 'budget' }
    let lineCount = 0
    for (const bytes of [before, after]) {
      for (const _ of textLines(bytes)) {
        if (++lineCount > MAX_INPUT_LINES) return { ...location, omittedReason: 'budget' }
      }
    }
    const patch = structuredPatch('', '', diffText(before), diffText(after),
      undefined, undefined, { context: 3, maxEditLength: MAX_EDIT_DISTANCE, timeout: DIFF_TIMEOUT_MS })
    if (!patch) return { ...location, omittedReason: 'budget' }
    for (const hunk of patch.hunks) {
      for (const line of hunk.lines) {
        if (line[0] === '+') added++
        if (line[0] === '-') removed++
      }
      sources.push(hunk)
    }
  }

  // Budget the serialized sidecar, including quote and control-character escaping.
  const change = { ...location, added, removed, hunks, truncated: false }
  let bytes = Buffer.byteLength(JSON.stringify(change))
  let lineCount = 0
  for (const { oldStart, newStart, lines } of sources) {
    const hunk: FileChangeHunk = { oldStart, newStart, lines: [] }
    bytes += Buffer.byteLength(JSON.stringify(hunk)) + Number(hunks.length > 0)
    for (const line of lines) {
      if (line !== null) bytes += Buffer.byteLength(JSON.stringify(line)) + Number(hunk.lines.length > 0)
      if (line === null || ++lineCount > MAX_FILE_CHANGE_LINES || bytes > MAX_FILE_CHANGE_BYTES) {
        return { ...change, truncated: true }
      }
      if (!hunk.lines.length) hunks.push(hunk)
      hunk.lines.push(line)
    }
  }
  return change
}
