import { expect, it } from 'vitest'
import { applyFileEdits } from '../src/edit-file.js'

it('preserves untouched CR and LF at a deletion seam and uses the resulting physical line numbers', () => {
  const original = '\uFEFFα\rCUT\nβ\r\nΩ'
  expect(applyFileEdits(original, [
    { oldText: 'Ω', newText: '甲\n乙' },
    { oldText: 'CUT', newText: '' },
  ])).toEqual({
    ok: true,
    content: '\uFEFFα\r\nβ\r\n甲\r\n乙',
    receipt: 'Replacements: 2\nChanged lines: deleted match at original line 2, updated line 3–4',
  })
})

it('steps past each literal hit when replacing all overlapping candidates', () => {
  const oldText = 'aa'
  const newText = 'X'
  expect(applyFileEdits('aaaaa', [{ oldText, newText }])).toMatchObject({
    ok: false, message: expect.stringContaining('Found 4 matches'),
  })
  expect(applyFileEdits('aaaaa', [{ oldText, newText, replaceAll: true }])).toMatchObject({
    ok: true, content: 'XXa', receipt: expect.stringContaining('Replacements: 2'),
  })
})

it('applies interleaved replaceAll edits in source order across output chunks', () => {
  const original = 'a b\n'.repeat(1300)
  const result = applyFileEdits(original, [
    { oldText: 'b', newText: 'B\n+', replaceAll: true },
    { oldText: 'a', newText: 'A', replaceAll: true },
  ])
  expect(result).toMatchObject({
    ok: true,
    content: 'A B\n+\n'.repeat(1300),
    receipt: expect.stringContaining('Replacements: 2600\nChanged lines: updated line 1, updated line 1–2, updated line 3'),
  })
})

it('finds range overlaps at later replaceAll occurrences', () => {
  expect(applyFileEdits('a b aX', [
    { oldText: 'a', newText: 'A', replaceAll: true },
    { oldText: 'aX', newText: 'AX' },
  ])).toEqual({ ok: false, message: 'Edits 1 and 2 overlap' })
})

it('does not match away a leading blank line against a nonblank source line', () => {
  const edit = { oldText: '  \nsecond', newText: 'updated' }
  expect(applyFileEdits('first\nsecond\n', [edit])).toMatchObject({
    ok: false, message: expect.stringContaining('was not found'),
  })
})

it('consumes the actual leading blank line when its trailing whitespace differs', () => {
  expect(applyFileEdits('heading\n\t\t\r\nsecond\nend', [{ oldText: '  \nsecond', newText: 'updated' }]))
    .toMatchObject({ ok: true, content: 'heading\nupdated\nend' })
})

it('treats identical text as a no-op even when the source uses mixed line endings', () => {
  const original = 'a\r\nb\nc\nother\r\n'
  const same = { oldText: 'a\nb\nc', newText: 'a\nb\nc' }
  expect(applyFileEdits(original, [same])).toMatchObject({ ok: false, message: 'The edits did not change the file' })
  expect(applyFileEdits(original, [same, { oldText: 'other', newText: 'changed' }])).toMatchObject({
    ok: true, content: 'a\r\nb\nc\nchanged\r\n', receipt: expect.stringContaining('Replacements: 1'),
  })
})

it('reports the original line of removed text while preserving the rest of that line', () => {
  expect(applyFileEdits('keep DELETE this\n', [{ oldText: ' DELETE', newText: '' }])).toMatchObject({
    ok: true,
    content: 'keep this\n',
    receipt: expect.stringContaining('deleted match at original line 1'),
  })
})

it.each([
  {
    case: 'a Tab at the end of a nonblank line',
    original: '\uFEFFleft\rabc \t\r\nright\n', oldText: 'abc\t\t', tail: ' \t', expected: '\uFEFFleft\rX\r\nright\n',
  },
  {
    case: 'a blank final anchor line before CRLF',
    original: 'left\nabc\r\n  \r\nright', oldText: 'abc\n\t', tail: '  ', expected: 'left\nX\r\nright',
  },
  {
    case: 'an unterminated blank final anchor line',
    original: 'left\rabc\r\n  ', oldText: 'abc\n\t', tail: '  ', expected: 'left\rX',
  },
])('includes the source whitespace when the fallback anchor ends in $case', ({ original, oldText, tail, expected }) => {
  expect(applyFileEdits(original, [
    { oldText, newText: 'X' },
    { oldText: tail, newText: 'Y' },
  ])).toEqual({ ok: false, message: 'Edits 1 and 2 overlap' })
  expect(applyFileEdits(original, [{ oldText, newText: 'X' }])).toMatchObject({ ok: true, content: expected })
})

it('preserves untargeted line-end whitespace after the fallback anchor', () => {
  const original = '\uFEFFleft\rabc\t\r\nend  \r\nright\n'
  const replacement = { oldText: 'abc\nend', newText: 'X' }
  expect(applyFileEdits(original, [replacement])).toMatchObject({ ok: true, content: '\uFEFFleft\rX  \r\nright\n' })
  expect(applyFileEdits(original, [replacement, { oldText: '  ', newText: 'Y' }]))
    .toMatchObject({ ok: true, content: '\uFEFFleft\rXY\r\nright\n' })
})

it('requires the last whitespace-only anchor line to match a blank source line', () => {
  expect(applyFileEdits('abc\r\nright', [{ oldText: 'abc\n\t', newText: 'X' }]))
    .toMatchObject({ ok: false, message: expect.stringContaining('was not found') })
})

it.each([
  { oldText: 'abc\t\t', newText: 'X' },
  { oldText: 'abc\n', newText: 'X\n' },
])('leaves trailing whitespace on the next logical line intact for $oldText', edit => {
  expect(applyFileEdits('left\rabc \t\r\n  \r\nright\n', [edit]))
    .toMatchObject({ ok: true, content: 'left\rX\r\n  \r\nright\n' })
})
