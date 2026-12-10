import { useState } from 'react'
import { ChevronRightIcon, FilePenLineIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ChangedFile } from '../chat/file-changes'
import { FileChangeStats, FileDiff } from './FileDiff'

function FileRow({ file }: { file: ChangedFile }) {
  const [open, setOpen] = useState(false)
  return <details className="file-change-entry" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>
      <ChevronRightIcon aria-hidden="true" />
      <span className="file-change-path" title={file.displayPath}>{file.displayPath}</span>
      {file.hasTotals && <FileChangeStats added={file.added} removed={file.removed} />}
    </summary>
    {open && file.changes.map(({ id, change }) => <FileDiff key={id} change={change} />)}
  </details>
}

export function FileChangesSummary({ files }: { files: ChangedFile[] }) {
  const { t } = useTranslation()
  const label = t(files.length === 1 ? 'fileChange.summaryOne' : 'fileChange.summary', { count: files.length })
  return <section className="file-changes-summary" aria-label={label}>
    <div className="file-changes-heading"><FilePenLineIcon aria-hidden="true" />{label}</div>
    <div className="file-changes-list">
      {files.map(file => <FileRow key={file.key} file={file} />)}
    </div>
  </section>
}
