import { useState } from 'react'
import { ChevronRightIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { OpenFile } from '../chat/deliverables'
import { FileShortcut } from './PresentedFiles'
import type { ChangedFile } from '../chat/file-changes'
import { FileChangeIcon, FileChangePath, FileChangeStats, FileDiff } from './FileDiff'

function FileRow({ file, onOpenFile }: { file: ChangedFile; onOpenFile?: OpenFile }) {
  const [open, setOpen] = useState(false)
  const details = <details className="file-change-entry" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary aria-expanded={open}>
      <ChevronRightIcon className="file-change-chevron" aria-hidden="true" />
      <FileChangeIcon operation={file.changes[0]?.change.operation} />
      <FileChangePath path={file.displayPath} />
      {file.hasTotals && <FileChangeStats added={file.added} removed={file.removed} />}
    </summary>
    {open && <FileDiff embedded changes={file.changes.map(({ change }) => change)} />}
  </details>
  return onOpenFile ? <div className="file-shortcut-row">
    {details}<FileShortcut path={file.displayPath} onOpenFile={onOpenFile} />
  </div> : details
}

export function FileChangesSummary({ files, onOpenFile }: { files: ChangedFile[]; onOpenFile?: OpenFile }) {
  const { t } = useTranslation()
  const label = t(files.length === 1 ? 'fileChange.summaryOne' : 'fileChange.summary', { count: files.length })
  const totals = files.every(file => file.hasTotals) ? files.reduce(({ added, removed }, file) => ({
    added: added + file.added, removed: removed + file.removed,
  }), { added: 0, removed: 0 }) : undefined
  return <section className="file-changes-summary" aria-label={label}>
    <div className="file-changes-heading">
      <span>{label}</span>
      {totals && <FileChangeStats {...totals} />}
    </div>
    <div className="file-changes-list">
      {files.map(file => <FileRow key={file.key} file={file} onOpenFile={onOpenFile} />)}
    </div>
  </section>
}
