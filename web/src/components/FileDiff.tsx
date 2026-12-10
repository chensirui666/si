import { useEffect, useId, useMemo, useState, type CSSProperties } from 'react'
import { CheckIcon, CopyIcon, FilePenLineIcon, FilePlus2Icon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { NO_FINAL_NEWLINE, type FileChange } from '@agent-learning/server/protocol'
import { Button } from './ui/button'
import { useToast } from './ui/feedback'

const PREVIEW_ROWS = 16
const MAX_UNFOLDED_ROWS = 20
type Row = { kind: ' ' | '+' | '-' | 'note'; old?: number; next?: number; text: string }
  | { kind: 'omission'; count?: number }
  | { kind: 'section'; number: number; operation: FileChange['operation'] }

function diffRows(changes: readonly FileChange[]): Row[] {
  const rows: Row[] = []
  for (const [index, { hunks, operation }] of changes.entries()) {
    if (changes.length > 1) rows.push({ kind: 'section', number: index + 1, operation })
    let previousEnd: { old: number; next: number } | undefined
    for (const { oldStart, newStart, lines } of hunks ?? []) {
      if (previousEnd) {
        const oldGap = oldStart - previousEnd.old
        const newGap = newStart - previousEnd.next
        rows.push({ kind: 'omission', count: oldGap > 0 && oldGap === newGap ? oldGap : undefined })
      }
      let old = oldStart
      let next = newStart
      for (const line of lines) {
        if (line === NO_FINAL_NEWLINE) rows.push({ kind: 'note', text: '' })
        else {
          const kind = line[0] === '+' || line[0] === '-' ? line[0] : ' '
          rows.push({
            kind, old: kind === '+' ? undefined : old++, next: kind === '-' ? undefined : next++,
            text: line.slice(1).replace(/^\uFEFF/, '⟨BOM⟩').replace(/\r$/, '␍'),
          })
        }
      }
      previousEnd = { old, next }
    }
  }
  return rows
}

export function FileChangeStats({ added, removed }: { added: number; removed: number }) {
  if (!added && !removed) return null
  return <span className="file-change-stats">
    {added > 0 && <span data-kind="+">+{added}</span>}
    {added > 0 && removed > 0 && ' '}
    {removed > 0 && <span data-kind="-">-{removed}</span>}
  </span>
}

export function FileChangePath({ path }: { path: string }) {
  const separator = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return <span className="file-change-path" title={path} dir="ltr">
    <span className="file-change-name">{path.slice(separator + 1)}</span>
    {separator >= 0 && <span className="file-change-directory">{path.slice(0, Math.max(1, separator))}</span>}
  </span>
}

export function FileChangeIcon({ operation }: { operation?: FileChange['operation'] }) {
  const Icon = operation === 'create' || operation === 'overwrite' ? FilePlus2Icon : FilePenLineIcon
  return <Icon className="file-change-icon" aria-hidden="true" />
}

type FileDiffProps = { change: FileChange; embedded?: false } | { changes: readonly FileChange[]; embedded: true }

export function FileDiff(props: FileDiffProps) {
  const { t } = useTranslation()
  const toast = useToast()
  const scrollId = useId()
  const [expanded, setExpanded] = useState(false)
  const [copiedAt, setCopiedAt] = useState<number>()
  const copied = copiedAt !== undefined
  useEffect(() => {
    if (copiedAt === undefined) return
    const timer = window.setTimeout(() => setCopiedAt(undefined), 1500)
    return () => window.clearTimeout(timer)
  }, [copiedAt])

  const single = props.embedded ? undefined : props.change
  const group = props.embedded ? props.changes : undefined
  const changes = useMemo(() => group ?? (single ? [single] : []), [group, single])
  const rows = useMemo(() => diffRows(changes), [changes])
  const maxNumber = rows.reduce((max, row) => row.kind === 'omission' || row.kind === 'section'
    ? max : Math.max(max, row.old ?? 0, row.next ?? 0), 0)
  const lineStyle = { '--file-diff-number-width': `${String(maxNumber).length}ch` } as CSSProperties
  const long = rows.length > MAX_UNFOLDED_ROWS
  const folded = long && !expanded
  const visible = folded ? rows.slice(0, PREVIEW_ROWS) : rows
  const notices = changes.map(({ omittedReason, truncated, added, removed, operation }) =>
    omittedReason === 'budget' ? t('fileChange.budget')
      : omittedReason === 'non-text' ? t('fileChange.nonText')
        : truncated ? t('fileChange.truncated')
          : added === 0 && removed === 0 ? t(operation === 'create' ? 'fileChange.emptyCreated' : 'fileChange.unchanged') : undefined)
  const copyLabel = t(copied ? 'fileChange.copied' : 'fileChange.copy')
  const CopyStateIcon = copied ? CheckIcon : CopyIcon

  async function copy() {
    const text = changes.map(({ hunks }, index) => {
      const linesToCopy = (hunks ?? []).flatMap(({ oldStart, newStart, lines }) => {
        const oldCount = lines.filter(line => line[0] === '-' || line[0] === ' ').length
        const newCount = lines.filter(line => line[0] === '+' || line[0] === ' ').length
        return [`@@ -${oldCount ? oldStart : oldStart - 1},${oldCount} +${newCount ? newStart : newStart - 1},${newCount} @@`, ...lines]
      })
      if (notices[index]) linesToCopy.push(`[${notices[index]}]`)
      return linesToCopy.join('\n')
    }).join('\n\n')
    try {
      await navigator.clipboard.writeText(text)
      setCopiedAt(Date.now())
    } catch {
      setCopiedAt(undefined)
      toast(t('markdown.copyContentFailed'), { tone: 'error' })
    }
  }

  return <div className={props.embedded ? 'file-diff file-diff-embedded' : 'file-diff'}>
    <div className="file-diff-header">
      {single && <>
        <FileChangeIcon operation={single.operation} />
        <FileChangePath path={single.displayPath} />
        {single.operation === 'create' && <span className="file-diff-created">{t('fileChange.created')}</span>}
      </>}
      <Button type="button" variant="ghost" size="icon-xs" className="file-diff-copy" aria-label={copyLabel} title={copyLabel} onClick={() => { void copy() }}>
        <CopyStateIcon aria-hidden="true" />
      </Button>
      <span role="status" className="sr-only">{copied ? t('fileChange.copied') : ''}</span>
    </div>
    {visible.length > 0 && <div className="file-diff-body" data-folded={folded}>
      <div className="file-diff-scroll" id={scrollId} role="region" aria-label={t('fileChange.diff')} tabIndex={0}>
        <div className="file-diff-lines" style={lineStyle}>
          {visible.map((row, index) => {
            if (row.kind === 'omission') return <div className="file-diff-omission" key={index}>
              {row.count === undefined ? t('fileChange.omitted')
                : t(row.count === 1 ? 'fileChange.omittedOne' : 'fileChange.omittedLines', { count: row.count })}
            </div>
            if (row.kind === 'section') return <div className="file-diff-section-title" key={index}>
              <FileChangeIcon operation={row.operation} />
              {t('fileChange.sectionTitle', { number: row.number, action: t(row.operation === 'edit' ? 'tool.edit' : 'tool.write') })}
            </div>
            const { kind, old, next, text } = row
            return <div className="file-diff-row" key={index} data-kind={kind}>
              <span>{old}</span><span>{next}</span><span>{kind === '+' || kind === '-' ? kind : ''}</span>
              <code>{kind === 'note' ? t('fileChange.noFinalNewline') : text}</code>
            </div>
          })}
        </div>
      </div>
    </div>}
    {(long || notices.some(Boolean)) && <div className="file-diff-footer">
      {[...new Set(notices)].map(notice => notice && <span key={notice}>{notice}</span>)}
      {long && <Button type="button" variant="ghost" size="xs" className="file-diff-toggle" aria-expanded={expanded}
        aria-controls={scrollId} onClick={() => setExpanded(!expanded)}>
        {expanded ? t('fileChange.collapse') : t('fileChange.expand', { count: rows.length - PREVIEW_ROWS })}
      </Button>}
    </div>}
  </div>
}
