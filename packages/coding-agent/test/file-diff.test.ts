import { expect, it } from 'vitest'
import { isFileChange, isFileChangeResult, MAX_FILE_CHANGE_BYTES, NO_FINAL_NEWLINE } from '../src/file-change.js'
import { computeFileChange } from '../src/file-diff.js'

const diff = (before: string | Buffer | undefined, after: string, operation = before === undefined ? 'create' as const : 'edit' as const) =>
  computeFileChange({ operation, displayPath: 'note.txt', key: '/work/note.txt' },
    typeof before === 'string' ? Buffer.from(before) : before, Buffer.from(after))

it('records multiple hunks with three context lines and separate starting line numbers', () => {
  const lines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}\n`).join('')
  const change = diff(lines, lines.replace('line 5\n', 'first\nsecond\n').replace('line 18\n', 'last\n'))
  expect(change).toMatchObject({ added: 3, removed: 2, truncated: false, hunks: [
    { oldStart: 2, newStart: 2, lines: [' line 2', ' line 3', ' line 4', '-line 5', '+first', '+second', ' line 6', ' line 7', ' line 8'] },
    { oldStart: 15, newStart: 16, lines: [' line 15', ' line 16', ' line 17', '-line 18', '+last', ' line 19', ' line 20', ' line 21'] },
  ] })
  expect(isFileChange(change)).toBe(true)
})

it('preserves BOM, CRLF and blank lines and marks a missing final newline', () => {
  expect(diff('\uFEFFfirst\r\n\r\nold', '\uFEFFfirst\r\n\r\nnew\n')).toMatchObject({ added: 1, removed: 1, hunks: [
    { oldStart: 1, newStart: 1, lines: [' \uFEFFfirst\r', ' \r', '-old', NO_FINAL_NEWLINE, '+new'] },
  ] })
  expect(diff('same\r\n', 'same\n')).toMatchObject({ added: 1, removed: 1, hunks: [{ lines: ['-same\r', '+same'] }] })
})

it('records empty creation and unchanged writes with zero lines', () => {
  expect(diff(undefined, '')).toMatchObject({ operation: 'create', added: 0, removed: 0, hunks: [] })
  expect(diff(undefined, 'first\n\nlast')).toMatchObject({ operation: 'create', added: 3, removed: 0,
    hunks: [{ lines: ['+first', '+', '+last', NO_FINAL_NEWLINE] }] })
  expect(computeFileChange({ operation: 'overwrite', displayPath: 'note', key: 'note' }, Buffer.from('first\n'), Buffer.from('first\n')))
    .toMatchObject({ operation: 'overwrite', added: 0, removed: 0, hunks: [] })
  expect(diff(Buffer.from([255, 0]), 'new')).toHaveProperty('omittedReason', 'non-text')
})

it('caps saved lines and actual UTF-8 JSON bytes while retaining exact totals', () => {
  const long = diff(undefined, 'line\n'.repeat(600))
  expect(long).toMatchObject({ added: 600, removed: 0, truncated: true })
  expect(long.hunks?.[0]?.lines).toHaveLength(400)
  const wide = diff('old\n', ('🖊\t"'.repeat(100) + '\n').repeat(120))
  expect(wide).toMatchObject({ added: 120, removed: 1, truncated: true })
  expect(Buffer.byteLength(JSON.stringify(wide))).toBeLessThanOrEqual(MAX_FILE_CHANGE_BYTES)
  expect(isFileChange(wide)).toBe(true)
  const largeCreation = diff(undefined, 'first line\n' + 'x'.repeat(600 * 1024))
  expect(largeCreation).toMatchObject({ added: 2, removed: 0, truncated: true, hunks: [{ lines: ['+first line'] }] })
})

it('drops compare statistics when input bytes, line count, or edit distance exceed the computation budget', () => {
  for (const [before, after] of [
    ['x'.repeat(512 * 1024), 'new'],
    ['x\n'.repeat(10_001), 'y\n'.repeat(10_000)],
    ['old\n'.repeat(600), 'new\n'.repeat(600)],
  ]) {
    const change = diff(before, after)
    expect(change).toHaveProperty('omittedReason', 'budget')
    expect(change).not.toHaveProperty('added')
    expect(isFileChange(change)).toBe(true)
  }
})

it('counts bare CR lines on creation and uses their positions for separate edits', () => {
  expect(diff(undefined, 'first\r\rthird\r')).toMatchObject({ added: 3, removed: 0, hunks: [{ lines: ['+first', '+', '+third'] }] })
  expect(diff(undefined, 'first\r\n\rthird\nlast')).toMatchObject({
    added: 4, hunks: [{ lines: ['+first\r', '+', '+third', '+last', NO_FINAL_NEWLINE] }],
  })
  const lines = Array.from({ length: 24 }, (_, index) => `line ${index + 1}\r`).join('')
  expect(diff(lines, lines.replace('line 5\r', 'first\rsecond\r').replace('line 18\r', 'last\r'))).toMatchObject({
    added: 3, removed: 2, hunks: [
      { oldStart: 2, newStart: 2, lines: [' line 2', ' line 3', ' line 4', '-line 5', '+first', '+second', ' line 6', ' line 7', ' line 8'] },
      { oldStart: 15, newStart: 16, lines: [' line 15', ' line 16', ' line 17', '-line 18', '+last', ' line 19', ' line 20', ' line 21'] },
    ],
  })
})

it.each([
  { oldStart: 3, newStart: 10 },
  { oldStart: 10, newStart: 3 },
  { oldStart: 5, newStart: 10 },
  { oldStart: 10, newStart: 5 },
])('rejects non-increasing hunk starts %j in an otherwise valid tool result', start => {
  const change = {
    operation: 'edit', displayPath: 'note.txt', key: '/work/note.txt', added: 2, removed: 2, truncated: false,
    hunks: [
      { oldStart: 5, newStart: 5, lines: ['-one', '+two'] },
      { oldStart: 10, newStart: 10, lines: ['-three', '+four'] },
    ],
  }
  const result = { role: 'toolResult' as const, toolName: 'edit', toolCallId: 'edit', isError: false, timestamp: 1, content: [] }
  expect(isFileChangeResult(change, result)).toBe(true)
  expect(isFileChangeResult({ ...change, hunks: [change.hunks[0], { ...change.hunks[1], ...start }] }, result)).toBe(false)
})
