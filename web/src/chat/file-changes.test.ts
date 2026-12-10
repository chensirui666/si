import type { ConversationMessage, FileChange } from '@agent-learning/server/protocol'
import { expect, it } from 'vitest'
import { groupFileChanges } from './file-changes'

const edit = { operation: 'edit', displayPath: './file.txt', key: 'canonical', added: 1, removed: 2,
  truncated: false, hunks: [{ oldStart: 1, newStart: 1, lines: ['-one', '-two', '+three'] }] } satisfies FileChange

function entry(id: string, fileChange: FileChange, isError = false): ConversationMessage {
  return { id, fileChange, message: { role: 'toolResult', toolName: fileChange.operation === 'edit' ? 'edit' : 'write',
    toolCallId: id, timestamp: 1, isError, content: [] } }
}

it('groups aliases in execution order, adds totals, and includes an empty creation', () => {
  const edits = [
    entry('first', edit),
    entry('second', { ...edit, displayPath: 'alias', added: 3, removed: 0, truncated: true, hunks: [] }),
    entry('unchanged', { ...edit, operation: 'overwrite', key: 'same', added: 0, removed: 0, hunks: [] }),
    entry('failed', { ...edit, key: 'failed' }, true),
    entry('empty', { ...edit, operation: 'create', key: 'empty', added: 0, removed: 0, hunks: [] }),
  ]
  expect(groupFileChanges(edits)).toMatchObject([
    { key: 'canonical', displayPath: './file.txt', added: 4, removed: 2, hasTotals: true, changes: [{ id: 'first' }, { id: 'second' }] },
    { key: 'empty', added: 0, removed: 0, hasTotals: true, changes: [{ id: 'empty' }] },
  ])
})

it('omits totals for a file with a comparison that exceeded the budget', () => {
  expect(groupFileChanges([
    entry('normal', edit),
    entry('too-large', { operation: 'overwrite', displayPath: '/a/file.txt', key: edit.key, omittedReason: 'budget' }),
  ])).toMatchObject([{ key: edit.key, hasTotals: false, changes: [{ id: 'normal' }, { id: 'too-large' }] }])
})
