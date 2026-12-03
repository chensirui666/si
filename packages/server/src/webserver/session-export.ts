import type { SessionTranscript } from '@agent-learning/coding-agent'
import { parse, postprocess, preprocess } from 'micromark'

const formats = {
  markdown: { extension: 'md', contentType: 'text/markdown' },
  html: { extension: 'html', contentType: 'text/html' },
  json: { extension: 'json', contentType: 'application/json' },
}
type ExportFormat = keyof typeof formats
const roles = { user: 'User', assistant: 'Assistant' }

export function isSessionExportFormat(value: string | undefined): value is ExportFormat {
  return value !== undefined && Object.hasOwn(formats, value)
}

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function renderHtml(title: string, messages: SessionTranscript['messages']): string {
  const name = escapeHtml(title)
  const sections = messages.map(({ role, text }) =>
    `<section><h2>${roles[role]}</h2><div class="message" dir="auto">${escapeHtml(text)}</div></section>`)
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${name}</title>
<style>
  body { font: 1rem/1.6 system-ui, sans-serif; max-width: 48rem; padding: 1.5rem; margin: auto; overflow-wrap: anywhere; }
  h1 { line-height: 1.2; }
  section { margin-top: 1.5rem; }
  h2 { font-size: 1rem; margin: 0 0 .4rem; }
  .message { white-space: pre-wrap; }
</style>
</head>
<body><main>
<h1 dir="auto">${name}</h1>
${sections.join('\n')}
</main></body>
</html>
`
}

function closeUnfinishedFence(text: string): string {
  if (!text.includes('```') && !text.includes('~~~')) return text
  // The message follows a role heading, so a leading BOM belongs to its body.
  const source = '\n' + text
  const events = postprocess(parse().document().write(preprocess()(source, undefined, true)))
  const lastBlock = events.findIndex(([phase, token]) =>
    phase === 'enter' && token.type === 'codeFenced' && token.end.offset === source.length)
  if (lastBlock < 0) return text
  const [opening, closing] = events.slice(lastBlock + 1).filter(([phase, token]) =>
    phase === 'enter' && token.type === 'codeFencedFenceSequence')
  if (!opening || closing) return text

  const { start, end } = opening[1]
  const marker = source.slice(start.offset, end.offset)
  // A list marker on the opening line becomes indentation on its continuation line.
  const prefix = source.slice(start.offset - start.column + 1, start.offset).replace(/[^>\t ]/gu, ' ')
  return text + (/[\r\n]$/u.test(text) ? '' : '\n') + prefix + marker
}

function renderMarkdown(title: string, messages: SessionTranscript['messages']): string {
  const heading = title.replace(/\s+/gu, ' ').trim().replace(/[\\`*_~[\]<>#&]/g, '\\$&')
  return [`# ${heading}`, ...messages.map(({ role, text }) => `## ${roles[role]}\n\n${closeUnfinishedFence(text)}`)].join('\n\n') + '\n'
}

function attachmentFilename(title: string, extension: string): string {
  const cleaned = title.replace(/[<>:"/\\|?*\p{Cc}\p{Cs}]+/gu, '-').replace(/^[.\s-]+|[.\s-]+$/g, '')
  const shortened = Array.from(cleaned).slice(0, 60).join('').replace(/[.\s]+$/g, '')
  const stem = /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(shortened) ? `_${shortened}` : shortened
  const filename = encodeURIComponent(`${stem || 'session'}.${extension}`)
    .replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="session.${extension}"; filename*=UTF-8''${filename}`
}

export function formatSessionExport({ summary, messages }: SessionTranscript, format: ExportFormat) {
  const { id: sessionId, name: title } = summary
  const { contentType, extension } = formats[format]
  const content = format === 'markdown' ? renderMarkdown(title, messages)
    : format === 'html' ? renderHtml(title, messages)
      : JSON.stringify({ sessionId, title, messages }, null, 2) + '\n'
  return { content, headers: {
    'content-type': `${contentType}; charset=utf-8`,
    'content-disposition': attachmentFilename(title, extension),
  } }
}
