import { expect, it, vi } from 'vitest'
import { applyFileEdits } from '../src/edit-file.js'

it('counts densely overlapping exact matches without restarting the string search for every hit', () => {
  const original = 'a'.repeat(8192)
  const oldText = 'a'.repeat(4096)
  const indexOf = String.prototype.indexOf
  let searches = 0
  const spy = vi.spyOn(String.prototype, 'indexOf').mockImplementation(function (this: string, needle, offset) {
    if (this === original && needle === oldText) searches++
    return indexOf.call(this, needle, offset)
  })
  let result: ReturnType<typeof applyFileEdits>
  try {
    result = applyFileEdits(original, [{ oldText, newText: 'X' }])
  } finally {
    spy.mockRestore()
  }

  expect(result).toMatchObject({ ok: false, message: expect.stringContaining('Found 4097 matches') })
  expect(searches).toBeLessThanOrEqual(5)
})

it('counts and reports the first five line-end candidates after skipping interior overlaps', () => {
  const original = ('a'.repeat(32) + '  \r\n').repeat(7)
  const result = applyFileEdits(original, [{ oldText: 'aaaaaaaa\t', newText: 'X' }])

  expect(result).toMatchObject({
    ok: false,
    message: expect.stringMatching(/Found 7 matches.*lines: 1, 2, 3, 4, 5/),
  })
  if (!result.ok) expect(result.message).not.toContain('replaceAll')
})
