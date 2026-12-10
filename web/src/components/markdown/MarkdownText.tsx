import { useTranslation } from 'react-i18next'
import { memo, useId, useMemo, useRef, type ReactNode } from 'react'
import { IncrementalMarkdownParser, parseMarkdown, type MarkdownBlock } from './incremental'
import type { MarkdownFiles } from '../../chat/deliverables'
import { createContext, renderFootnotes, renderNode } from './render'

export const MarkdownText = memo(function MarkdownText({ text, streaming = false, response = false, files }: {
  text: string; streaming?: boolean; response?: boolean; files?: MarkdownFiles
}) {
  const { t } = useTranslation()
  const prefix = useId()
  const parser = useRef(new IncrementalMarkdownParser())
  const cache = useRef(new Map<MarkdownBlock, ReactNode>())
  const previousContext = useRef({ t, files })
  const children = useMemo(() => {
    if (previousContext.current.t !== t || previousContext.current.files !== files) {
      cache.current.clear()
      previousContext.current = { t, files }
    }
    const blocks = streaming ? parser.current.update(text) : parseMarkdown(text).children.map((node, index) => ({ node, key: node.position?.start.offset ?? index }))
    const context = createContext(blocks.map(block => block.node), prefix, t, text, files, !streaming)
    const nextCache = new Map<MarkdownBlock, ReactNode>()
    const result = blocks.map((block, index) => {
      const sourceOffset = block.key - (block.node.position?.start.offset ?? block.key)
      const filesReady = !streaming || index < parser.current.stableCount
      const rendered = streaming && cache.current.has(block) ? cache.current.get(block) : renderNode(block.node, block.key, { ...context, sourceOffset, filesReady })
      if (!files || filesReady) nextCache.set(block, rendered)
      return rendered
    })
    cache.current = streaming ? nextCache : new Map()
    return [...result, renderFootnotes(context)]
  }, [text, streaming, prefix, t, files])
  return <div className="markdown-text" data-response-text={response || undefined}>{children}</div>
})
