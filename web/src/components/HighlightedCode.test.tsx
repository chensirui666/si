import { act, render, waitFor } from '@testing-library/react'
import { expect, it } from 'vitest'
import { canHighlight, codeLanguage, fileLanguage } from './code-language'
import { highlight } from './highlight'
import { HighlightedCode } from './HighlightedCode'
import { MarkdownText } from './markdown/MarkdownText'

it('loads dedicated grammars concurrently and preserves source including blank lines', async () => {
  for (const [extension, language, source] of [
    ['TS', 'typescript', 'const a = 42'], ['tsx', 'tsx', 'const a = <A />'], ['jsx', 'jsx', '<div>ok</div>'],
    ['md', 'markdown', '# Heading'], ['mdx', 'mdx', '# Hello <Test />'], ['html', 'html', '<main>ok</main>'],
    ['svg', 'xml', '<svg width="12"/>'], ['csv', 'csv', 'a,b'], ['tsv', 'tsv', 'a\tb'],
    ['py', 'python', 'def test():'], ['yml', 'yaml', 'key: true'], ['sh', 'shellscript', 'echo "$HOME"'],
    ['js', 'javascript', 'const a = 42'], ['rs', 'rust', 'let a = 42;'], ['go', 'go', 'var a = 42'],
  ]) {
    expect(fileLanguage('src/file.' + extension)).toBe(language)
    const text = source + '\n\n' + source
    const pair = await Promise.all([highlight(text, language), highlight(text, language)])
    for (const lines of pair) {
      expect(lines, language).toHaveLength(3)
      expect(lines?.[0]?.some(token => token.color?.startsWith('var(--shiki-')), language).toBe(true)
      expect(lines?.map(line => line.map(token => token.content).join('')).join('\n')).toBe(text)
    }
  }
  expect(codeLanguage('constructor')).toBeUndefined()
  expect(fileLanguage('test.unknown')).toBeUndefined()
  expect(await highlight('text', 'unknown')).toBeUndefined()
})

it('falls back to plain text above the character, byte and line limits', () => {
  expect(canHighlight('x'.repeat(1000))).toBe(true)
  expect(canHighlight('x'.repeat(1001))).toBe(false)
  expect(canHighlight('x\n'.repeat(4999) + 'x')).toBe(true)
  expect(canHighlight('x\n'.repeat(5000) + 'x')).toBe(false)
  const text = ('文'.repeat(700) + '\n').repeat(100)
  expect(canHighlight(text)).toBe(false)
  const { container } = render(<HighlightedCode text={text} start={1} end={3} language="typescript" />)
  expect(container.querySelector('code')?.textContent).toBe(text)
  expect(container.querySelector('mark')).toBeTruthy()
  expect(container.querySelector('span')).toBeNull()
})

it('defers token replacement until a live selection leaves the source', async () => {
  const text = 'const answer = 42'
  const view = render(<HighlightedCode text={text} language="typescript" />)
  const code = view.container.querySelector('code')!
  const selection = window.getSelection()!
  selection.selectAllChildren(code)
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 35)) })
  expect(code.querySelector('span')).toBeNull()
  expect(selection.toString()).toBe(text)
  act(() => { selection.removeAllRanges(); document.dispatchEvent(new Event('selectionchange')) })
  await waitFor(() => expect(code.querySelectorAll('span').length).toBeGreaterThan(1))
  expect(code.textContent).toBe(text)
})

it('only highlights stable or complete chat fences', async () => {
  const start = '```ts\nconst answer = 42'
  const view = render(<MarkdownText streaming text={start} />)
  expect(view.container.querySelector('code span')).toBeNull()
  view.rerender(<MarkdownText streaming text={start + '\n```'} />)
  await waitFor(() => expect(view.container.querySelector('code span')).toBeTruthy())
  view.rerender(<MarkdownText streaming text={start + '\n```\n\na\n\nb'} />)
  await waitFor(() => expect(view.container.querySelector('code span')).toBeTruthy())
  view.rerender(<MarkdownText text={start + '\n```'} />)
  await waitFor(() => expect(view.container.querySelector('code span')).toBeTruthy())
})
