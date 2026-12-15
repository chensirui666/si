import { ExternalLinkIcon, FolderOpenIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PresentedFile } from '@agent-learning/server/protocol'
import { fileName, outsideWorkspace, type OpenFile } from '../chat/deliverables'
import { Button } from './ui/button'
import { FileTypeIcon, fileFormat } from './FileTypeIcon'
import './file-preview.css'

export type FileCardAction = (action: 'open' | 'reveal', path: string) => void

export function PresentedFiles({ files, workspace, onOpenFile, onFileAction }: {
  files: readonly PresentedFile[]; workspace?: string; onOpenFile: OpenFile; onFileAction?: FileCardAction
}) {
  const { t } = useTranslation()
  if (!files.length) return null
  return <section className="presented-files" aria-label={t('file.deliverables')}>
    {files.map(file => {
      const name = fileName(file.path)
      return <div className="presented-file" role="group" aria-label={name} key={file.path}>
        <Button className="presented-file-preview" type="button" variant="ghost" title={file.path}
          onClick={event => onOpenFile({ path: file.path }, event.currentTarget)}>
          <FileTypeIcon path={file.path} />
          <span className="presented-file-copy"><strong>{name}</strong>
            <span>{file.description?.trim() || fileFormat(file.path) || t('file.formatUnknown')}</span></span>
        </Button>
        {onFileAction && !outsideWorkspace(file.path, workspace) && <div className="presented-file-actions">
          <Button type="button" variant="ghost" size="icon-sm" title={t('file.openDefault')} aria-label={t('file.openDefault')}
            onClick={() => onFileAction('open', file.path)}><ExternalLinkIcon aria-hidden="true" /></Button>
          <Button type="button" variant="ghost" size="icon-sm" title={t('file.reveal')} aria-label={t('file.reveal')}
            onClick={() => onFileAction('reveal', file.path)}><FolderOpenIcon aria-hidden="true" /></Button>
        </div>}
      </div>
    })}
  </section>
}
