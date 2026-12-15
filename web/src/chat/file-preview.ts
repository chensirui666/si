import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RunningState, SessionFileMetadata } from '@agent-learning/server/protocol'
import { useToast } from '../components/ui/feedback'
import { noticeSummary, RequestError, type Notice } from '../i18n/messages'
import { invalidFilePath, useDirectories } from './file-directories'
import { type FileScope, actOnSessionFile, getSessionFileContent, getSessionFileMetadata, sessionFileUrl } from './client'
import { fileName, type FileTarget, type OpenFile } from './deliverables'

export type FilePreviewState = {
  scope: FileScope
  target: FileTarget
  loading: boolean
  jumpPending?: boolean
  metadata?: SessionFileMetadata
  content?: string | Blob
  error?: Notice
  actionError?: Notice
}

export type FileTab = {
  id: number
  kind: 'file'
  order: number
  file: FilePreviewState
  source: boolean
  position: { current: { top: number; left: number } | null }
}
type Tab = FileTab | { id: number; kind: 'home' | 'files-empty' }

function findFile(tabs: Tab[], path: string) {
  return tabs.find((tab): tab is FileTab => tab.kind === 'file'
    && (tab.file.target.path === path || tab.file.metadata?.path === path))
}

const fileError = (error: unknown): Notice => error instanceof RequestError ? error.notice : { key: 'file.error.request_failed' }

function download(scope: FileScope, path: string) {
  const link = document.createElement('a')
  link.href = sessionFileUrl(scope, 'download', path)
  link.download = fileName(path)
  link.click()
}

export function useFilePreview(scope: FileScope | null, running: RunningState | undefined) {
  const { t } = useTranslation()
  const toast = useToast()
  const sequence = useRef(0)
  const lastSelection = useRef(0)
  const probes = useRef(new Set<AbortController>())
  // Several metadata responses can arrive before React renders the next frame.
  const live = useRef<{ tabs: Tab[]; activeTabId?: number }>({ tabs: [] })
  const [{ tabs, activeTabId }, renderTabs] = useState(live.current)
  const commitTabs = useCallback((tabs: Tab[], activeTabId?: number) => {
    live.current = { tabs, activeTabId }
    renderTabs(live.current)
  }, [])
  const setTabs = useCallback((update: (tabs: Tab[]) => Tab[]) => {
    commitTabs(update(live.current.tabs), live.current.activeTabId)
  }, [commitTabs])
  const activeTab = tabs.find(tab => tab.id === activeTabId)
  const selected = activeTab?.kind === 'file' ? activeTab : undefined
  const [externalError, setExternalError] = useState<{ target: FileTarget; notice: Notice; metadata: SessionFileMetadata }>()
  const directories = useDirectories(scope)
  const [panelOpen, setPanelOpen] = useState(false)
  const [treeOpen, setTreeOpen] = useState(true)
  const [panelWidth, setPanelWidth] = useState(0)
  const split = panelWidth >= 520
  const [treeFirst, setTreeFirst] = useState(false)
  const [expanded, setExpanded] = useState(new Set<string>())
  const promotion = useRef<{ from: FileScope; to: FileScope } | null>(null)
  const promote = useCallback((workspaceId: string, sessionId: string) => {
    promotion.current = { from: `workspace:${workspaceId}`, to: `session:${sessionId}` }
  }, [])
  const [imageRevision, setImageRevision] = useState(0)
  const trigger = useRef<HTMLElement | null>(null)
  const request = useRef<AbortController | undefined>(undefined)
  const versionRequest = useRef<AbortController | undefined>(undefined)
  const actionRequest = useRef<AbortController | undefined>(undefined)
  const openSession = selected?.file.scope === scope ? selected.file : undefined
  const panelButton = useRef<HTMLButtonElement>(null)
  const lastBatch = useRef<string | undefined>(undefined)

  const restoreFocus = useCallback(() => {
    const element = trigger.current?.isConnected ? trigger.current : panelButton.current
    element?.focus({ preventScroll: true })
  }, [])

  const cancel = useCallback(() => {
    request.current?.abort()
    versionRequest.current?.abort()
    actionRequest.current?.abort()
  }, [])

  const cancelAll = useCallback(() => {
    cancel()
    for (const probe of probes.current) probe.abort()
    probes.current.clear()
  }, [cancel])

  const close = useCallback((focus = restoreFocus) => {
    cancelAll()
    setPanelOpen(false)
    setExternalError(undefined)
    requestAnimationFrame(focus)
  }, [cancelAll, restoreFocus])

  useLayoutEffect(() => () => {
    cancelAll()
    lastBatch.current = undefined
  }, [cancelAll, scope])

  const updateFile = useCallback((id: number, update: (file: FilePreviewState) => FilePreviewState) => {
    setTabs(previous => previous.map(tab => tab.id === id && tab.kind === 'file' ? { ...tab, file: update(tab.file) } : tab))
  }, [setTabs])

  const act = useCallback(async (scope: FileScope, target: FileTarget, name: string, action: 'open' | 'reveal', signal: AbortSignal) => {
    const result = await actOnSessionFile(scope, action, target.path, signal)
    signal.throwIfAborted()
    if (result.status === 'download') {
      download(scope, target.path)
      toast(t('file.downloading', { name }))
    } else {
      toast(t(result.status === 'opened' ? 'file.opened' : 'file.revealed', { name }), { tone: 'success' })
    }
  }, [t, toast])

  // Only the visible tab reads content. An interrupted read resumes when selected again.
  const load = useCallback(async (tab: FileTab, reason: 'open' | 'refresh' | 'version', known?: SessionFileMetadata) => {
    const automatic = reason === 'version'
    if (automatic && (request.current?.signal.aborted === false || actionRequest.current?.signal.aborted === false)) return
    if (!automatic) versionRequest.current?.abort()
    const activeRequest = automatic ? versionRequest : request
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    const { signal } = controller
    const current = tab.file
    const { scope, target } = current
    const publish = (next: FilePreviewState) => updateFile(tab.id, () => next)
    if (reason === 'refresh') publish({ ...current, loading: true, error: undefined, actionError: undefined })
    let metadata: SessionFileMetadata | undefined
    try {
      metadata = known ?? await getSessionFileMetadata(scope, target.path, signal)
      signal.throwIfAborted()
      if (automatic && metadata.version === current.metadata?.version && current.content !== undefined && !current.error) {
        if (current.jumpPending) publish({ ...current, jumpPending: false })
        return
      }
      // A background check must leave an unresolved external file for an explicit retry.
      if (automatic && metadata.kind === 'external' && !current.metadata) return
      if (metadata.kind === 'external' || metadata.kind === 'unsupported') {
        publish({ scope, target, metadata, loading: false, error: { key: 'file.error.unsupported_content' } })
        return
      }

      const content = await getSessionFileContent(scope, { ...metadata, path: target.path }, signal)
      signal.throwIfAborted()
      publish({ scope, target, metadata, loading: false, content })
    } catch (error) {
      if (!signal.aborted) {
        const notice = fileError(error)
        if (invalidFilePath(notice) || notice.key === 'file.error.unreadable') metadata = undefined
        else if (reason !== 'open' && current.content !== undefined && current.metadata
          && notice.key !== 'file.error.too_large' && notice.key !== 'file.error.unsupported_content') {
          publish({ scope, target, metadata: current.metadata, content: current.content, loading: false, error: notice })
          return
        }
        publish({ scope, target, metadata, loading: false, error: notice })
      }
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined
    }
  }, [updateFile])

  const switchScope = useEffectEvent((previous: FileScope | null) => {
    const transfer = promotion.current
    promotion.current = null
    setExternalError(undefined)
    if (scope && transfer?.from === previous && transfer.to === scope) {
      setTabs(previous => previous.map(tab => tab.kind === 'file' ? { ...tab, file: { ...tab.file, scope } } : tab))
      if (selected) void load({ ...selected, file: { scope, target: selected.file.target, loading: true } }, 'refresh')
      return
    }
    trigger.current = null
    commitTabs([])
    setPanelOpen(false)
    setTreeOpen(true)
    setTreeFirst(false)
    setExpanded(new Set())
  })
  const previousScope = useRef(scope)
  useLayoutEffect(() => {
    switchScope(previousScope.current)
    previousScope.current = scope
  }, [scope])

  const select = useCallback((id: number, order: number, opened?: Pick<FilePreviewState, 'target' | 'metadata' | 'error'>) => {
    const tab = live.current.tabs.find(item => item.id === id)
    if (!tab || order < lastSelection.current) return
    lastSelection.current = order
    cancel()
    setExternalError(undefined)
    commitTabs(live.current.tabs, id)
    setPanelOpen(true)
    setTreeFirst(false)
    if (tab.kind !== 'file') return
    const { target, metadata, error } = opened ?? {}
    if (error) return updateFile(id, file => ({ ...file, error }))
    let next = tab
    if (target?.line !== undefined) {
      next = { ...tab, file: { ...tab.file, target, jumpPending: true }, source: true, position: { current: null } }
      setTabs(previous => previous.map(item => item.id === id ? next : item))
    }
    void load(next, next.file.loading ? 'refresh' : 'version', metadata)
  }, [cancel, commitTabs, load, setTabs, updateFile])

  const closeTab = useCallback((id: number, external = false) => {
    const { tabs, activeTabId } = live.current
    const index = tabs.findIndex(tab => tab.id === id)
    if (index < 0) return
    const remaining = tabs.filter(tab => tab.id !== id)
    if (activeTabId !== id) return commitTabs(remaining, activeTabId)
    const neighbor = remaining[index] ?? remaining[index - 1]
    commitTabs(remaining, neighbor?.id)
    // Removing a resolved external file must not override a later click still being identified.
    if (neighbor) select(neighbor.id, external ? lastSelection.current : ++sequence.current)
    else if (external && probes.current.size) setPanelOpen(false)
    else close()
  }, [close, commitTabs, select])

  const openTarget = useCallback((target: FileTarget) => {
    if (!scope) return
    const order = ++sequence.current
    const existing = findFile(live.current.tabs, target.path)
    if (existing && (existing.file.metadata || !existing.file.error)) return select(existing.id, order, { target })
    const slot = live.current.activeTabId
    cancel()
    setExternalError(undefined)
    const controller = new AbortController()
    probes.current.add(controller)
    const { signal } = controller
    void resolveTarget(scope)

    async function resolveTarget(scope: FileScope) {
      let metadata: SessionFileMetadata | undefined
      let error: Notice | undefined
      try {
        metadata = await getSessionFileMetadata(scope, target.path, signal)
        signal.throwIfAborted()
        if (existing && !live.current.tabs.some(tab => tab.id === existing.id)) return
        if (metadata.kind === 'external') {
          if (!metadata.canOpen) throw new RequestError({ key: 'file.error.open_blocked' })
          await act(scope, target, metadata.name, 'open', signal)
        }
      } catch (failure) {
        if (signal.aborted) return
        error = fileError(failure)
      } finally {
        probes.current.delete(controller)
      }

      if (metadata?.kind === 'external') {
        if (existing) closeTab(existing.id, true)
        if (error) {
          if (panelOpen && live.current.tabs.length) setExternalError({ target, notice: error, metadata })
          else toast(noticeSummary(t, error), { tone: 'error' })
        }
        const current = live.current.tabs.find(tab => tab.id === live.current.activeTabId)
        if (current?.kind === 'file' && current.file.loading && request.current?.signal.aborted) void load(current, 'refresh')
        return
      }

      const { tabs } = live.current
      const match = (metadata && findFile(tabs, metadata.path)) ?? findFile(tabs, target.path)
      if (match) return select(match.id, order, { target, metadata, error })
      if (existing) return

      // Reserve order at click time, but only create a tab after ruling out external files.
      const empty = tabs.find(tab => tab.id === slot && tab.kind === 'files-empty')
      const tab: FileTab = {
        id: empty?.id ?? order, kind: 'file', order,
        file: { scope, target, metadata, loading: !error, error },
        source: target.line !== undefined, position: { current: null },
      }
      const next = tabs.slice()
      const later = tabs.findIndex(item => (item.kind === 'file' ? item.order : item.id) > order)
      if (empty) next[tabs.indexOf(empty)] = tab
      else next.splice(later < 0 ? tabs.length : later, 0, tab)
      if (order < lastSelection.current) return commitTabs(next, live.current.activeTabId)
      lastSelection.current = order
      cancel()
      commitTabs(next, tab.id)
      setPanelOpen(true)
      setTreeFirst(false)
      if (metadata) void load(tab, 'open', metadata)
    }
  }, [scope, select, cancel, act, closeTab, panelOpen, toast, t, load, commitTabs])

  const open = useCallback<OpenFile>((target, element) => {
    if (!element.closest('[data-file-preview], [role=menu]')) trigger.current = element
    openTarget(target)
  }, [openTarget])

  function activate(tab: Tab) {
    if (tab.kind === 'file' && tab.file.error && !tab.file.metadata) openTarget(tab.file.target)
    else select(tab.id, ++sequence.current)
  }

  const refresh = () => {
    if (selected?.file.error && !selected.file.metadata) openTarget(selected.file.target)
    else if (selected) void load(selected, 'refresh')
  }

  async function runAction(action: 'open' | 'reveal', path?: string) {
    const target = path === undefined ? openSession?.target : { path }
    if (!scope || !target) return
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    const controller = new AbortController()
    actionRequest.current = controller
    const { signal } = controller
    if (path === undefined && selected) updateFile(selected.id, file => ({ ...file, actionError: undefined }))
    const name = (path === undefined ? openSession?.metadata?.name : undefined) ?? fileName(target.path)
    try {
      await act(scope, target, name, action, signal)
      if (!signal.aborted && path === externalError?.target.path) setExternalError(undefined)
    } catch (error) {
      if (!signal.aborted) {
        const notice = fileError(error)
        if (path !== undefined) toast(noticeSummary(t, notice), { tone: 'error' })
        else if (selected) {
          if (invalidFilePath(notice)) request.current?.abort()
          updateFile(selected.id, file => invalidFilePath(notice)
            ? { scope, target, loading: false, error: notice }
            : { ...file, actionError: notice })
        }
      }
    } finally {
      if (actionRequest.current === controller) actionRequest.current = undefined
    }
  }

  const refreshVersion = useEffectEvent(() => {
    if (!openSession || !panelOpen || !selected || probes.current.size) return
    if (openSession.metadata?.kind === 'markdown') setImageRevision(revision => revision + 1)
    void load(selected, 'version')
  })
  const batch = running?.kind === 'task' && running.phase === 'tools' ? running.assistantMessageId : undefined
  useEffect(() => {
    if (lastBatch.current && lastBatch.current !== batch) refreshVersion()
    lastBatch.current = batch
  }, [batch, scope])

  function newTab() {
    const tab: Tab = { id: ++sequence.current, kind: 'home' }
    setTabs(previous => [...previous, tab])
    select(tab.id, tab.id)
  }

  return {
    tabs, activeTabId, activeTab, newTab, closeTab, activate, panelButton, externalError,
    file: openSession, panelOpen, panelWidth, setPanelWidth, split,
    treeVisible: panelOpen && activeTab?.kind !== 'home' && treeOpen && (split || treeFirst || !openSession),
    imageRevision, open, close, refresh, runAction, promote,
    treeOpen, treeFirst, directories, expanded,
    setSource(source: boolean) {
      setTabs(previous => previous.map(tab => tab.id === activeTabId && tab.kind === 'file' ? { ...tab, source } : tab))
    },
    togglePanel(element: HTMLElement) {
      if (panelOpen) return close()
      trigger.current = element
      if (!activeTab) return newTab()
      setPanelOpen(true)
      if (selected) void load(selected, selected.file.loading ? 'refresh' : 'version')
    },
    browse() {
      setTabs(previous => previous.map(tab => tab.id === activeTabId ? { id: tab.id, kind: 'files-empty' } : tab))
    },
    showTree() {
      setTreeOpen(true)
      setTreeFirst(true)
    },
    hideTree() {
      setTreeFirst(false)
      setTreeOpen(false)
    },
    toggleDirectory(path: string) {
      setExpanded(current => {
        const next = new Set(current)
        if (next.has(path)) next.delete(path)
        else next.add(path)
        return next
      })
    },
  }
}

export type FilePreviewController = ReturnType<typeof useFilePreview>
