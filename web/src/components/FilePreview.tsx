import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { PanelLeftOpenIcon, DownloadIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { sessionFileUrl } from '../chat/client'
import { fileName, parseFileLink, resolveFileLink, type FileTarget } from '../chat/deliverables'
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
import { HighlightedCode } from './HighlightedCode'
import { fileLanguage, withinHighlightSize } from './code-language'
import { FileTree, FileBreadcrumbs } from './ProjectFiles'
import { previewDirectories } from './file-preview-layout'

const narrowQuery = '(max-width: 1023px)'
const narrowViewport = () => window.matchMedia?.(narrowQuery).matches ?? false
function watchViewport(notify: () => void) {
  const query = window.matchMedia?.(narrowQuery)
  query?.addEventListener('change', notify)
  return () => query?.removeEventListener('change', notify)
}

function Source({ text, target }: { text: string; target: FileTarget }) {
  const language = useMemo(() => withinHighlightSize(text) ? fileLanguage(target.path) : undefined, [text, target.path])
  const lines = useMemo(() => {
    const split = text.split(/\r\n|\n|\r/)
    if (split.at(-1) === '') split.pop()
    return split
  }, [text])
  const start = target.line === undefined ? -1 : Math.min(target.line, lines.length) - 1
  const end = start < 0 ? -1 : Math.min(target.endLine ?? target.line ?? 0, lines.length)
  function renderLines(values: string[]) {
    if (start < 0) return values.join('\n')
    return <>
      {values.slice(0, start).join('\n')}{start > 0 && '\n'}
      <mark className="file-preview-highlight">{values.slice(start, end).join('\n') || '\u00a0'}</mark>
      {end < values.length && '\n'}{values.slice(end).join('\n')}
    </>
  }
  return <div className="file-preview-source" tabIndex={0}>
    <pre aria-hidden="true" className="file-preview-numbers">{renderLines(lines.map((_, index) => String(index + 1)))}</pre>
    <pre className="file-preview-code" data-response-text><HighlightedCode
      text={lines.join('\n')} language={language} start={start} end={end} /></pre>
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

function PreviewBody({ file, treeOpen, treeFirst, directories, showTree, imageRevision, open, refresh, close, runAction, dialog, workspace, onQuote }: Omit<FilePreviewController, 'file'> & PreviewContext & {
  file: FilePreviewState; dialog: boolean
}) {
  const { t } = useTranslation()
  const [sourceFor, setSourceFor] = useState<{ target: FileTarget; source: boolean }>()
  const heading = useRef<HTMLHeadingElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const reading = useRef<HTMLDivElement>(null)
  const { scope, metadata, target, content, loading, error, actionError } = file
  const path = metadata?.path ?? target.path
  const name = metadata?.name ?? fileName(path)
  const names = metadata ? previewDirectories(path, workspace) : []
  const localPreview = metadata?.kind === 'text' && /\.(html?|csv|tsv|svg)$/i.test(name)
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
    url: (path: string, image?: boolean) => sessionFileUrl(scope, image ? 'content' : 'download', path, {
      image, imageRevision: image ? imageRevision : undefined,
    }),
  }), [directory, imageRevision, open, scope])

  useEffect(() => {
    if (!treeOpen || !treeFirst) heading.current?.focus({ preventScroll: true })
  }, [dialog, target, treeOpen, treeFirst])
  return <div className="file-preview-surface" ref={surface}>
    <header className="file-preview-header">
      <div className="file-preview-path">
        <Button type="button" size="icon-sm" variant="ghost" className="file-show-tree" title={t('file.project')}
          aria-label={t('file.showTree')} onClick={event => showTree(event.currentTarget)}><PanelLeftOpenIcon aria-hidden="true" /></Button>
        {names.length > 0 && <FileBreadcrumbs key={path} names={names} directories={directories} open={open} activePath={metadata?.path} />}
        <h2 ref={heading} className="file-preview-heading" tabIndex={-1} title={path}>
          <FileTypeIcon path={path} small /><span>{name}</span>
        </h2>
      </div>
      <div className="file-preview-toolbar">
        {markdown && <div className="file-preview-modes">
          <Button type="button" size="xs" variant="ghost" aria-pressed={!source}
            onClick={() => setSourceFor({ target, source: false })}>{t('file.rendered')}</Button>
          <Button type="button" size="xs" variant="ghost" aria-pressed={source}
            onClick={() => setSourceFor({ target, source: true })}>{t('file.source')}</Button>
        </div>}
        <div className="file-preview-actions">
          {text !== undefined && <CopyMarkdownButton label={t('file.copy')} markdown={text} getElements={() => []} />}
          {metadata?.desktopAvailable && metadata.canOpen &&
            <Button type="button" size={localPreview ? 'xs' : 'icon-sm'} variant={localPreview ? 'outline' : 'ghost'}
              title={t('file.openDefault')} aria-label={t(localPreview ? 'file.rendered' : 'file.openDefault')}
              onClick={() => { void runAction('open') }}><ExternalLinkIcon aria-hidden="true" />{localPreview && t('file.rendered')}</Button>}
          {metadata?.desktopAvailable &&
            <Button type="button" size="icon-sm" variant="ghost" title={t('file.reveal')} aria-label={t('file.reveal')}
              onClick={() => { void runAction('reveal') }}><FolderOpenIcon aria-hidden="true" /></Button>}
          <Button type="button" size="icon-sm" variant="ghost" title={t('file.refresh')} aria-label={t('file.refresh')}
            onClick={refresh}><RefreshCwIcon aria-hidden="true" /></Button>
          {metadata && <Button asChild size="icon-sm" variant="ghost">
            <a href={sessionFileUrl(scope, 'download', target.path)} download={name} title={t('file.download')}
              aria-label={t('file.download')}><DownloadIcon aria-hidden="true" /></a>
          </Button>}
          <Button type="button" size="icon-sm" variant="ghost" title={t('common.close')} aria-label={t('common.close')}
            onClick={() => close()}><XIcon aria-hidden="true" /></Button>
        </div>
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

export function FilePreview(controller: FilePreviewController & PreviewContext) {
  const { file, workspace, treeOpen, treeFirst, close } = controller
  const { t } = useTranslation()
  const narrow = useSyncExternalStore(watchViewport, narrowViewport)
  if (!file && !treeOpen) return null
  const body = <div className="file-browser" data-tree-first={treeFirst || !file || undefined} data-split={controller.split && !narrow || undefined}>
    {treeOpen && <FileTree controller={controller} workspace={workspace} />}
    {file && <PreviewBody {...controller} file={file} dialog={narrow} />}
  </div>
  if (!narrow) return <FilePreviewPanel onClose={close} onSplit={controller.setSplit}>{body}</FilePreviewPanel>
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="file-preview-dialog" showClose={false} aria-describedby={undefined} data-file-preview
      onCloseAutoFocus={event => event.preventDefault()}>
      <DialogTitle className="sr-only">{treeOpen && (treeFirst || !file) ? t('file.project') : file?.metadata?.name ?? t('file.preview')}</DialogTitle>
      {body}
    </DialogContent>
  </Dialog>
}
