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
  visible: boolean
  loading: boolean
  metadata?: SessionFileMetadata
  content?: string | Blob
  error?: Notice
  actionError?: Notice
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
  const [state, setState] = useState<FilePreviewState>()
  const directories = useDirectories(scope)
  const [treeOpen, setTreeOpen] = useState(false)
  const [split, setSplit] = useState(false)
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
  const openSession = state?.scope === scope ? state : undefined
  const lastBatch = useRef<string | undefined>(undefined)

  const restoreFocus = useCallback(() => {
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
  }, [])

  const { reset } = directories
  const close = useCallback((focus = restoreFocus) => {
    request.current?.abort()
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    setState(undefined)
    setTreeOpen(false)
    setTreeFirst(false)
    setExpanded(new Set())
    reset()
    requestAnimationFrame(focus)
  }, [reset, restoreFocus])

  useLayoutEffect(() => () => {
    request.current?.abort()
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    lastBatch.current = undefined
  }, [scope])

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

  const load = useCallback(async (current: FilePreviewState, reason: 'open' | 'refresh' | 'version') => {
    const automatic = reason === 'version'
    if (automatic && (request.current?.signal.aborted === false || actionRequest.current?.signal.aborted === false)) return
    if (!automatic) versionRequest.current?.abort()
    const activeRequest = automatic ? versionRequest : request
    activeRequest.current?.abort()
    const controller = new AbortController()
    activeRequest.current = controller
    const { signal } = controller
    const { scope, target } = current
    const publish = (next: FilePreviewState) =>
      setState(previous => automatic && previous?.target !== target ? previous : next)
    if (!automatic && !(reason === 'open' && treeOpen)) setState(previous => ({
      ...current, loading: true, error: undefined, actionError: undefined,
      visible: current.visible || previous?.scope === scope && previous.visible,
    }))
    let metadata: SessionFileMetadata | undefined
    try {
      metadata = await getSessionFileMetadata(scope, target.path, signal)
      signal.throwIfAborted()
      if (reason === 'open' && metadata.kind === 'external') {
        if (!metadata.canOpen) throw new RequestError({ key: 'file.error.open_blocked' })
        await act(scope, target, metadata.name, 'open', signal)
        signal.throwIfAborted()
        if (!treeOpen) {
          setState(undefined)
          requestAnimationFrame(restoreFocus)
        } else {
          setState(previous => {
            if (previous?.scope !== scope || !previous.loading) return previous
            return previous.content === undefined ? undefined : { ...previous, loading: false }
          })
        }
        return
      }
      if (reason === 'open') setTreeFirst(false)
      if (automatic && metadata.version === current.metadata?.version && current.content !== undefined && !current.error) return
      if (metadata.kind === 'external' || metadata.kind === 'unsupported') {
        publish({ scope, target, metadata, visible: true, loading: false, error: { key: 'file.error.unsupported_content' } })
        return
      }
      if (!automatic && current.content === undefined) setState({ scope, target, metadata, visible: true, loading: true })
      const content = await getSessionFileContent(scope, { ...metadata, path: target.path }, signal)
      signal.throwIfAborted()
      publish({ scope, target, metadata, visible: true, loading: false, content })
    } catch (error) {
      if (!signal.aborted) {
        if (reason === 'open') setTreeFirst(false)
        const notice = fileError(error)
        if (invalidFilePath(notice)) metadata = undefined
        else if (reason === 'refresh' && current.content !== undefined && current.metadata
          && notice.key !== 'file.error.too_large' && notice.key !== 'file.error.unsupported_content') {
          publish({ scope, target, metadata: current.metadata, content: current.content, visible: true, loading: false, error: notice })
          return
        }
        publish({ scope, target, metadata, visible: true, loading: false, error: notice })
      }
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined
    }
  }, [act, restoreFocus, treeOpen])

  const switchScope = useEffectEvent((previous: FileScope | null) => {
    const transfer = promotion.current
    promotion.current = null
    if (scope && transfer?.from === previous && transfer.to === scope) {
      if (state) void load({ scope, target: state.target, visible: true, loading: true }, 'refresh')
      return
    }
    trigger.current = null
    setState(undefined)
    setTreeOpen(false)
    setTreeFirst(false)
    setExpanded(new Set())
  })
  const previousScope = useRef(scope)
  useLayoutEffect(() => {
    switchScope(previousScope.current)
    previousScope.current = scope
  }, [scope])

  const open = useCallback<OpenFile>((target, element) => {
    if (!scope) return
    actionRequest.current?.abort()
    if (!element.closest('[data-file-preview], [role=menu]')) trigger.current = element
    void load({ scope, target, visible: false, loading: true }, 'open')
  }, [load, scope])

  const refresh = () => {
    if (openSession) void load(openSession, 'refresh')
  }

  async function runAction(action: 'open' | 'reveal', path?: string) {
    const target = path === undefined ? openSession?.target : { path }
    if (!scope || !target) return
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    const controller = new AbortController()
    actionRequest.current = controller
    const { signal } = controller
    if (path === undefined) setState(current => current && { ...current, actionError: undefined })
    const name = (path === undefined ? openSession?.metadata?.name : undefined) ?? fileName(target.path)
    try { await act(scope, target, name, action, signal) }
    catch (error) {
      if (!signal.aborted) {
        const notice = fileError(error)
        if (path !== undefined) toast(noticeSummary(t, notice), { tone: 'error' })
        else setState(current => {
          if (current?.target !== target) return current
          if (notice.key === 'file.error.outside_workspace') {
            return { scope, target, visible: true, loading: false, error: notice }
          }
          return { ...current, actionError: notice }
        })
      }
    } finally {
      if (actionRequest.current === controller) actionRequest.current = undefined
    }
  }

  const refreshVersion = useEffectEvent(() => {
    if (!openSession?.visible) return
    if (openSession.metadata?.kind === 'markdown') setImageRevision(revision => revision + 1)
    void load(openSession, 'version')
  })
  const batch = running?.kind === 'task' && running.phase === 'tools' ? running.assistantMessageId : undefined
  useEffect(() => {
    if (lastBatch.current && lastBatch.current !== batch) refreshVersion()
    lastBatch.current = batch
  }, [batch, scope])

  const file = openSession?.visible ? openSession : undefined
  return {
    file, split, setSplit, treeVisible: treeOpen && (split || treeFirst || !file),
    imageRevision, open, close, restoreFocus, refresh, runAction, promote,
    treeOpen, treeFirst, directories, expanded,
    showTree(element: HTMLElement) {
      if (!element.closest('[data-file-preview]')) trigger.current = element
      setTreeOpen(true)
      setTreeFirst(true)
    },
    hideTree() {
      setTreeFirst(false)
      if (openSession) setTreeOpen(false)
      else close()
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
