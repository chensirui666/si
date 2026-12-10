import type { ConversationMessage, FileChange } from '@agent-learning/server/protocol'

export type ChangedFile = {
  key: string
  displayPath: string
  added: number
  removed: number
  hasTotals: boolean
  changes: { id: string; change: FileChange }[]
}

export function groupFileChanges(entries: readonly ConversationMessage[]): ChangedFile[] {
  const files = new Map<string, ChangedFile>()
  for (const { id, fileChange: change, message, toolErrorCode } of entries) {
    if (!change || message.role !== 'toolResult' || message.isError || toolErrorCode ||
      (change.operation === 'edit' ? message.toolName !== 'edit' : message.toolName !== 'write')) continue
    if (change.operation !== 'create' && change.added === 0 && change.removed === 0) continue
    const { key, displayPath } = change
    let file = files.get(key)
    if (!file) {
      file = { key, displayPath, added: 0, removed: 0, hasTotals: true, changes: [] }
      files.set(key, file)
    }
    if (change.added === undefined) file.hasTotals = false
    else {
      file.added += change.added
      file.removed += change.removed
    }
    file.changes.push({ id, change })
  }
  return [...files.values()]
}
