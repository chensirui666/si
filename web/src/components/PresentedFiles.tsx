import {
  ExternalLinkIcon, EyeIcon, FileBadgeIcon, FileCodeIcon, FileIcon, FileImageIcon, FileSpreadsheetIcon,
  FileTextIcon, FileTypeIcon, FolderOpenIcon, GlobeIcon, PresentationIcon,
} from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { PresentedFile } from '@agent-learning/server/protocol'
import { fileName, type OpenFile } from '../chat/deliverables'
import { Button } from './ui/button'
import './file-preview.css'

export function FileShortcut({ path, onOpenFile }: { path: string; onOpenFile: OpenFile }) {
  const { t } = useTranslation()
  const label = t('file.inspect', { name: fileName(path) })
  return <Button className="file-shortcut" type="button" variant="ghost" size="icon-xs" aria-label={label} title={label}
    onClick={event => onOpenFile({ path }, event.currentTarget)}><EyeIcon aria-hidden="true" /></Button>
}

function fileIcon(name: string) {
  if (/\.(md|markdown)$/i.test(name)) return FileTypeIcon
  if (/\.(png|jpe?g|gif|webp|avif|bmp|ico|tiff?|heic|heif|svg)$/i.test(name)) return FileImageIcon
  if (/\.pdf$/i.test(name)) return FileBadgeIcon
  if (/\.(xlsx?|ods|numbers|csv|tsv)$/i.test(name)) return FileSpreadsheetIcon
  if (/\.(pptx?|odp|key)$/i.test(name)) return PresentationIcon
  if (/\.(docx?|odt|pages|rtf|epub)$/i.test(name)) return FileTextIcon
  if (/\.html?$/i.test(name)) return GlobeIcon
  if (/\.(txt|log|json|ya?ml|toml|xml|tsx?|jsx?|[cm]js|css|py|sh|sql|rs|go|rb|java|cpp|c|h)$/i.test(name)) return FileCodeIcon
  return FileIcon
}

export type FileCardAction = (action: 'open' | 'reveal', path: string) => void

export function PresentedFiles({ files, onOpenFile, onFileAction }: {
  files: readonly PresentedFile[]; onOpenFile: OpenFile; onFileAction?: FileCardAction
}) {
  const { t } = useTranslation()
  if (!files.length) return null
  return <section className="presented-files" aria-label={t('file.deliverables')}>
    {files.map(file => {
      const name = fileName(file.path)
      const Icon = fileIcon(name)
      return <div className="presented-file" role="group" aria-label={name} key={file.path}>
        <Button className="presented-file-preview" type="button" variant="ghost" title={file.path}
          onClick={event => onOpenFile({ path: file.path }, event.currentTarget)}>
          <Icon className="size-[17px]" aria-hidden="true" />
          <span className="presented-file-copy"><strong>{name}</strong>
            {file.description && <span>{file.description}</span>}</span>
        </Button>
        {onFileAction && <div className="presented-file-actions">
          <Button type="button" variant="ghost" size="icon-xs" title={t('file.openDefault')} aria-label={t('file.openDefault')}
            onClick={() => onFileAction('open', file.path)}><ExternalLinkIcon aria-hidden="true" /></Button>
          <Button type="button" variant="ghost" size="icon-xs" title={t('file.reveal')} aria-label={t('file.reveal')}
            onClick={() => onFileAction('reveal', file.path)}><FolderOpenIcon aria-hidden="true" /></Button>
        </div>}
      </div>
    })}
  </section>
}
