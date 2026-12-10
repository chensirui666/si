import type { ModelMessage } from '@agent-learning/model'

export const MAX_FILE_CHANGE_LINES = 400
export const MAX_FILE_CHANGE_BYTES = 32 * 1024
export const NO_FINAL_NEWLINE = '\\ No newline at end of file'

export type FileChangeHunk = { oldStart: number; newStart: number; lines: string[] }
type FileChangeLocation = { operation: 'edit' | 'create' | 'overwrite'; displayPath: string; key: string }
export type FileChange = FileChangeLocation & (
  | { added: number; removed: number; truncated: boolean; hunks: FileChangeHunk[]; omittedReason?: never }
  | { omittedReason: 'budget' | 'non-text'; added?: never; removed?: never; truncated?: never; hunks?: never }
)

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const count = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const label = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && !value.includes('\0')
const encoder = new TextEncoder()

export function isFileChange(value: unknown): value is FileChange {
  if (!record(value) || !label(value.key) || !label(value.displayPath)
    || (value.operation !== 'edit' && value.operation !== 'create' && value.operation !== 'overwrite')) return false
  const pathCharacters = value.key.length + value.displayPath.length
  if (pathCharacters >= MAX_FILE_CHANGE_BYTES) return false
  if (value.omittedReason !== undefined) {
    return Object.keys(value).length === 4 && (value.omittedReason === 'budget' || value.omittedReason === 'non-text')
      && encoder.encode(JSON.stringify(value)).length <= MAX_FILE_CHANGE_BYTES
  }
  if (Object.keys(value).length !== 7 || !count(value.added) || !count(value.removed) || (value.operation === 'create' && value.removed !== 0)
    || typeof value.truncated !== 'boolean' || !Array.isArray(value.hunks) || value.hunks.length > MAX_FILE_CHANGE_LINES) return false
  let lines = 0
  let characters = pathCharacters
  let added = 0
  let removed = 0
  let previousOldStart = 0
  let previousNewStart = 0
  for (const hunk of value.hunks) {
    if (!record(hunk) || Object.keys(hunk).length !== 3 || !count(hunk.oldStart) || !count(hunk.newStart)
      || hunk.oldStart <= previousOldStart || hunk.newStart <= previousNewStart
      || hunk.oldStart > Number.MAX_SAFE_INTEGER - MAX_FILE_CHANGE_LINES || hunk.newStart > Number.MAX_SAFE_INTEGER - MAX_FILE_CHANGE_LINES
      || !Array.isArray(hunk.lines) || !hunk.lines.length || (lines += hunk.lines.length) > MAX_FILE_CHANGE_LINES) return false
    previousOldStart = hunk.oldStart
    previousNewStart = hunk.newStart
    for (const line of hunk.lines) {
      if (typeof line !== 'string' || (characters += line.length) > MAX_FILE_CHANGE_BYTES || line.includes('\n')
        || (line !== NO_FINAL_NEWLINE && line[0] !== ' ' && line[0] !== '+' && line[0] !== '-')) return false
      if (line[0] === '+') added++
      if (line[0] === '-') removed++
    }
  }
  return (value.truncated ? added <= value.added && removed <= value.removed : added === value.added && removed === value.removed)
    && encoder.encode(JSON.stringify(value)).length <= MAX_FILE_CHANGE_BYTES
}

export function isFileChangeResult(value: unknown, message: ModelMessage, errorCode?: string): value is FileChange {
  if (message.role !== 'toolResult' || message.isError || errorCode || !isFileChange(value)) return false
  return value.operation === 'edit' ? message.toolName === 'edit' : message.toolName === 'write'
}
