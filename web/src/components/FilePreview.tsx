import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DownloadIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { sessionFileUrl } from '../chat/client'
import { fileName, parseFileLink, resolveFileLink, type FileTarget, type OpenFile } from '../chat/deliverables'
import type { FilePreviewController, FilePreviewState } from '../chat/file-preview'
import { NoticeText } from '../i18n/messages'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { InlineFeedback } from './ui/feedback'
import { CopyMarkdownButton } from './markdown/CopyMarkdownButton'
import { MarkdownText } from './markdown/MarkdownText'
import { FilePreviewPanel } from './FilePreviewPanel'
import { FileTypeIcon } from './FileTypeIcon'
import { QuoteSelection } from './QuoteSelection'
import { previewDirectories } from './file-preview-layout'

const narrowQuery = '(max-width: 1023px)'
const narrowViewport = () => window.matchMedia?.(narrowQuery).matches ?? false
function watchViewport(notify: () => void) {
  const query = window.matchMedia?.(narrowQuery)
  query?.addEventListener('change', notify)
  return () => query?.removeEventListener('change', notify)
}

function Source({ text, target }: { text: string; target: FileTarget }) {
  const highlighted = useRef<HTMLElement>(null)
  const lines = useMemo(() => {
    const split = text.split(/\r\n|\n|\r/)
    if (split.at(-1) === '') split.pop()
    return split
  }, [text])
  const start = target.line === undefined ? -1 : Math.min(target.line, lines.length) - 1
  const end = start < 0 ? -1 : Math.min(target.endLine ?? target.line ?? 0, lines.length)
  useEffect(() => { highlighted.current?.scrollIntoView({ block: 'center', inline: 'nearest' }) }, [start, end, text])
  function renderLines(values: string[], anchor = false) {
    if (start < 0) return values.join('\n')
    return <>
      {values.slice(0, start).join('\n')}{start > 0 && '\n'}
      <mark className="file-preview-highlight" ref={anchor ? highlighted : undefined}>{values.slice(start, end).join('\n') || '\u00a0'}</mark>
      {end < values.length && '\n'}{values.slice(end).join('\n')}
    </>
  }
  return <div className="file-preview-source" tabIndex={0}>
    <pre aria-hidden="true" className="file-preview-numbers">{renderLines(lines.map((_, index) => String(index + 1)))}</pre>
    <pre className="file-preview-code" data-response-text><code>{renderLines(lines, true)}</code></pre>
  </div>
}

function PreviewImage({ name, content }: { name: string; content: Blob }) {
  const { t } = useTranslation()
  const [image, setImage] = useState<{ content: Blob; url: string }>()
  const [failedImage, failImage] = useState<Blob>()
  useEffect(() => {
    const url = URL.createObjectURL(content)
    setImage({ content, url })
    return () => URL.revokeObjectURL(url)
  }, [content])
  if (failedImage === content) return <InlineFeedback role="alert" tone="error">{t('file.error.unsupported_content')}</InlineFeedback>
  return image?.content === content && <div className="file-preview-picture">
    <img className="file-preview-image" src={image.url} alt={name} onError={() => failImage(content)} />
  </div>
}

type PreviewContext = { workspace?: string; onQuote?: (text: string) => void }

function PreviewBody({ file, imageRevision, open, refresh, close, runAction, dialog, workspace, onQuote }: Omit<FilePreviewController, 'file'> & PreviewContext & {
  file: FilePreviewState; dialog: boolean
}) {
  const { t } = useTranslation()
  const [sourceFor, setSourceFor] = useState<{ target: FileTarget; source: boolean }>()
  const heading = useRef<HTMLHeadingElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const reading = useRef<HTMLDivElement>(null)
  const { sessionId, metadata, target, content, loading, error, actionError } = file
  const path = metadata?.path ?? target.path
  const name = metadata?.name ?? fileName(path)
  const directories = previewDirectories(path, workspace)
  const source = sourceFor?.target === target ? sourceFor.source : target.line !== undefined
  const markdown = metadata?.kind === 'markdown'
  const text = typeof content === 'string' ? content : undefined
  const image = content instanceof Blob ? content : undefined
  const directory = metadata?.path.slice(0, metadata.path.lastIndexOf('/'))
  const files = useMemo(() => ({
    link: (destination: string) => {
      const link = parseFileLink(destination)
      return link && { ...link, path: resolveFileLink(link.path, directory) }
    },
    open,
    url: (path: string, image?: boolean) => sessionFileUrl(sessionId, image ? 'content' : 'download', path, {
      image, imageRevision: image ? imageRevision : undefined,
    }),
  }), [directory, imageRevision, open, sessionId])

  useEffect(() => { if (!dialog) heading.current?.focus({ preventScroll: true }) }, [dialog, target])
  const title = <>
    {directories.length > 0 && <span className="file-preview-directory" aria-hidden="true" dir="rtl">
      <bdi dir="ltr">{directories.join(' › ')} ›</bdi>
    </span>}
    <span className="file-preview-filename"><FileTypeIcon path={path} small /><span>{name}</span></span>
  </>
  return <div className="file-preview-surface" ref={surface}>
    <header className="file-preview-header">
      {dialog ? <DialogTitle className="file-preview-heading" title={path}>{title}</DialogTitle> :
        <h2 ref={heading} className="file-preview-heading" tabIndex={-1} title={path}>{title}</h2>}
      {markdown && <div className="file-preview-modes">
        <Button type="button" size="xs" variant="ghost" aria-pressed={!source}
          onClick={() => setSourceFor({ target, source: false })}>{t('file.rendered')}</Button>
        <Button type="button" size="xs" variant="ghost" aria-pressed={source}
          onClick={() => setSourceFor({ target, source: true })}>{t('file.source')}</Button>
      </div>}
      <div className="file-preview-actions">
        {text !== undefined && <CopyMarkdownButton size="icon-xs" label={t('file.copy')} markdown={text} getElements={() => []} />}
        {metadata?.desktopAvailable &&
          <Button type="button" size="icon-xs" variant="ghost" title={t('file.openDefault')} aria-label={t('file.openDefault')}
            onClick={() => { void runAction('open') }}><ExternalLinkIcon aria-hidden="true" /></Button>}
        {metadata?.desktopAvailable !== false &&
          <Button type="button" size="icon-xs" variant="ghost" title={t('file.reveal')} aria-label={t('file.reveal')}
            onClick={() => { void runAction('reveal') }}><FolderOpenIcon aria-hidden="true" /></Button>}
        <Button type="button" size="icon-xs" variant="ghost" title={t('file.refresh')} aria-label={t('file.refresh')}
          onClick={refresh}><RefreshCwIcon aria-hidden="true" /></Button>
        {metadata && <Button asChild size="icon-xs" variant="ghost">
          <a href={sessionFileUrl(sessionId, 'download', target.path)} download={name} title={t('file.download')}
            aria-label={t('file.download')}><DownloadIcon aria-hidden="true" /></a>
        </Button>}
        <Button type="button" size="icon-xs" variant="ghost" title={t('common.close')} aria-label={t('common.close')}
          onClick={() => close()}><XIcon aria-hidden="true" /></Button>
      </div>
    </header>
    {error && <InlineFeedback className="file-preview-notice" role="alert" tone="error"><NoticeText notice={error} /></InlineFeedback>}
    {actionError && <InlineFeedback className="file-preview-notice" role="alert" tone="error"><NoticeText notice={actionError} /></InlineFeedback>}
    <div ref={reading} className="file-preview-body" tabIndex={-1} aria-busy={loading || undefined}>
      {loading && content === undefined && <span className="file-preview-notice" role="status">{t('file.loading')}</span>}
      {text !== undefined && (markdown && !source
        ? <MarkdownText text={text} files={files} response />
        : <Source text={text} target={target} />)}
      {image && <PreviewImage content={image} name={name} />}
    </div>
    {text !== undefined && onQuote && <QuoteSelection list={reading} positionWithin={surface} onQuote={text => {
      if (dialog) close(() => onQuote(text))
      else onQuote(text)
    }} />}
  </div>
}

export function FilePreview({ file, workspace, onQuote, ...controller }: FilePreviewController & PreviewContext) {
  const narrow = useSyncExternalStore(watchViewport, narrowViewport)
  if (!file) return null
  const body = <PreviewBody {...controller} file={file} workspace={workspace} onQuote={onQuote} dialog={narrow} />
  if (!narrow) return <FilePreviewPanel onClose={controller.close}>{body}</FilePreviewPanel>
  return <Dialog open onOpenChange={open => { if (!open) controller.close() }}>
    <DialogContent className="file-preview-dialog" showClose={false} aria-describedby={undefined} data-file-preview
      onCloseAutoFocus={event => event.preventDefault()}>
      {body}
    </DialogContent>
  </Dialog>
}
