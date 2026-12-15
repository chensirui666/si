import { Fragment, useEffect, useRef, useState } from 'react'
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronRightIcon, FolderIcon, PanelLeftCloseIcon, RefreshCwIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { Directories } from '../chat/file-directories'
import type { FilePreviewController } from '../chat/file-preview'
import type { OpenFile } from '../chat/deliverables'
import { NoticeText } from '../i18n/messages'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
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
  if (!value || value.loading) return <span className="file-tree-note" role="status">{t('file.loading')}</span>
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
      if (!folder) return <li key={name}>
        <Button type="button" variant="ghost" size="xs" title={name} aria-current={active ? 'true' : undefined}
          onClick={event => open({ path: child }, event.currentTarget)}>
          <FileTypeIcon path={name} small />
          <span className="file-entry-name">{name}</span>
        </Button>
      </li>
      const expandedFolder = expanded.has(child)
      const Chevron = expandedFolder ? ChevronDownIcon : ChevronRightIcon
      return <Collapsible key={name} asChild open={expandedFolder} onOpenChange={() => toggleDirectory(child)}>
        <li>
          <CollapsibleTrigger asChild>
            <Button type="button" variant="ghost" size="xs" title={name}>
              <Chevron aria-hidden="true" /><FolderIcon aria-hidden="true" />
              <span className="file-entry-name">{name}</span>
            </Button>
          </CollapsibleTrigger>
          <CollapsibleContent>{expandedFolder && <Branch controller={controller} path={child} />}</CollapsibleContent>
        </li>
      </Collapsible>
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

export function FileBreadcrumbs({ names, directories, open, activePath }: {
  names: string[]; directories: Directories; open: OpenFile; activePath?: string
}) {
  const [menu, setMenu] = useState<{ index: number; path: string }>()
  return <span className="file-preview-directory">
    {names.map((name, index) => {
      const openHere = menu?.index === index
      return <Fragment key={index}>
        <DropdownMenu open={openHere} onOpenChange={next => setMenu(next ? { index, path: ['.', ...names.slice(1, index + 1)].join('/') } : undefined)}>
          <DropdownMenuTrigger asChild>
            <Button type="button" size="xs" variant="ghost">{name}</Button>
          </DropdownMenuTrigger>
          {openHere && <DirectoryMenu path={menu.path} directories={directories} activePath={activePath}
            navigate={path => setMenu({ index, path })} open={open} />}
        </DropdownMenu>
        <span aria-hidden="true"> › </span>
      </Fragment>
    })}
  </span>
}

function DirectoryMenu({ path, directories, navigate, open, activePath }: {
  path: string; directories: Directories; navigate: (path: string) => void; open: OpenFile; activePath?: string
}) {
  const { t } = useTranslation()
  const { listing, error, loading } = useListing(directories, path) ?? {}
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
      const active = kind === 'file' && activePath !== undefined && activePath === listing.path.replace(/\/$/, '') + '/' + name
      return <DropdownMenuItem key={child} textValue={name} data-current={active || undefined} onSelect={event => {
        if (kind === 'directory') enter(event, child)
        else open({ path: child }, event.currentTarget as HTMLElement)
      }}>
        {kind === 'directory' ? <FolderIcon aria-hidden="true" /> : <FileTypeIcon path={name} small />}
        <span className="file-entry-name">{name}</span>
        {kind === 'directory' ? <ChevronRightIcon aria-hidden="true" /> : active && <CheckIcon aria-hidden="true" />}
      </DropdownMenuItem>
    })}
    {!loading && error ? <>
      <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>
      <DropdownMenuItem onSelect={event => {
        event.preventDefault()
        content.current?.focus()
        directories.load(path)
      }}>{t('common.retry')}</DropdownMenuItem>
    </> : <DirectoryFeedback path={path} directories={directories} />}
  </DropdownMenuContent>
}
