import type { TFunction } from 'i18next'
import { createElement, Fragment, type ReactNode } from 'react'
import type { Definition, FootnoteDefinition, Nodes, Table } from 'mdast'
import type { MarkdownFiles } from '../../chat/deliverables'
import { CodeBlock } from './CodeBlock'
import { MarkdownTable } from './MarkdownTable'
import { Button } from '../ui/button'

export type RenderContext = {
  definitions: Map<string, Definition>; footnotes: Map<string, FootnoteDefinition>;
  prefix: string; t: TFunction; source: string; sourceOffset: number; inTable?: boolean; inLink?: boolean; files?: MarkdownFiles; filesReady: boolean
}
export function createContext(nodes: readonly Nodes[], prefix: string, t: TFunction, source: string, files?: MarkdownFiles, filesReady = true): RenderContext {
  const context: RenderContext = { definitions: new Map(), footnotes: new Map(), prefix, t, source, sourceOffset: 0, files, filesReady }
  const visit = (node: Nodes) => {
    if (node.type === 'definition') context.definitions.set(node.identifier.toLowerCase(), node)
    else if (node.type === 'footnoteDefinition') context.footnotes.set(node.identifier.toLowerCase(), node)
    if ('children' in node) node.children.forEach(visit)
  }
  nodes.forEach(visit)
  return context
}

function closedFence(node: Extract<Nodes, { type: 'code' }>, context: RenderContext) {
  const position = node.position
  if (position?.start.offset === undefined || position.end.offset === undefined) return false
  const block = context.source.slice(position.start.offset + context.sourceOffset, position.end.offset + context.sourceOffset)
  const fence = /^(`{3,}|~{3,})/.exec(block)?.[1]
  const closing = /(?:\r|\n) {0,3}(`+|~+)[ \t]*$/.exec(block)?.[1]
  return !!fence && !!closing?.startsWith(fence)
}

function safeUrl(url: string, image = false): string | undefined {
  try {
    const parsed = new URL(url, 'https://markdown.invalid')
    return (['https:', 'http:'].includes(parsed.protocol) || (!image && parsed.protocol === 'mailto:')) ? url : undefined
  } catch { return undefined }
}

export function renderNode(node: Nodes, key: string | number, context: RenderContext): ReactNode {
  if (node.type === 'table') return renderTable(node, key, context)
  const childContext = node.type === 'link' || node.type === 'linkReference' ? { ...context, inLink: true } : context
  const children = 'children' in node ? node.children.map((child, index) => renderNode(child, index, childContext)) : null
  switch (node.type) {
    case 'text': return node.value
    case 'paragraph': return <p key={key}>{children}</p>
    case 'heading': return createElement(`h${node.depth}`, { key }, children)
    case 'strong': return <strong key={key}>{children}</strong>
    case 'emphasis': return <em key={key}>{children}</em>
    case 'delete': return <del key={key}>{children}</del>
    case 'inlineCode': {
      const code = <code key={key}>{context.inTable
        ? node.value.split(/(?<=[/\\-])/).map((part, index) => <Fragment key={index}>{index > 0 && <wbr />}{part}</Fragment>)
        : node.value}</code>
      const files = context.files
      const path = context.filesReady && !context.inLink ? files?.match?.(node.value) : undefined
      return path && files ? <Button key={key} type="button" size="xs" variant="ghost" className="file-code-link" title={path}
        onClick={event => files.open({ path }, event.currentTarget)}>{code}</Button> : code
    }
    case 'code': return <CodeBlock key={key} code={node.value} language={node.lang} stable={context.filesReady || closedFence(node, context)} />
    case 'blockquote': return <blockquote key={key}>{children}</blockquote>
    case 'break': return <br key={key} />
    case 'thematicBreak': return <hr key={key} />
    case 'list': return node.ordered ? <ol key={key} start={node.start ?? undefined}>{children}</ol> : <ul key={key}>{children}</ul>
    case 'listItem': return <li key={key}>{node.checked !== null && node.checked !== undefined && <input type="checkbox" checked={node.checked} disabled aria-label={context.t(node.checked ? 'markdown.checked' : 'markdown.unchecked')} />}{children}</li>
    case 'link': {
      const files = context.files
      const target = files?.link(node.url)
      if (target && files) return context.filesReady
        ? <a key={key} className="file-markdown-link" href={files.url(target.path)} title={node.title ?? target.path} onClick={event => {
          event.preventDefault()
          files.open(target, event.currentTarget)
        }}>{children}</a>
        : <span key={key}>{children}</span>
      const href = safeUrl(node.url)
      return href ? <a key={key} href={href} title={node.title ?? undefined} target="_blank" rel="noopener noreferrer">{children}</a> : <span key={key}>{children}</span>
    }
    case 'image': {
      const target = context.files?.link(node.url)
      const src = target ? context.filesReady && context.files?.url(target.path, true) : safeUrl(node.url, true)
      return src ? <img key={key} src={src} alt={node.alt ?? ''} title={node.title ?? undefined} loading="lazy" referrerPolicy="no-referrer" /> : <span key={key}>{node.alt}</span>
    }
    case 'linkReference': {
      const target = context.definitions.get(node.identifier.toLowerCase())
      return target ? renderNode({ type: 'link', url: target.url, title: target.title, children: node.children }, key, context) : <span key={key}>{children}</span>
    }
    case 'imageReference': {
      const target = context.definitions.get(node.identifier.toLowerCase())
      return target ? renderNode({ type: 'image', url: target.url, title: target.title, alt: node.alt }, key, context) : <span key={key}>{node.alt}</span>
    }
    case 'footnoteReference': return <sup key={key}><a href={`#${context.prefix}-${encodeURIComponent(node.identifier)}`} aria-label={context.t('markdown.footnote', { label: node.label ?? node.identifier })}>{node.label ?? node.identifier}</a></sup>
    case 'html': case 'definition': case 'footnoteDefinition': return null
    default: return children
  }
}

function renderTable(node: Table, key: string | number, context: RenderContext) {
  const [heading, ...body] = node.children
  const columns = heading.children.length
  const cellContext = { ...context, inTable: true }
  const renderRow = (row: Table['children'][number], index: number, Cell: 'th' | 'td') =>
    <tr key={index}>{Array.from({ length: columns }, (_, column) => {
      const align = node.align?.[column] ?? undefined
      return <Cell key={column} scope={Cell === 'th' ? 'col' : undefined} data-align={align} style={{ textAlign: align }}>
        {row.children[column]?.children.map((child, i) => renderNode(child, i, cellContext))}
      </Cell>
    })}</tr>
  const start = node.position?.start.offset
  const end = node.position?.end.offset
  const markdown = start === undefined || end === undefined ? '' : context.source
    .slice(context.sourceOffset + start, context.sourceOffset + end)
    .replace(/(\r?\n|\r)(?:[ \t]*>[ \t]?)+/g, '$1')
  return <MarkdownTable key={key} markdown={markdown}>
    <thead>{renderRow(heading, 0, 'th')}</thead>
    <tbody>{body.map((row, index) => renderRow(row, index, 'td'))}</tbody>
  </MarkdownTable>
}

export function renderFootnotes(context: RenderContext): ReactNode {
  if (!context.footnotes.size) return null
  return <section className="markdown-footnotes" aria-label={context.t('markdown.footnotes')} key="footnotes"><ol>{[...context.footnotes].map(([id, node]) => <li id={`${context.prefix}-${encodeURIComponent(id)}`} key={id}>{node.children.map((child, index) => renderNode(child, index, context))}</li>)}</ol></section>
}
