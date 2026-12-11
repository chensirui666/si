import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { useTranslation } from 'react-i18next'
import type { RunningState, SessionFileMetadata } from '@agent-learning/server/protocol'
import { useToast } from '../components/ui/feedback'
import { noticeSummary, RequestError, type Notice } from '../i18n/messages'
import { actOnSessionFile, getSessionFileContent, getSessionFileMetadata, sessionFileUrl } from './client'
import { fileName, type FileTarget, type OpenFile } from './deliverables'

export type FilePreviewState = {
  sessionId: string
  target: FileTarget
  visible: boolean
  loading: boolean
  metadata?: SessionFileMetadata
  content?: string | Blob
  error?: Notice
  actionError?: Notice
}

const fileError = (error: unknown): Notice => error instanceof RequestError ? error.notice : { key: 'file.error.request_failed' }

function download(sessionId: string, path: string) {
  const link = document.createElement('a')
  link.href = sessionFileUrl(sessionId, 'download', path)
  link.download = fileName(path)
  link.click()
}

export function useFilePreview(sessionId: string | null, running: RunningState | undefined) {
  const { t } = useTranslation()
  const toast = useToast()
  const [state, setState] = useState<FilePreviewState>()
  const [imageRevision, setImageRevision] = useState(0)
  const trigger = useRef<HTMLElement | null>(null)
  const request = useRef<AbortController | undefined>(undefined)
  const versionRequest = useRef<AbortController | undefined>(undefined)
  const actionRequest = useRef<AbortController | undefined>(undefined)
  const openSession = state?.sessionId === sessionId ? state : undefined
  const lastBatch = useRef<string | undefined>(undefined)

  const restoreFocus = useCallback(() => {
    if (trigger.current?.isConnected) trigger.current.focus({ preventScroll: true })
  }, [])

  const close = useCallback((focus = restoreFocus) => {
    request.current?.abort()
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    setState(undefined)
    requestAnimationFrame(focus)
  }, [restoreFocus])

  useLayoutEffect(() => () => {
    request.current?.abort()
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    trigger.current = null
    lastBatch.current = undefined
  }, [sessionId])

  useEffect(() => {
    setState(current => current?.sessionId === sessionId ? current : undefined)
  }, [sessionId])

  const act = useCallback(async (session: string, target: FileTarget, name: string, action: 'open' | 'reveal', signal: AbortSignal) => {
    const result = await actOnSessionFile(session, action, target.path, signal)
    signal.throwIfAborted()
    if (result.status === 'download') {
      download(session, target.path)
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
    const { sessionId: session, target } = current
    const publish = (next: FilePreviewState) =>
      setState(previous => automatic && previous?.target !== target ? previous : next)
    if (!automatic) setState(previous => ({
      ...current, loading: true, error: undefined, actionError: undefined,
      visible: current.visible || previous?.sessionId === session && previous.visible,
    }))
    let metadata: SessionFileMetadata | undefined
    try {
      metadata = await getSessionFileMetadata(session, target.path, signal)
      signal.throwIfAborted()
      if (reason === 'open' && metadata.kind === 'external') {
        await act(session, target, metadata.name, 'open', signal)
        signal.throwIfAborted()
        setState(undefined)
        requestAnimationFrame(restoreFocus)
        return
      }
      if (automatic && metadata.version === current.metadata?.version && current.content !== undefined && !current.error) return
      if (metadata.kind === 'external' || metadata.kind === 'unsupported') {
        publish({ sessionId: session, target, metadata, visible: true, loading: false, error: { key: 'file.error.unsupported_content' } })
        return
      }
      if (!automatic) setState(previous => ({
        sessionId: session, target, metadata, visible: true, loading: true, content: previous?.metadata?.kind === metadata?.kind ? previous?.content : undefined,
      }))
      const content = await getSessionFileContent(session, { ...metadata, path: target.path }, signal)
      signal.throwIfAborted()
      publish({ sessionId: session, target, metadata, visible: true, loading: false, content })
    } catch (error) {
      if (!signal.aborted) {
        publish({ sessionId: session, target, metadata, visible: true, loading: false, error: fileError(error) })
      }
    } finally {
      if (activeRequest.current === controller) activeRequest.current = undefined
    }
  }, [act, restoreFocus])

  const open = useCallback<OpenFile>((target, element) => {
    if (!sessionId) return
    actionRequest.current?.abort()
    if (!element.closest('[data-file-preview]')) trigger.current = element
    void load({ sessionId, target, visible: false, loading: true }, 'open')
  }, [load, sessionId])

  const refresh = () => {
    if (openSession) void load(openSession, 'refresh')
  }

  async function runAction(action: 'open' | 'reveal', path?: string) {
    const target = path === undefined ? openSession?.target : { path }
    if (!sessionId || !target) return
    versionRequest.current?.abort()
    actionRequest.current?.abort()
    const controller = new AbortController()
    actionRequest.current = controller
    const { signal } = controller
    if (path === undefined) setState(current => current && { ...current, actionError: undefined })
    const name = (path === undefined ? openSession?.metadata?.name : undefined) ?? fileName(target.path)
    try { await act(sessionId, target, name, action, signal) }
    catch (error) {
      if (!signal.aborted) {
        const notice = fileError(error)
        if (path !== undefined) toast(noticeSummary(t, notice), { tone: 'error' })
        else setState(current => current?.target === target ? { ...current, actionError: notice } : current)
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
  }, [batch, sessionId])

  return {
    file: openSession?.visible ? openSession : undefined,
    imageRevision, open, close, restoreFocus, refresh, runAction,
  }
}

export type FilePreviewController = ReturnType<typeof useFilePreview>
