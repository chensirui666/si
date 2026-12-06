import { FileTextIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'

import type { AttachmentDraft } from '../chat/attachment-drafts'
import { attachmentPath, type Attachment } from '../chat/client'
import { noticeSummary } from '../i18n/messages'
import { Button } from './ui/button'
import './message-attachments.css'

function PreviewLink({ url, name, image }: { url: string; name: string; image: boolean }) {
  return <a className={image ? 'attachment-preview' : 'attachment-file'} href={url} target="_blank" rel="noreferrer" title={name}>
    {image ? <img src={url} alt={name} /> : <><FileTextIcon aria-hidden="true" /><span>{name}</span></>}
  </a>
}

export function DraftAttachments({ items, remove, retry }: {
  items: readonly AttachmentDraft[]; remove: (id: string) => void; retry: (id: string) => void
}) {
  const { t } = useTranslation()
  if (!items.length) return null
  return <div className="attachment-list" role="group" aria-label={t('attachment.draft')}>
    {items.map(item => {
      const name = item.file.name
      const preview = { href: item.preview, target: '_blank', rel: 'noreferrer', 'aria-label': name }
      const icon = <span className="attachment-draft-icon">
        {item.image ? <img src={item.preview} alt={name} /> : <FileTextIcon aria-hidden="true" />}
      </span>
      const filename = <span className="attachment-draft-name" title={name}>{name}</span>
      const error = item.status === 'failed' ? item.error : undefined
      const diagnosis = error?.detail?.trim()
      const status = error?.status
      const canFixLocally = status === 507 || (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)
      const actionableReason = error?.key === 'request.unauthorized' || error?.key === 'request.forbidden'
        ? noticeSummary(t, error)
        : canFixLocally ? diagnosis : undefined
      const failed = actionableReason || t('attachment.uploadFailed')

      return <div className="draft-attachment" data-status={item.status} key={item.key}>
        {item.status === 'failed' ? <>
          <a {...preview} className="attachment-draft-icon-link">{icon}</a>
          <div role="alert" className="attachment-draft-copy">
            <Button className="attachment-retry" variant="ghost" type="button" aria-label={t('attachment.retry', { name })}
              aria-description={diagnosis || failed} title={diagnosis || undefined}
              onClick={() => retry(item.key)}>
              {filename}
              <span className="attachment-draft-meta"><span>{failed}</span>{' · '}
                <span className="attachment-retry-action">{t('common.retry')}</span>
              </span>
            </Button>
          </div>
        </> : <a {...preview} className="attachment-draft-preview">
          {icon}
          <span className="attachment-draft-copy">
            {filename}
            {item.status === 'uploading' && <span className="attachment-draft-meta" role="status">{t('attachment.uploading')}</span>}
          </span>
        </a>}
        <Button className="attachment-draft-remove" variant="ghost" size="icon-sm" type="button" aria-label={t('attachment.remove', { name })}
          onClick={() => remove(item.key)}><XIcon aria-hidden="true" /></Button>
      </div>
    })}
  </div>
}

export function SentAttachments({ attachments, previews }: { attachments: readonly Attachment[]; previews?: ReadonlyMap<string, string> }) {
  const { t } = useTranslation()
  if (!attachments.length) return null
  return <div className="attachment-list" role="group" aria-label={t('attachment.sent')}>
    {attachments.map(attachment => <PreviewLink key={attachment.id} url={previews?.get(attachment.id) ?? attachmentPath(attachment.id)}
      name={attachment.name} image={attachment.mediaType.startsWith('image/')} />)}
  </div>
}
