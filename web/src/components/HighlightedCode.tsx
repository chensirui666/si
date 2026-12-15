import { Fragment, memo, useEffect, useRef, useState } from 'react'
import type { ThemedToken } from 'shiki/core'
import { canHighlight } from './code-language'

export const HighlightedCode = memo(function HighlightedCode({ text, language, start = -1, end = -1 }: {
  text: string; language?: string; start?: number; end?: number
}) {
  const code = useRef<HTMLElement>(null)
  const anchor = useRef<HTMLElement>(null)
  const [result, setResult] = useState<{ text: string; language: string; lines: ThemedToken[][] }>()
  useEffect(() => {
    if (!language || !canHighlight(text)) return
    let active = true
    function apply(lines: ThemedToken[][]) {
      if (!active || !language || !code.current) return
      const selection = window.getSelection()
      if (selection && !selection.isCollapsed && selection.rangeCount && selection.getRangeAt(0).intersectsNode(code.current)) {
        cleanup = () => document.removeEventListener('selectionchange', retry)
        document.addEventListener('selectionchange', retry, { once: true })
        return
      }
      setResult({ text, language, lines })
      function retry() { apply(lines) }
    }
    let cleanup: (() => void) | undefined
    void import('./highlight').then(async module => {
      if (!active) return
      const lines = await module.highlight(text, language)
      if (lines) apply(lines)
    }).catch(() => { /* The original text remains readable offline. */ })
    return () => { active = false; cleanup?.() }
  }, [text, language])
  useEffect(() => { anchor.current?.scrollIntoView({ block: 'center', inline: 'nearest' }) }, [start, end, text])
  const tokens = result && result.text === text && result.language === language ? result.lines : undefined
  const plain = !tokens && start >= 0 ? text.split('\n') : undefined
  function range(from: number, to?: number) {
    if (!tokens) return plain ? plain.slice(from, to).join('\n') : text
    return tokens.slice(from, to).map((line, index) => <Fragment key={index}>
      {index > 0 && '\n'}{line.map((token, i) => <span key={i} style={{ color: token.color }}>{token.content}</span>)}
    </Fragment>)
  }
  return <code ref={code}>{start < 0 ? range(0) : <>
    {range(0, start)}{start > 0 && '\n'}
    <mark ref={anchor} className="file-preview-highlight">{range(start, end)}</mark>
    {end < (tokens ?? plain)!.length && '\n'}{range(end)}
  </>}</code>
})
