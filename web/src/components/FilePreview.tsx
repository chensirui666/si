import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { DownloadIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon, XIcon, ZoomInIcon, ZoomOutIcon } from 'lucide-react'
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
    <pre className="file-preview-code"><code>{renderLines(lines, true)}</code></pre>
  </div>
}

function PreviewImage({ name, content, zoom }: { name: string; content: Blob; zoom: number }) {
  const { t } = useTranslation()
  const [image, setImage] = useState<{ content: Blob; url: string }>()
  const [failedImage, failImage] = useState<Blob>()
  useEffect(() => {
    const url = URL.createObjectURL(content)
    setImage({ content, url })
    return () => URL.revokeObjectURL(url)
  }, [content])
  if (failedImage === content) return <InlineFeedback role="alert" tone="error">{t('file.error.unsupported_content')}</InlineFeedback>
  return image?.content === content && <img className="file-preview-image" src={image.url} alt={name}
    style={{ width: `${zoom}%` }} onError={() => failImage(content)} />
}

function PreviewBody({ file, imageRevision, open, refresh, close, runAction, dialog }: Omit<FilePreviewController, 'file'> & {
  file: FilePreviewState; dialog: boolean
}) {
  const { t } = useTranslation()
  const [sourceFor, setSourceFor] = useState<{ target: FileTarget; source: boolean }>()
  const [zoomFor, setZoomFor] = useState<{ target: FileTarget; value: number }>()
  const heading = useRef<HTMLHeadingElement>(null)
  const { sessionId, metadata, target, content, loading, error, actionError } = file
  const name = metadata?.name ?? fileName(target.path)
  const source = sourceFor?.target === target ? sourceFor.source : target.line !== undefined
  const zoom = zoomFor?.target === target ? zoomFor.value : 100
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
  return <>
    <header className="file-preview-header">
      {dialog ? <DialogTitle title={metadata?.path ?? target.path}>{name}</DialogTitle> :
        <h2 ref={heading} tabIndex={-1} title={metadata?.path ?? target.path}>{name}</h2>}
      <div className="file-preview-actions">
        {metadata?.desktopAvailable &&
          <Button type="button" size="icon-sm" variant="ghost" title={t('file.openDefault')} aria-label={t('file.openDefault')}
            onClick={() => { void runAction('open') }}><ExternalLinkIcon aria-hidden="true" /></Button>}
        {metadata?.desktopAvailable !== false &&
          <Button type="button" size="icon-sm" variant="ghost" title={t('file.reveal')} aria-label={t('file.reveal')}
            onClick={() => { void runAction('reveal') }}><FolderOpenIcon aria-hidden="true" /></Button>}
        <Button type="button" size="icon-sm" variant="ghost" title={t('file.refresh')} aria-label={t('file.refresh')}
          onClick={refresh}><RefreshCwIcon aria-hidden="true" /></Button>
        {metadata && <Button asChild size="icon-sm" variant="ghost">
          <a href={sessionFileUrl(sessionId, 'download', target.path)} download={name} title={t('file.download')}
            aria-label={t('file.download')}><DownloadIcon aria-hidden="true" /></a>
        </Button>}
        {!dialog && <Button type="button" size="icon-sm" variant="ghost" title={t('common.close')} aria-label={t('common.close')}
          onClick={close}><XIcon aria-hidden="true" /></Button>}
      </div>
    </header>
    {(markdown || text !== undefined || image) && <div className="file-preview-controls">
      {markdown && <div className="file-preview-modes">
        <Button type="button" size="xs" variant={!source ? 'secondary' : 'ghost'} aria-pressed={!source}
          onClick={() => setSourceFor({ target, source: false })}>{t('file.rendered')}</Button>
        <Button type="button" size="xs" variant={source ? 'secondary' : 'ghost'} aria-pressed={source}
          onClick={() => setSourceFor({ target, source: true })}>{t('file.source')}</Button>
      </div>}
      {text !== undefined && <CopyMarkdownButton label={t('file.copy')} markdown={text} getElements={() => []} />}
      {image && <>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={t('file.zoomOut')} disabled={zoom <= 25}
          onClick={() => setZoomFor({ target, value: zoom - 25 })}><ZoomOutIcon aria-hidden="true" /></Button>
        <Button type="button" className="file-preview-zoom" size="xs" variant="ghost" title={t('file.resetZoom')}
          onClick={() => setZoomFor({ target, value: 100 })}>{zoom}%</Button>
        <Button type="button" size="icon-xs" variant="ghost" aria-label={t('file.zoomIn')} disabled={zoom >= 300}
          onClick={() => setZoomFor({ target, value: zoom + 25 })}><ZoomInIcon aria-hidden="true" /></Button>
      </>}
    </div>}
    {error && <InlineFeedback className="file-preview-notice" role="alert" tone="error"><NoticeText notice={error} /></InlineFeedback>}
    {actionError && <InlineFeedback className="file-preview-notice" role="alert" tone="error"><NoticeText notice={actionError} /></InlineFeedback>}
    <div className="file-preview-body" aria-busy={loading || undefined}>
      {loading && content === undefined && <span className="file-preview-notice" role="status">{t('file.loading')}</span>}
      {text !== undefined && (markdown && !source
        ? <MarkdownText text={text} files={files} />
        : <Source text={text} target={target} />)}
      {image && <PreviewImage content={image} name={name} zoom={zoom} />}
    </div>
  </>
}

export function FilePreview({ file, ...controller }: FilePreviewController) {
  const { t } = useTranslation()
  const narrow = useSyncExternalStore(watchViewport, narrowViewport)
  if (!file) return null
  if (!narrow) return <aside className="file-preview-panel" aria-label={t('file.preview')} data-file-preview
    onKeyDown={event => { if (event.key === 'Escape' && !event.defaultPrevented) controller.close() }}>
    <PreviewBody {...controller} file={file} dialog={false} />
  </aside>
  return <Dialog open onOpenChange={open => { if (!open) controller.close() }}>
    <DialogContent className="file-preview-dialog" closeLabel={t('common.close')} aria-describedby={undefined} data-file-preview
      onCloseAutoFocus={event => event.preventDefault()}>
      <PreviewBody {...controller} file={file} dialog />
    </DialogContent>
  </Dialog>
}
