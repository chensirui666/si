import { Fragment, useEffect, useRef, useState } from 'react'
import { ArrowUpIcon, ChevronDownIcon, ChevronRightIcon, FolderIcon, PanelLeftCloseIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { Directories } from '../chat/file-directories'
import type { FilePreviewController } from '../chat/file-preview'
import type { OpenFile } from '../chat/deliverables'
import { NoticeText } from '../i18n/messages'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { InlineFeedback, RegionFeedback } from './ui/feedback'
import { FileTypeIcon } from './FileTypeIcon'

function useListing({ cache, load }: Directories, path: string) {
  const value = cache.get(path)
  useEffect(() => { if (!value) load(path) }, [load, path, value])
  return value
}

function DirectoryFeedback({ path, directories }: { path: string; directories: Directories }) {
  const { t } = useTranslation()
  const value = directories.cache.get(path)
  if (!value) return <span className="file-tree-note" role="status">{t('file.loading')}</span>
  if (value.error) return <RegionFeedback notice={value.error} populated={Boolean(value.listing)} onRetry={() => directories.load(path)} />
  if (value.listing?.truncated) return <InlineFeedback tone="info" role="status">{t('file.truncated')}</InlineFeedback>
  if (!value.listing?.entries.length) return <span className="file-tree-note" role="status">{t('file.empty')}</span>
  return null
}

function Branch({ controller, path }: { controller: FilePreviewController; path: string }) {
  const { directories, expanded, toggleDirectory, open, file } = controller
  const listing = useListing(directories, path)?.listing
  return <ul>
    {listing?.entries.map(({ name, kind }) => {
      const child = path + '/' + name
      const folder = kind === 'directory'
      const active = !folder && file?.metadata?.path === listing.path.replace(/\/$/, '') + '/' + name
      const expandedFolder = folder && expanded.has(child)
      const Chevron = expandedFolder ? ChevronDownIcon : ChevronRightIcon
      return <li key={name}>
        <Button type="button" variant="ghost" size="xs" title={name} aria-expanded={folder ? expandedFolder : undefined}
          aria-current={active ? 'true' : undefined}
          onClick={event => folder ? toggleDirectory(child) : open({ path: child }, event.currentTarget)}>
          {folder ? <><Chevron aria-hidden="true" /><FolderIcon aria-hidden="true" /></> : <FileTypeIcon path={name} small />}
          <span className="file-entry-name">{name}</span>
        </Button>
        {expandedFolder && <Branch controller={controller} path={child} />}
      </li>
    })}
    <li><DirectoryFeedback path={path} directories={directories} /></li>
  </ul>
}

export function FileTree({ controller, workspace }: { controller: FilePreviewController; workspace?: string }) {
  const { t } = useTranslation()
  const heading = useRef<HTMLHeadingElement>(null)
  const { file, directories, treeFirst, hideTree, close } = controller
  useEffect(() => { if (treeFirst) heading.current?.focus({ preventScroll: true }) }, [treeFirst])
  return <nav className="file-tree" aria-label={t('file.project')}>
    <header>
      <h2 ref={heading} tabIndex={-1} title={workspace}>{workspace?.split('/').at(-1) || t('file.project')}</h2>
      <Button type="button" size="icon-sm" variant="ghost" aria-label={t('file.refreshTree')} title={t('file.refreshTree')}
        onClick={directories.refresh}><RefreshCwIcon aria-hidden="true" /></Button>
      {file && <Button type="button" size="icon-sm" variant="ghost" aria-label={t('file.hideTree')} title={t('file.hideTree')}
        onClick={hideTree}><PanelLeftCloseIcon aria-hidden="true" /></Button>}
      <Button type="button" className="file-tree-close" size="icon-sm" variant="ghost" aria-label={t('common.close')}
        onClick={() => close()}><XIcon aria-hidden="true" /></Button>
    </header>
    <div className="file-tree-list"><Branch controller={controller} path="." /></div>
  </nav>
}

export function FileBreadcrumbs({ names, directories, open }: { names: string[]; directories: Directories; open: OpenFile }) {
  const [anchor, setAnchor] = useState(0)
  const [path, setPath] = useState<string>()
  function show(index: number) {
    setAnchor(index)
    setPath(['.', ...names.slice(1, index + 1)].join('/'))
  }
  return <DropdownMenu open={path !== undefined} onOpenChange={next => next ? show(anchor) : setPath(undefined)}>
    <span className="file-preview-directory">
      {names.map((name, index) => {
        const button = <Button type="button" size="xs" variant="ghost" aria-haspopup="menu"
          onClick={index === anchor ? undefined : () => show(index)}>{name}</Button>
        return <Fragment key={index}>
          {index === anchor ? <DropdownMenuTrigger asChild>{button}</DropdownMenuTrigger> : button}
          <span aria-hidden="true"> › </span>
        </Fragment>
      })}
    </span>
    {path !== undefined && <DirectoryMenu path={path} directories={directories} navigate={setPath} open={open} />}
  </DropdownMenu>
}

function DirectoryMenu({ path, directories, navigate, open }: {
  path: string; directories: Directories; navigate: (path: string) => void; open: OpenFile
}) {
  const { t } = useTranslation()
  const { listing, error } = useListing(directories, path) ?? {}
  const content = useRef<HTMLDivElement>(null)
  function enter(event: Event, next: string) {
    event.preventDefault()
    content.current?.focus()
    if (content.current) content.current.scrollTop = 0
    navigate(next)
  }
  return <DropdownMenuContent align="start" className="file-directory-menu" ref={content}
    onEscapeKeyDown={event => event.stopPropagation()}>
    {path !== '.' && <DropdownMenuItem onSelect={event => enter(event, path.slice(0, path.lastIndexOf('/')))}>
      <ArrowUpIcon aria-hidden="true" />{t('file.up')}
    </DropdownMenuItem>}
    {listing?.entries.map(({ name, kind }) => {
      const child = path + '/' + name
      return <DropdownMenuItem key={child} textValue={name} onSelect={event => {
        if (kind === 'directory') enter(event, child)
        else open({ path: child }, event.currentTarget as HTMLElement)
      }}>
        {kind === 'directory' ? <FolderIcon aria-hidden="true" /> : <FileTypeIcon path={name} small />}
        <span className="file-entry-name">{name}</span>
        {kind === 'directory' && <ChevronRightIcon aria-hidden="true" />}
      </DropdownMenuItem>
    })}
    {error ? <>
      <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>
      <DropdownMenuItem onSelect={event => {
        event.preventDefault()
        content.current?.focus()
        directories.load(path)
      }}>{t('common.retry')}</DropdownMenuItem>
    </> : <DirectoryFeedback path={path} directories={directories} />}
  </DropdownMenuContent>
}
