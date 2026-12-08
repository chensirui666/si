import type { EditParams } from './tools.js'

type Span = { start: number; end: number }
type Replacement = Span & { index: number; newText: string | undefined; repeatNeedle?: string }
type EditResult = { ok: true; content: string; receipt: string } | { ok: false; message: string; previews?: string }

const displayedMatches = 5
const newlinePattern = /\r\n|\r|\n/g
const trailingWhitespace = /(?<![ \t])[ \t]+(?=\n|$)/g

function countBefore(positions: number[], offset: number) {
  let low = 0
  let high = positions.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (positions[middle]! < offset) low = middle + 1
    else high = middle
  }
  return low
}

function sourceView(content: string) {
  const newlineOffsets: number[] = []
  const newlineStyles: string[] = []
  const crlfOffsets: number[] = []
  const text = content.replace(newlinePattern, (ending: string, offset: number) => {
    const position = offset - crlfOffsets.length
    newlineOffsets.push(position)
    newlineStyles.push(ending)
    if (ending === '\r\n') crlfOffsets.push(position)
    return '\n'
  })
  return {
    text,
    line: (offset: number) => countBefore(newlineOffsets, offset) + 1,
    originalOffset: (offset: number) => offset + countBefore(crlfOffsets, offset),
    newlineAt(offset: number) {
      const line = countBefore(newlineOffsets, offset)
      return newlineStyles[line] ?? newlineStyles[line - 1] ?? '\n'
    },
  }
}

function findMatches(text: string, needle: string, firstOnly: boolean, acceptEnd?: (end: number) => boolean) {
  const spans: Span[] = []
  let count = 0
  const recordMatch = (end: number) => {
    if (acceptEnd && !acceptEnd(end)) return false
    count++
    if (spans.length < displayedMatches) spans.push({ start: end - needle.length, end })
    return true
  }
  if (!needle) return { spans, count }

  let from = 0
  for (let probe = 0; probe < displayedMatches; probe++) {
    const start = text.indexOf(needle, from)
    if (start === -1 || (recordMatch(start + needle.length) && firstOnly)) return { spans, count }
    from = start + 1
  }
  if (from + needle.length > text.length) return { spans, count }

  // Reuse the matching prefix after each hit, so overlapping candidates never trigger a full rescan of the needle.
  const prefixes = new Uint32Array(needle.length)
  for (let offset = 1, matched = 0; offset < needle.length; offset++) {
    const code = needle.charCodeAt(offset)
    while (matched && code !== needle.charCodeAt(matched)) matched = prefixes[matched - 1]!
    if (code === needle.charCodeAt(matched)) matched++
    prefixes[offset] = matched
  }
  for (let offset = from, matched = 0; offset < text.length; offset++) {
    const code = text.charCodeAt(offset)
    while (matched && code !== needle.charCodeAt(matched)) matched = prefixes[matched - 1]!
    if (code === needle.charCodeAt(matched)) matched++
    if (matched === needle.length) {
      if (recordMatch(offset + 1) && firstOnly) break
      matched = prefixes[matched - 1]!
    }
  }
  return { spans, count }
}

function laterReplacementFirst(a: Replacement, b: Replacement) {
  return b.start - a.start || b.index - a.index
}

function insertReplacement(pending: Replacement[], replacement: Replacement) {
  let low = 0
  let high = pending.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if (laterReplacementFirst(pending[middle]!, replacement) < 0) low = middle + 1
    else high = middle
  }
  pending.splice(low, 0, replacement)
}

function trailingWhitespaceView(text: string) {
  const offsets: number[] = []
  const discarded: number[] = []
  let total = 0
  const trimmed = text.replace(trailingWhitespace, (removed: string, offset: number) => {
    offsets.push(offset - total)
    total += removed.length
    discarded.push(total)
    return ''
  })
  const afterWhitespace = (offset: number) => offset + (discarded[countBefore(offsets, offset + 1) - 1] ?? 0)
  return {
    trimmed,
    originalSpan({ start, end }: Span, startsOnBlankLine: boolean, endsWithWhitespace: boolean) {
      const from = startsOnBlankLine ? (start === 0 ? 0 : afterWhitespace(start - 1) + 1) : afterWhitespace(start)
      // Include the omitted run only when the anchor explicitly ends in horizontal whitespace.
      const to = endsWithWhitespace ? afterWhitespace(end) : afterWhitespace(end - 1) + 1
      return { start: from, end: to }
    },
  }
}

function comparableLine(line: string) {
  return line.replace(/[ \t]+/g, '')
    .replace(/[‘’‚‛]/g, "'")
    .replace(/[“”„‟]/g, '"')
    .replace(/[‐‑‒–—―−]/g, '-')
    .slice(0, 200)
}

function lineSimilarity(expected: string, actual: string) {
  if (expected === actual) return 1
  const shorter = Math.min(expected.length, actual.length)
  if (shorter < 6) return 0
  if (actual.includes(expected)) return 0.9
  let prefix = 0
  while (prefix < shorter && expected[prefix] === actual[prefix]) prefix++
  let suffix = 0
  while (prefix + suffix < shorter && expected.at(-1 - suffix) === actual.at(-1 - suffix)) suffix++
  const similarity = (prefix + suffix) / Math.max(expected.length, actual.length)
  return similarity >= 0.8 ? similarity : 0
}

function closestLines(lines: string[], needle: string) {
  const expected = [...new Set(needle.split('\n').map(comparableLine).filter(line => /[\p{L}\p{N}]/u.test(line)))].slice(0, 5)
  const closest: { line: number; similarity: number }[] = []
  for (const [index, line] of lines.entries()) {
    const comparable = comparableLine(line)
    const similarity = Math.max(0, ...expected.map(wanted => lineSimilarity(wanted, comparable)))
    if (!similarity) continue
    const higherThan = closest.findIndex(candidate => candidate.similarity < similarity)
    if (higherThan >= 0) closest.splice(higherThan, 0, { line: index + 1, similarity })
    else if (closest.length < 2) closest.push({ line: index + 1, similarity })
    if (closest.length > 2) closest.pop()
  }
  return closest.map(candidate => candidate.line).sort((a, b) => a - b)
}

function previewLine(line: string, max: number) {
  const clipped = line.length > max ? line.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : line
  return clipped.replaceAll('\t', '→').replaceAll(' ', '·')
}

function missingMatch(text: string, index: number, needle: string, replaceAll: boolean): EditResult {
  const lines = text.split('\n')
  if (lines.at(-1) === '') lines.pop()
  const candidates = closestLines(lines, needle)
  const ranges = (candidates.length ? candidates : [1]).map(line => {
    const offset = Math.max(1, line - 2)
    return { offset, limit: Math.max(1, Math.min(lines.length, line + 2) - offset + 1) }
  })
  const read = ranges.map(({ offset, limit }) => `read(offset=${offset}, limit=${limit})`).join(', ')
  const detail = replaceAll ? 'replaceAll: true requires exact matches. ' : ''
  const positions = candidates.length ? `Candidate lines: ${candidates.join(', ')}. ` : ''
  const message = `Edit ${index + 1}: oldText was not found. ${detail}${positions}Use ${read} to verify the source.`
  if (!candidates.length) return { ok: false, message }
  const snippets = ranges.map(({ offset, limit }) => lines.slice(offset - 1, offset + limit - 1)
    .map((line, index) => {
      const prefix = `${offset + index}: `
      return prefix + previewLine(line, 200 - prefix.length)
    }).join('\n'))
  return { ok: false, message, previews: `Readable source excerpts (→ = tab, · = space)\n${snippets.join('\n\n')}` }
}

function remaining(count: number) {
  return count > displayedMatches ? `, and ${count - displayedMatches} more` : ''
}

function lineRange(first: number, last: number) {
  return first === last ? `${first}` : `${first}–${last}`
}

export function applyFileEdits(original: string, edits: EditParams['edits']): EditResult {
  if (!edits.length || edits.some(({ oldText }) => !oldText.length)) {
    return { ok: false, message: 'Provide at least one edit with nonempty oldText' }
  }
  const bom = original.startsWith('\uFEFF') ? '\uFEFF' : ''
  const content = original.slice(bom.length)
  const source = sourceView(content)
  let fallback: ReturnType<typeof trailingWhitespaceView> | undefined
  const replacements: Replacement[] = []

  for (const [index, { oldText, newText, replaceAll = false }] of edits.entries()) {
    // Matching half a surrogate pair would change bytes outside the edit.
    if (/\p{Surrogate}/u.test(oldText) || /\p{Surrogate}/u.test(newText)) {
      return { ok: false, message: `Edit ${index + 1}: oldText and newText must be valid Unicode` }
    }
    const needle = oldText.replace(newlinePattern, '\n')
    const exact = findMatches(source.text, needle, replaceAll)
    let matches = exact
    if (!exact.count && !replaceAll) {
      const whitespaceView = fallback ??= trailingWhitespaceView(source.text)
      const trimmed = needle.replace(trailingWhitespace, '')
      // An erased blank first line must match a whole blank line, not a line ending after text.
      const startsOnBlankLine = /^[ \t]+\n/.test(needle)
      const endsWithWhitespace = /[ \t]$/.test(needle)
      const lookup = whitespaceView.trimmed
      const relaxed = findMatches(lookup, trimmed, false, end => {
        const start = end - trimmed.length
        return (!startsOnBlankLine || start === 0 || lookup[start - 1] === '\n')
          && (!endsWithWhitespace || lookup[end] === '\n' || end === lookup.length)
      })
      matches = { ...relaxed, spans: relaxed.spans.map(span => whitespaceView.originalSpan(span, startsOnBlankLine, endsWithWhitespace)) }
    }
    if (!matches.count) return missingMatch(source.text, index, needle, replaceAll)
    if (!replaceAll && matches.count > 1) {
      const lines = matches.spans.map(span => source.line(span.start)).join(', ')
      const next = exact.count ? ' Set replaceAll: true to replace every exact match.' : ''
      return {
        ok: false,
        message: `Edit ${index + 1}: oldText must match once. Found ${matches.count} matches (lines: ${lines}${remaining(matches.count)}). Add source context.${next}`,
      }
    }
    const replacementText = newText.replace(newlinePattern, '\n')
    const { start, end } = matches.spans[0]!
    replacements.push({ start, end, index, newText: replacementText === needle ? undefined : replacementText,
      ...(replaceAll && { repeatNeedle: needle }) })
  }

  // Keep just the next occurrence from each edit, in reverse source order so pop is cheap.
  replacements.sort(laterReplacementFirst)
  const chunks: string[] = []
  const parts: string[] = []
  const locations: ({ deletion: true; startLine: number; endLine: number } | ({ deletion: false } & Span))[] = []
  let previousEnd = 0
  let previousIndex = 0
  let cursor = 0
  let updatedLength = 0
  let count = 0
  while (replacements.length) {
    const replacement = replacements.pop()!
    const { start, end, newText, index, repeatNeedle } = replacement
    if (start < previousEnd) {
      return { ok: false, message: `Edits ${previousIndex + 1} and ${index + 1} overlap` }
    }
    previousEnd = end
    previousIndex = index
    if (repeatNeedle) {
      const nextStart = source.text.indexOf(repeatNeedle, end)
      if (nextStart !== -1) {
        replacement.start = nextStart
        replacement.end = nextStart + repeatNeedle.length
        insertReplacement(replacements, replacement)
      }
    }
    if (newText === undefined) continue
    const from = source.originalOffset(start)
    const to = source.originalOffset(end)
    const inserted = newText.replaceAll('\n', source.newlineAt(start))
    if (inserted === content.slice(from, to)) continue
    const insertedAt = updatedLength + from - cursor
    if (locations.length < displayedMatches) locations.push(inserted
      ? { deletion: false, start: insertedAt, end: insertedAt + inserted.length }
      : { deletion: true, startLine: source.line(start), endLine: source.line(end - 1) })
    parts.push(content.slice(cursor, from), inserted)
    if (parts.length === 2048) {
      chunks.push(parts.join(''))
      parts.length = 0
    }
    cursor = to
    updatedLength = insertedAt + inserted.length
    count++
  }
  parts.push(content.slice(cursor))
  chunks.push(parts.join(''))
  const updated = chunks.join('')
  if (updated === content) return { ok: false, message: 'The edits did not change the file' }
  const updatedNewlines = updated.matchAll(newlinePattern)
  let nextNewline = updatedNewlines.next().value
  let line = 1
  const updatedLine = (offset: number) => {
    while (nextNewline && nextNewline.index + nextNewline[0].length <= offset) {
      line++
      nextNewline = updatedNewlines.next().value
    }
    return line
  }
  const positions = locations.map(location => location.deletion
    ? `deleted match at original line ${lineRange(location.startLine, location.endLine)}`
    : `updated line ${lineRange(updatedLine(location.start), updatedLine(location.end - 1))}`)
  return { ok: true, content: bom + updated, receipt: `Replacements: ${count}\nChanged lines: ${positions.join(', ')}${remaining(count)}` }
}
