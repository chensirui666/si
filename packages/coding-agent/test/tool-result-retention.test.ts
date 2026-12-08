import { mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { estimateTextTokens, type ToolResultMessage } from '@agent-learning/model'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createLocalTools } from '../src/local-tools.js'
import { BASH_TAIL_MAX_BYTES, BASH_TAIL_MAX_LINES, ToolResultRetention } from '../src/tool-result-retention.js'
import { ToolRuntime } from '../src/tool-runtime.js'

let directory: string
let root: string

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'tool-result-retention-'))
  root = join(directory, 'tool-results')
})
afterEach(async () => { await rm(directory, { recursive: true, force: true }) })

function result(text: string, toolName = 'mcp__demo__fetch'): ToolResultMessage {
  return { role: 'toolResult', toolCallId: 'call-1', toolName, isError: false, timestamp: 1, content: [{ type: 'text', text }] }
}

function textOf(message: ToolResultMessage) {
  return message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
}

function archivePath(message: ToolResultMessage) {
  const path = /Full result saved to (.*?\.txt)\./.exec(textOf(message))?.[1]
  expect(path).toBeDefined()
  return path!
}

it('keeps the exact text budget and read results intact', async () => {
  const retention = new ToolResultRetention(root)
  const boundary = result('a'.repeat(49_982))
  expect(estimateTextTokens(textOf(boundary))).toBe(12_500)
  expect(await retention.retain(boundary, 'session')).toBe(boundary)
  const page = result('汉😀'.repeat(20_000) + '\n\n[可用 offset=2 继续读取]', 'read')
  expect(estimateTextTokens(textOf(page))).toBeGreaterThan(12_500)
  const recordArchive = vi.fn()
  expect(await retention.retain(page, 'session', undefined, {
    recordArchive, forceArchive: true, notice: '额外提示',
  })).toBe(page)
  expect(recordArchive).not.toHaveBeenCalled()
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
  const overBudget = 'a'.repeat(49_983)
  expect(estimateTextTokens(overBudget)).toBe(12_501)
  const path = archivePath(await retention.retain(result(overBudget), 'session'))
  expect(await readFile(path, 'utf8')).toBe(overBudget)
})

it('charges each text block and preserves text block boundaries in the file', async () => {
  const retention = new ToolResultRetention(root)
  const text = 'a'.repeat(24_982)
  const tail = 'b'.repeat(24_982)
  const original = result(text)
  original.content.push({ type: 'image', mimeType: 'image/png', data: 'ignored in the text budget' }, { type: 'text', text: tail })
  expect(estimateTextTokens(text) + estimateTextTokens(tail)).toBe(12_500)
  expect(await retention.retain(original, 'session')).toBe(original)
  original.content.push({ type: 'text', text: 'last block' })
  expect(estimateTextTokens(textOf(original))).toBeLessThanOrEqual(12_500)

  const retained = await retention.retain(original, 'session')
  expect(await readFile(archivePath(retained), 'utf8')).toBe(text + '\n' + tail + '\nlast block')
})

it('adds a display notice to short output and records only archives that were saved', async () => {
  const retention = new ToolResultRetention(root)
  const original = result('短结果😀', 'web_fetch')
  const notice = '已按每页字符上限显示。'
  const recordArchive = vi.fn()
  expect(textOf(await retention.retain(original, 'session', undefined, { notice, recordArchive }))).toBe('短结果😀\n\n' + notice)
  expect(recordArchive).not.toHaveBeenCalled()

  const updated = await retention.retain(original, 'session', undefined, { forceArchive: true, notice, recordArchive })
  const path = archivePath(updated)
  expect(recordArchive).toHaveBeenCalledExactlyOnceWith(path)
  expect(await readFile(path, 'utf8')).toBe('短结果😀')
  expect(textOf(updated)).toMatch(/^短结果😀\n\n\[Full result saved to/)
  expect(textOf(updated)).not.toContain('Middle of tool result omitted')
  expect(textOf(updated)).toMatch(/\n\n已按每页字符上限显示。$/)
})

it('uses the tool preview for display while archiving the full output', async () => {
  const retention = new ToolResultRetention(root)
  const previewText = '读'.repeat(1900) + '😀'.repeat(700)
  const withinBudget = result('body'.repeat(5_000), 'web_fetch')
  const displayed = await retention.retain(withinBudget, 'session', undefined, { forceArchive: true, previewText })
  expect(textOf(displayed).startsWith(previewText + '\n\n')).toBe(true)
  expect(await readFile(archivePath(displayed), 'utf8')).toBe(textOf(withinBudget))

  const overBudget = result('body'.repeat(20_000), 'web_fetch')
  const retained = await retention.retain(overBudget, 'session', undefined, { forceArchive: true, previewText })
  expect(textOf(retained).split('\n').slice(0, 3)).toEqual(['读'.repeat(1500), '[Middle of tool result omitted]', '😀'.repeat(500)])
  expect(await readFile(archivePath(retained), 'utf8')).toBe(textOf(overBudget))
})

it('archives text over budget and keeps exactly the Unicode ends, images and tool state', async () => {
  const head = '😀'.repeat(1499) + '汉'
  const middle = 'a'.repeat(48_000) + 'MID-34741'
  const tail = '界' + '✨'.repeat(499)
  const original = { ...result(head + middle + tail), isError: true }
  const image = { type: 'image' as const, mimeType: 'image/png' as const, data: 'image' }
  original.content.push(image)
  const retained = await new ToolResultRetention(root).retain(original, '../outside')
  expect(retained).toMatchObject({ ...original, content: expect.any(Array) })
  expect(retained.content).toContain(image)
  expect(textOf(retained).split('\n').slice(0, 3)).toEqual([head, '[Middle of tool result omitted]', tail])
  expect(textOf(retained)).not.toContain('MID-34741')
  const path = archivePath(retained)
  expect(path.startsWith(root + '/')).toBe(true)
  expect((await stat(path)).mode & 0o777).toBe(0o600)
  expect((await stat(join(path, '..'))).mode & 0o777).toBe(0o700)
  expect(await readFile(path, 'utf8')).toBe(head + middle + tail)
})

it('keeps the useful preview and true result state when storage is unavailable', async () => {
  await writeFile(root, 'a regular file cannot be used as a directory')
  const original = result('left' + 'q'.repeat(80_000) + 'right')
  const recordArchive = vi.fn()
  const retained = await new ToolResultRetention(root).retain(original, 'session', undefined, { recordArchive })
  expect(retained).toMatchObject({ ...original, content: expect.any(Array) })
  expect(textOf(retained)).toMatch(/^left[\s\S]*right\n\n\[Full result was not saved\.\]$/)
  expect(textOf(retained)).not.toContain(root)
  expect(recordArchive).not.toHaveBeenCalled()
})

it('uses the complete file for both small outputs and large output previews', async () => {
  const path = join(directory, 'runtime-output.txt')
  const retention = new ToolResultRetention(root)
  const truncated = result('execution preview')
  const short = '汉'.repeat(30_000)
  await writeFile(path, short)
  const inline = await retention.retain(truncated, 'session', { path, size: Buffer.byteLength(short) })
  expect(textOf(inline)).toBe(short)
  const head = '😀'.repeat(1500)
  const tail = '👍'.repeat(500)
  const long = head + '汉'.repeat(120_000) + tail
  const status = '最终状态：成功。'
  truncated.content.push({ type: 'text', text: status })
  await writeFile(path, long)
  const retained = await retention.retain(truncated, 'session', { path, size: Buffer.byteLength(long) })
  expect(textOf(retained).startsWith(head + '\n[Middle of tool result omitted]\n' + Array.from(tail + '\n' + status).slice(-500).join(''))).toBe(true)
  await rm(path)
  expect(await readFile(archivePath(retained), 'utf8')).toBe(long + '\n' + status)
})

it('pages archived text within the budget including escaped text and continuation notices', async () => {
  const raw = '\uFEFF' + '\\"汉😀\u0000'.repeat(18_000)
  const path = await realpath(archivePath(await new ToolResultRetention(root).retain(result('before\r\n' + raw + '\r\nnext\r\n'), 'session')))
  const signal = new AbortController().signal
  const read = createLocalTools(new ToolRuntime(), 'session', root).read
  let column = 1
  const pieces: string[] = []
  for (let attempt = 0; attempt < 15; attempt++) {
    const output = await read({ path, offset: 2, column, limit: 1 }, { cwd: directory, signal }) as string
    expect(estimateTextTokens(output)).toBeLessThanOrEqual(12_500)
    const [content, notice] = output.split('\n\n')
    pieces.push(content!)
    const next = /offset=2 column=(\d+)/.exec(notice ?? '')
    if (!next) {
      expect(notice).toContain('offset=3')
      break
    }
    expect(Number(next[1])).toBe(column + Buffer.byteLength(content!))
    column = Number(next[1])
  }
  expect(pieces.join('')).toBe(raw)
  await expect(read({ path, offset: 3 }, { cwd: directory, signal })).resolves.toBe('next\n')
})

it('keeps bash results up to 2,000 lines and 50 KiB intact without applying the 12,500-token limit', async () => {
  const retention = new ToolResultRetention(root)
  const exactBytes = result('a'.repeat(BASH_TAIL_MAX_BYTES), 'bash')
  expect(estimateTextTokens(textOf(exactBytes))).toBeGreaterThan(12_500)
  expect(await retention.retain(exactBytes, 'session')).toBe(exactBytes)

  const exactLines = result(Array.from({ length: BASH_TAIL_MAX_LINES }, (_, index) => `line-${index + 1}`).join('\n') + '\n', 'bash')
  expect(await retention.retain(exactLines, 'session')).toBe(exactLines)
  await expect(stat(root)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('truncates bash results by keeping the last 2,000 lines and archives the full text', async () => {
  const retention = new ToolResultRetention(root)
  const lines = Array.from({ length: BASH_TAIL_MAX_LINES + 50 }, (_, index) => `line-${index + 1}`)
  const full = lines.join('\n') + '\nExit code 1'
  const retained = await retention.retain({ ...result(full, 'bash'), isError: true }, 'session')
  const shown = textOf(retained)
  expect(retained.isError).toBe(true)
  expect(shown).not.toContain('line-1\n')
  expect(shown).not.toContain('line-51\n')
  expect(shown).toContain('line-52\n')
  expect(shown).toContain(`line-${BASH_TAIL_MAX_LINES + 50}\nExit code 1`)
  expect(shown).toMatch(/\[Showing lines 52-2051 of 2051\. Full result saved to .+?\.txt\. Use read with offset\/column or search with grep\.\]/)
  expect(await readFile(archivePath(retained), 'utf8')).toBe(full)
})

it('truncates multi-line bash output at 50 KiB on whole line boundaries and preserves a giant single-line tail', async () => {
  const retention = new ToolResultRetention(root)
  const multi = Array.from({ length: 70 }, (_, index) => `L${String(index + 1).padStart(2, '0')}-${'x'.repeat(1000)}`).join('\n') + '\nExit code 0'
  const multiRetained = await retention.retain(result(multi, 'bash'), 'session')
  const multiText = textOf(multiRetained)
  const [multiBody, multiFooter] = multiText.split('\n\n')
  expect(Buffer.byteLength(multiBody!, 'utf8')).toBeLessThanOrEqual(BASH_TAIL_MAX_BYTES)
  expect(multiBody).toMatch(/^L\d{2}-x{1000}/)
  expect(multiBody).toContain('L70-')
  expect(multiBody).toContain('\nExit code 0')
  expect(multiFooter).toMatch(/^\[Showing lines \d+-71 of 71 \(50 KiB limit\)\. Full result saved to .+?\.txt\. Use read with offset\/column or search with grep\.\]$/)
  expect(await readFile(archivePath(multiRetained), 'utf8')).toBe(multi)

  const giant = '😀'.repeat(1000) + 'a'.repeat(70_000) + 'TAIL-MARKER\nExit code 0'
  const giantRetained = await retention.retain(result(giant, 'bash'), 'session')
  const [giantBody, giantFooter] = textOf(giantRetained).split('\n\n')
  expect(Buffer.byteLength(giantBody!, 'utf8')).toBeLessThanOrEqual(BASH_TAIL_MAX_BYTES)
  expect(Buffer.byteLength(giantBody!, 'utf8')).toBeGreaterThan(BASH_TAIL_MAX_BYTES - 32)
  expect(giantBody).toContain('TAIL-MARKER\nExit code 0')
  expect(giantBody).not.toContain('😀')
  expect(giantFooter).toMatch(/^\[Showing last 50 KiB \(50 KiB limit\)\. Full result saved to .+?\.txt\. Use read with offset\/column or search with grep\.\]$/)
  expect(await readFile(archivePath(giantRetained), 'utf8')).toBe(giant)
})

it('streams bash tail previews from source files with exact or unknown line counts and handles save failures', async () => {
  const retention = new ToolResultRetention(root)
  const sourcePath = join(directory, 'bash-source.txt')
  const body = Array.from({ length: 70 }, (_, index) => `row-${index + 1}-${'汉'.repeat(350)}`).join('\n')
  const full = body + '\nExit code 0'
  await writeFile(sourcePath, full)
  const base = result('fallback', 'bash')
  base.content.push({ type: 'text', text: 'extra-status' })

  const withLines = await retention.retain(base, 'session', {
    path: sourcePath,
    size: Buffer.byteLength(full, 'utf8'),
    bodySize: Buffer.byteLength(body, 'utf8'),
    newlines: 70,
  })
  expect(textOf(withLines)).toContain('row-70-')
  expect(textOf(withLines)).toContain('Exit code 0\nextra-status')
  expect(textOf(withLines)).toMatch(/\[Showing lines \d+-72 of 72 \(50 KiB limit\)\. Full result saved to .+?\.txt\. Use read with offset\/column or search with grep\.\]/)
  expect(await readFile(archivePath(withLines), 'utf8')).toBe(full + '\nextra-status')

  const withoutLines = await retention.retain(result('fallback', 'bash'), 'session', {
    path: sourcePath,
    size: Buffer.byteLength(full, 'utf8'),
    bodySize: Buffer.byteLength(body, 'utf8'),
  })
  expect(textOf(withoutLines)).toMatch(/\[Showing last \d+ lines \(50 KiB limit\)\. Full result saved to .+?\.txt\. Use read with offset\/column or search with grep\.\]/)

  const blocked = join(directory, 'blocked-root')
  await writeFile(blocked, 'not a directory')
  const unsaved = await new ToolResultRetention(blocked).retain(result(full, 'bash'), 'session')
  expect(textOf(unsaved)).toMatch(/\[Showing lines \d+-71 of 71 \(50 KiB limit\)\. Full result was not saved\.\]/)
  expect(textOf(unsaved)).not.toContain(blocked)
})
