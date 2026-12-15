import { type CSSProperties, type ReactNode, type Ref, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { FolderIcon, PanelRightOpenIcon, DownloadIcon, ExternalLinkIcon, FolderOpenIcon, RefreshCwIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { sessionFileUrl } from '../chat/client'
import { fileName, parseFileLink, resolveFileLink, type FileTarget } from '../chat/deliverables'
import type { FilePreviewController, FileTab } from '../chat/file-preview'
import { NoticeText } from '../i18n/messages'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogTitle } from './ui/dialog'
import { FilePreviewEmptyState } from './FilePreviewEmptyState'
import { ResizeDivider, useResizableWidth } from './ui/ResizeDivider'
import { InlineFeedback, RegionFeedback } from './ui/feedback'
import { CopyMarkdownButton } from './markdown/CopyMarkdownButton'
import { MarkdownText } from './markdown/MarkdownText'
import { FilePreviewTabs } from './FilePreviewTabs'
import { FilePreviewPanel } from './FilePreviewPanel'
import { FileTypeIcon } from './FileTypeIcon'
import { QuoteSelection } from './QuoteSelection'
import { HighlightedCode } from './HighlightedCode'
import { fileLanguage, withinHighlightSize } from './code-language'
import { FileTree, FileBreadcrumbs } from './ProjectFiles'
import { previewDirectories, treeWidths } from './file-preview-layout'

const narrowQuery = '(max-width: 1023px)'
const narrowViewport = () => window.matchMedia?.(narrowQuery).matches ?? false
function watchViewport(notify: () => void) {
  const query = window.matchMedia?.(narrowQuery)
  query?.addEventListener('change', notify)
  return () => query?.removeEventListener('change', notify)
}

function Source({ text, target, anchorRef }: { text: string; target: FileTarget; anchorRef: Ref<HTMLElement> }) {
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
      text={lines.join('\n')} language={language} start={start} end={end} anchorRef={anchorRef} /></pre>
  </div>
}

function PreviewImage({ name, content, onLoad }: { name: string; content: Blob; onLoad: () => void }) {
  const [image, setImage] = useState<{ content: Blob; url: string }>()
  const [failedImage, failImage] = useState<Blob>()
  useEffect(() => {
    const url = URL.createObjectURL(content)
    setImage({ content, url })
    return () => URL.revokeObjectURL(url)
  }, [content])
  if (failedImage === content) return <FilePreviewEmptyState error={{ key: 'file.error.unsupported_content' }} />
  return image?.content === content && <div className="file-preview-picture">
    <img className="file-preview-image" src={image.url} alt={name} onLoad={onLoad} onError={() => failImage(content)} />
  </div>
}

type PreviewContext = { workspace?: string; onQuote?: (text: string) => void }

function PreviewBody({ tab, setSource, treeButton, treeOpen, treeFirst, directories, imageRevision,
  open, refresh, close, runAction, dialog, workspace, onQuote }: FilePreviewController & PreviewContext & {
  tab: FileTab; dialog: boolean; treeButton: ReactNode
}) {
  const { t } = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  const reading = useRef<HTMLDivElement>(null)
  const anchor = useRef<HTMLElement>(null)
  const loadedImage = useRef<Blob | null>(null)
  const { scope, metadata, target, content, loading, jumpPending = false, error, actionError } = tab.file
  const failed = error && (error.key === 'file.error.request_failed' || error.key === 'file.error.changed'
    || error.key === 'file.error.invalid_origin' || error.key.startsWith('request.'))
  const path = metadata?.path ?? target.path
  const name = metadata?.name ?? fileName(path)
  const names = metadata ? previewDirectories(path, workspace) : []
  const localPreview = metadata?.kind === 'text' && /\.(html?|csv|tsv|svg)$/i.test(name)
  const { source, position: readingPosition } = tab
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

  const savePosition = useCallback((element: HTMLDivElement) => {
    const { scrollTop: top, scrollLeft: left } = element
    if (image && !top && !left && (loadedImage.current !== image || !element.clientHeight)) return
    readingPosition.current = { top, left }
  }, [image, readingPosition])
  useLayoutEffect(() => {
    const element = reading.current
    if (!image || !element) return
    // A tab switch can unmount the image before its queued scroll event fires.
    return () => savePosition(element)
  }, [image, savePosition])

  const restorePosition = useCallback(() => {
    const element = reading.current
    const saved = readingPosition.current
    if (!element) return
    if (saved) {
      element.scrollTop = saved.top
      element.scrollLeft = saved.left
    } else {
      element.scrollTop = 0
      element.scrollLeft = 0
      anchor.current?.scrollIntoView({ block: 'center', inline: 'nearest' })
    }
  }, [readingPosition])
  useLayoutEffect(() => {
    if (!jumpPending && (!image || loadedImage.current === image)) restorePosition()
  }, [restorePosition, target, treeFirst, loading, jumpPending, image])

  useEffect(() => {
    if ((!treeOpen || !treeFirst) && !document.activeElement?.closest('.file-tabs')) heading.current?.focus({ preventScroll: true })
  }, [dialog, target, treeOpen, treeFirst])
  return <div className="file-preview-surface" ref={surface}>
    <header className="file-preview-header">
      <div className="file-preview-tools">
        <div className="file-preview-path">
          {names.length > 0 && <FileBreadcrumbs key={path} names={names} directories={directories} open={open} activePath={metadata?.path} />}
          <h2 ref={heading} className="file-preview-heading" tabIndex={-1} title={path}>
            <FileTypeIcon path={path} small /><span>{name}</span>
          </h2>
        </div>
        <div className="file-preview-toolbar">
          {markdown && <div className="file-preview-modes">
            <Button type="button" size="xs" variant={source ? 'ghost' : 'outline'} aria-pressed={!source}
              onClick={() => setSource(false)}>{t('file.rendered')}</Button>
            <Button type="button" size="xs" variant={source ? 'outline' : 'ghost'} aria-pressed={source}
              onClick={() => setSource(true)}>{t('file.source')}</Button>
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
            {metadata && <Button asChild size="icon-sm" variant="ghost">
              <a href={sessionFileUrl(scope, 'download', target.path)} download={name} title={t('file.download')}
                aria-label={t('file.download')}><DownloadIcon aria-hidden="true" /></a>
            </Button>}
            <Button type="button" size="icon-sm" variant="ghost" title={t('file.refresh')} aria-label={t('file.refresh')}
              onClick={refresh}><RefreshCwIcon aria-hidden="true" /></Button>
          </div>
        </div>
      </div>
      {treeButton}
    </header>
    {failed && content !== undefined && <RegionFeedback className="file-preview-notice" notice={error} populated onRetry={refresh} />}
    {actionError && <InlineFeedback className="file-preview-notice" role="alert" tone="error"><NoticeText notice={actionError} /></InlineFeedback>}
    <div ref={reading} className="file-preview-body" tabIndex={-1} aria-busy={loading || undefined}
      onScroll={({ currentTarget }) => {
        if (jumpPending || (loading && content === undefined)) return
        savePosition(currentTarget)
      }}>
      {error && content === undefined && (failed
        ? <RegionFeedback notice={error} populated={false} onRetry={refresh} />
        : <FilePreviewEmptyState error={error} />)}
      {loading && content === undefined && <span className="file-preview-notice" role="status">{t('file.loading')}</span>}
      {text !== undefined && (markdown && !source
        ? <MarkdownText text={text} files={files} response />
        : <Source text={text} target={target} anchorRef={anchor} />)}
      {image && <PreviewImage content={image} name={name} onLoad={() => {
        loadedImage.current = image
        // The image can be scrollable before load, even before the scroll event arrives.
        if (!reading.current) return
        if (reading.current.scrollTop || reading.current.scrollLeft) savePosition(reading.current)
        else if (readingPosition.current) restorePosition()
      }} />}
    </div>
    {text !== undefined && onQuote && <QuoteSelection list={reading} positionWithin={surface} onQuote={text => {
      if (dialog) close(() => onQuote(text))
      else onQuote(text)
    }} />}
  </div>
}

export function FilePreview(controller: FilePreviewController & PreviewContext) {
  const { file, workspace, activeTab, panelOpen, treeOpen, close, showTree, externalError, runAction } = controller
  const { t } = useTranslation()
  const panelId = useId()
  const narrow = useSyncExternalStore(watchViewport, narrowViewport)
  const { initial, min, max } = treeWidths(controller.panelWidth)
  const tree = useResizableWidth('agent-learning:file-tree-width', initial, min, max)
  const home = activeTab?.kind === 'home'
  const split = treeOpen && controller.split && !narrow
  const treeVisible = controller.treeVisible && (!narrow || controller.treeFirst || !file)
  const treeOnly = !split && treeVisible
  const treeToggle = useRef<HTMLButtonElement>(null)
  const card = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    if (panelOpen && home && !document.activeElement?.closest('.file-tabs')) card.current?.focus({ preventScroll: true })
  }, [panelOpen, home, narrow])
  useLayoutEffect(() => {
    if (panelOpen && !home && !treeVisible && (!file || document.activeElement === document.body)
      && !document.activeElement?.closest('.file-tabs')) {
      treeToggle.current?.focus({ preventScroll: true })
    }
  }, [panelOpen, home, treeVisible, file])
  if (!panelOpen) return null
  const treeButton = !treeVisible && <Button ref={treeToggle} type="button" size="icon-sm" variant="ghost"
    title={t('file.showTree')} aria-label={t('file.showTree')} onClick={showTree}><PanelRightOpenIcon aria-hidden="true" /></Button>
  const panelProps = { role: 'tabpanel', id: panelId, 'aria-labelledby': panelId + '-tab-' + activeTab?.id }
  const body = <>
    <FilePreviewTabs {...controller} panelId={panelId} dialog={narrow} />
    {externalError && <InlineFeedback className="file-preview-notice" role="alert">
      <NoticeText notice={externalError.notice} />
      {externalError.metadata.canOpen && <Button type="button" size="xs" variant="ghost"
        onClick={() => void runAction('open', externalError.target.path)}>{t('file.openDefault')}</Button>}
      {externalError.metadata.desktopAvailable && <Button type="button" size="xs" variant="ghost"
        onClick={() => void runAction('reveal', externalError.target.path)}>{t('file.reveal')}</Button>}
    </InlineFeedback>}
    {home ? <div {...panelProps} className="file-panel-home">
      <Button ref={card} className="bg-[var(--surface)]" type="button" variant="ghost" onClick={controller.browse}>
        <FolderIcon aria-hidden="true" />{t('file.browse')}
      </Button>
    </div> : <div {...panelProps} className="file-browser" data-split={split || undefined} data-tree-only={treeOnly || undefined}
      style={{ '--file-tree-width': tree.width + 'px' } as CSSProperties}>
      {file && activeTab?.kind === 'file'
        ? <PreviewBody key={activeTab.id} {...controller} tab={activeTab} dialog={narrow} treeButton={treeButton} />
        : <div className="file-preview-surface">
          <header className="file-preview-header">{treeButton}</header>
          <FilePreviewEmptyState />
        </div>}
      {split && <ResizeDivider label={t('file.resizeTree')} side="right" size={tree} />}
      {treeVisible && <FileTree controller={controller} workspace={workspace} />}
    </div>}
  </>
  if (!narrow) return <FilePreviewPanel onClose={close} onWidth={controller.setPanelWidth}>{body}</FilePreviewPanel>
  return <Dialog open onOpenChange={open => { if (!open) close() }}>
    <DialogContent className="file-preview-dialog" showClose={false} aria-describedby={undefined} data-file-preview
      onCloseAutoFocus={event => event.preventDefault()}>
      <DialogTitle className="sr-only">{home ? t('file.panel') : treeOnly ? t('file.project') : file?.metadata?.name ?? t('file.preview')}</DialogTitle>
      {body}
    </DialogContent>
  </Dialog>
}
