import { useMemo, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { NO_FINAL_NEWLINE, type FileChange } from '@agent-learning/server/protocol'
import { Button } from './ui/button'
import { useToast } from './ui/feedback'

const PREVIEW_ROWS = 24
type Row = { kind: string; old?: number; next?: number; text: string }

function diffRows(hunks: NonNullable<FileChange['hunks']>): Row[] {
  const rows: Row[] = []
  for (const { oldStart, newStart, lines } of hunks) {
    if (rows.length) rows.push({ kind: 'gap', text: '⋯' })
    let old = oldStart
    let next = newStart
    for (const line of lines) {
      const kind = line[0]
      if (line === NO_FINAL_NEWLINE) rows.push({ kind: 'note', text: '' })
      else rows.push({
        kind, old: kind === '+' ? undefined : old++, next: kind === '-' ? undefined : next++,
        text: line.slice(1).replace(/^\uFEFF/, '⟨BOM⟩').replace(/\r$/, '␍'),
      })
    }
  }
  return rows
}

export function FileChangeStats({ added, removed }: { added: number; removed: number }) {
  return <span className="file-change-stats"><span>+{added}</span>{' '}<span>-{removed}</span></span>
}

export function FileDiff({ change }: { change: FileChange }) {
  const { t } = useTranslation()
  const toast = useToast()
  const [expanded, setExpanded] = useState(false)
  const [copied, setCopied] = useState(false)
  const { hunks, truncated, added, removed, operation, displayPath, omittedReason } = change
  const rows = useMemo(() => hunks ? diffRows(hunks) : [], [hunks])
  const long = rows.length > PREVIEW_ROWS
  const visible = !long || expanded ? rows : rows.slice(0, PREVIEW_ROWS)
  const notice = omittedReason === 'budget' ? t('fileChange.budget')
    : omittedReason === 'non-text' ? t('fileChange.nonText')
      : truncated ? t('fileChange.truncated')
        : added === 0 && removed === 0 ? t(operation === 'create' ? 'fileChange.emptyCreated' : 'fileChange.unchanged') : undefined

  async function copy() {
    const text = (hunks ?? []).flatMap(({ oldStart, newStart, lines }) => {
      const oldCount = lines.filter(line => line[0] === '-' || line[0] === ' ').length
      const newCount = lines.filter(line => line[0] === '+' || line[0] === ' ').length
      return [`@@ -${oldCount ? oldStart : oldStart - 1},${oldCount} +${newCount ? newStart : newStart - 1},${newCount} @@`, ...lines]
    })
    if (notice) text.push(`[${notice}]`)
    try {
      await navigator.clipboard.writeText(text.join('\n'))
      setCopied(true)
    } catch {
      setCopied(false)
      toast(t('markdown.copyContentFailed'), { tone: 'error' })
    }
  }

  return <div className="file-diff">
    <div className="file-diff-header">
      <span title={displayPath}>{displayPath}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => { void copy() }}>
        {t(copied ? 'markdown.copied' : 'markdown.copy')}
      </Button>
    </div>
    {visible.length > 0 && <div className="file-diff-scroll" role="region" aria-label={t('fileChange.diff')} tabIndex={0}>
      <div className="file-diff-lines">
        {visible.map(({ kind, old, next, text }, index) => <div className="file-diff-row" key={index} data-kind={kind}>
          <span>{old}</span><span>{next}</span><span>{kind === '+' || kind === '-' ? kind : ''}</span>
          <code>{kind === 'note' ? t('fileChange.noFinalNewline') : text}</code>
        </div>)}
      </div>
    </div>}
    {(long || notice) && <div className="file-diff-footer">
      {notice && <span>{notice}</span>}
      {long && <Button type="button" variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        {t(expanded ? 'fileChange.collapse' : 'fileChange.expand')}
      </Button>}
    </div>}
  </div>
}
