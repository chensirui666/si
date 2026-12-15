import { FileIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { Notice } from '../i18n/messages'
import type { CopyKey } from '../i18n/en'

const descriptions: Partial<Record<CopyKey, CopyKey>> = {
  'file.error.unsupported_content': 'file.otherApp',
  'file.error.too_large': 'file.largeHint',
  'file.error.outside_workspace': 'file.workspaceHint',
  'file.error.not_found': 'file.checkPath',
  'file.error.unreadable': 'file.checkAccess',
  'file.error.symlink': 'file.chooseRegular',
  'file.error.not_file': 'file.chooseRegular',
  'file.error.protected_path': 'file.chooseRegular',
  'file.error.invalid_path': 'file.checkPath',
}

export function FilePreviewEmptyState({ error }: { error?: Notice }) {
  const { t } = useTranslation()
  const description = error ? descriptions[error.key] : 'file.choose'
  return <div className="file-preview-empty" role="status">
    <FileIcon aria-hidden="true" />
    <strong>{t(error?.key ?? 'file.select')}</strong>
    {description && <span>{t(description)}</span>}
  </div>
}
