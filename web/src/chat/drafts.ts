import { useCallback, useRef, useState } from 'react'
import type { Notice } from '../i18n/messages'
import { isPermissionMode, type PermissionMode, type StartSessionRequest, type SubmitMessageRequest } from '@agent-learning/server/protocol'

export const recentSessionKey = 'agent-learning:recent-session'
export const recentWorkspaceKey = 'agent-learning:recent-workspace'
export const newSessionDraft = 'new-session'
const draftPermissionKey = 'agent-learning:draft-permission'

export function readDraftPermission(): PermissionMode | null {
  try {
    const value = sessionStorage.getItem(draftPermissionKey)
    if (isPermissionMode(value)) return value
  } catch { /* In-memory state remains usable. */ }
  return null
}

export function writeDraftPermission(value: PermissionMode | null) {
  try {
    if (value) sessionStorage.setItem(draftPermissionKey, value)
    else sessionStorage.removeItem(draftPermissionKey)
  } catch { /* In-memory state remains usable. */ }
}

const extensionDraftKey = (workspaceId: string) => `agent-learning:extension-draft:${workspaceId}`

export function readExtensionDraft(workspaceId: string) {
  try { return sessionStorage.getItem(extensionDraftKey(workspaceId)) ?? undefined }
  catch { return undefined }
}

export function writeExtensionDraft(workspaceId: string, id?: string) {
  try {
    if (id) sessionStorage.setItem(extensionDraftKey(workspaceId), id)
    else sessionStorage.removeItem(extensionDraftKey(workspaceId))
  } catch { /* The current page retains the draft identifier. */ }
}

const firstSendKey = 'agent-learning:first-send'
type FirstSendSource = 'schedule'
export type ScheduleCreationDraft = { prompt: string; timing: { kind: 'daily' | 'weekdays' | 'weekly'; time: string; days: number[] } }
type StoredFirstSend = StartSessionRequest & { rawText?: string; source?: FirstSendSource; scheduleDraft?: ScheduleCreationDraft }
type StoredFirstSends = Partial<Record<'chat' | 'schedule', StoredFirstSend>>

function firstSend(value: unknown): StoredFirstSend | undefined {
  if (!value || typeof value !== 'object') return
  const { scheduleDraft, ...pending } = value as Partial<StoredFirstSend>
  if (typeof pending.workspaceId !== 'string' || typeof pending.clientMessageId !== 'string'
    || typeof pending.modelId !== 'string' || typeof pending.text !== 'string'
    || pending.rawText !== undefined && typeof pending.rawText !== 'string'
    || pending.draftSessionId !== undefined && typeof pending.draftSessionId !== 'string'
    || pending.permissionMode !== undefined && !isPermissionMode(pending.permissionMode)
    || pending.source !== undefined && pending.source !== 'schedule') return
  const timing = scheduleDraft?.timing
  const validScheduleDraft = pending.source === 'schedule' && typeof scheduleDraft?.prompt === 'string'
    && (timing?.kind === 'daily' || timing?.kind === 'weekdays' || timing?.kind === 'weekly')
    && typeof timing.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(timing.time)
    && Array.isArray(timing.days) && timing.days.every(day => Number.isInteger(day) && day >= 1 && day <= 7)
  return { ...pending, ...(validScheduleDraft && { scheduleDraft }) } as StoredFirstSend
}

function readFirstSends(): StoredFirstSends {
  try {
    const value = JSON.parse(sessionStorage.getItem(firstSendKey) ?? 'null')
    const legacy = firstSend(value)
    if (legacy) return { [legacy.source ?? 'chat']: legacy }
    const chat = firstSend(value?.chat)
    const schedule = firstSend(value?.schedule)
    return { chat: chat?.source === undefined ? chat : undefined, schedule: schedule?.source === 'schedule' ? schedule : undefined }
  } catch { /* Drafts still work within the page when storage is unavailable. */ }
  return {}
}

export function readFirstSend(source?: FirstSendSource) {
  return readFirstSends()[source ?? 'chat']
}

export function writeFirstSend(input: StartSessionRequest | null, source?: FirstSendSource, scheduleDraft?: ScheduleCreationDraft, rawText?: string) {
  try {
    const sends = readFirstSends()
    sends[source ?? 'chat'] = input ? { ...input, source, scheduleDraft, rawText } : undefined
    if (sends.chat || sends.schedule) sessionStorage.setItem(firstSendKey, JSON.stringify(sends))
    else sessionStorage.removeItem(firstSendKey)
  } catch { /* The current page retains the request for retries. */ }
}
type PlanDraft = { id: string; permissionMode: PermissionMode }
const planDraftKey = (workspaceId: string) => `agent-learning:plan-draft:${workspaceId}`

export function readPlanDraft(workspaceId: string): PlanDraft | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(planDraftKey(workspaceId)) ?? 'null')
    if (typeof value?.id === 'string' && isPermissionMode(value.permissionMode)) return value
  } catch { /* The active page still retains the created session. */ }
}

export function writePlanDraft(workspaceId: string, draft?: PlanDraft) {
  try {
    if (draft) sessionStorage.setItem(planDraftKey(workspaceId), JSON.stringify(draft))
    else sessionStorage.removeItem(planDraftKey(workspaceId))
  } catch { /* The active page still retains the created session. */ }
}

export type StoredPendingSend = {
  input: SubmitMessageRequest
  text: string
  plain?: true
  ownsDraft?: true
  edited?: true
  failed?: true
  quote?: string
  afterMessageId?: string
}
const sourceSendsKey = 'agent-learning:source-sends'

export function readPendingSends(): StoredPendingSend[] {
  try {
    const value = JSON.parse(sessionStorage.getItem(sourceSendsKey) ?? 'null')
    if (Array.isArray(value)) return value.filter(item => {
      const input = item?.input
      return typeof item?.text === 'string' && typeof input?.sessionId === 'string'
        && typeof input.clientMessageId === 'string' && typeof input.modelId === 'string' && typeof input.text === 'string'
        && (item.plain === undefined || item.plain === true)
        && (item.ownsDraft === undefined || item.ownsDraft === true)
        && (item.failed === undefined || item.failed === true)
        && (item.quote === undefined || typeof item.quote === 'string')
    })
  } catch { /* The active page retains requests if per-tab storage is unavailable. */ }
  return []
}

export function writePendingSends(requests: Iterable<StoredPendingSend>) {
  try {
    const entries = Array.from(requests, ({ input, text, plain, ownsDraft, edited, failed, quote, afterMessageId }) =>
      ({ input, text, plain, ownsDraft, edited, failed, quote, afterMessageId }))
    if (entries.length) sessionStorage.setItem(sourceSendsKey, JSON.stringify(entries))
    else sessionStorage.removeItem(sourceSendsKey)
    return true
  } catch { return false }
}

const saveNoticesKey = 'agent-learning:save-notices'

export function readSaveNotices() {
  const notices = new Map<string | null, Notice>()
  try {
    const entries = JSON.parse(sessionStorage.getItem(saveNoticesKey) ?? 'null')
    if (Array.isArray(entries)) for (const entry of entries) {
      if (!Array.isArray(entry)) continue
      const [sessionId, detail] = entry
      if ((sessionId === null || typeof sessionId === 'string') && (detail === null || typeof detail === 'string')) {
        notices.set(sessionId, { key: 'request.saveFailed', detail: detail ?? undefined })
      }
    }
  } catch { /* The active page can still show new save failures. */ }
  return notices
}

export function writeSaveNotices(notices: ReadonlyMap<string | null, Notice>) {
  try {
    if (notices.size) sessionStorage.setItem(saveNoticesKey, JSON.stringify(Array.from(notices, ([id, notice]) => [id, notice.detail ?? null])))
    else sessionStorage.removeItem(saveNoticesKey)
  } catch { /* The active page retains its notices. */ }
}

export const draftKey = (sessionId: string) => `agent-learning:draft:${sessionId}`

const tabDraftKey = (sessionId: string) => `agent-learning:tab-draft:${sessionId}`
type Draft = { text: string; revision: number; lastStored?: string | null; unsaved?: boolean; tabLocal?: boolean }

function readTabDraft(sessionId: string): string | null {
  try { return sessionStorage.getItem(tabDraftKey(sessionId)) }
  catch { return null }
}

export function useDrafts() {
  const entries = useRef(new Map<string, Draft>())
  const [storageUnavailable, setStorageUnavailable] = useState(false)
  const [draft, setDraft] = useState({ text: '' })

  const read = useCallback((key: string) => {
    try { return localStorage.getItem(key) }
    catch { setStorageUnavailable(true); return undefined }
  }, [])

  const write = useCallback((key: string, text: string | null) => {
    try {
      if (text === null) localStorage.removeItem(key)
      else localStorage.setItem(key, text)
      return true
    } catch { setStorageUnavailable(true); return false }
  }, [])

  const load = useCallback((sessionId: string | null) => {
    if (!sessionId) { setDraft({ text: '' }); return }
    const entry = entries.current.get(sessionId)
    const tabDraft = entry?.tabLocal ? entry.text : readTabDraft(sessionId)
    const persisted = tabDraft !== null || entry?.unsaved ? undefined : read(draftKey(sessionId))
    const text = tabDraft ?? (persisted === undefined ? entry?.text : persisted) ?? ''
    entries.current.set(sessionId, {
      text,
      revision: (entry?.revision ?? 0) + Number(!!entry && text !== entry.text),
      lastStored: persisted === undefined ? entry?.lastStored : persisted,
      unsaved: entry?.unsaved, tabLocal: tabDraft !== null,
    })
    setDraft({ text })
  }, [read])

  const save = useCallback((sessionId: string, text: string) => {
    const previous = entries.current.get(sessionId)
    if (previous?.text === text) return
    const value = text || null
    if (previous?.tabLocal) {
      try { sessionStorage.setItem(tabDraftKey(sessionId), text) }
      catch { setStorageUnavailable(true) }
      entries.current.set(sessionId, { ...previous, text, revision: previous.revision + 1 })
      return
    }
    const unsaved = !write(draftKey(sessionId), value)
    entries.current.set(sessionId, {
      text, revision: (previous?.revision ?? 0) + 1,
      lastStored: unsaved ? previous?.lastStored : value, unsaved,
    })
  }, [write])

  const restore = useCallback((sessionId: string, text: string, clearedRevision: number, visible: boolean, keepInTab = false) => {
    const entry = entries.current.get(sessionId)
    if (entry?.revision !== clearedRevision || entry.text) return false
    const persisted = read(draftKey(sessionId))
    if (!entry.tabLocal && persisted && persisted !== entry.lastStored) {
      if (!keepInTab) return false
      entries.current.set(sessionId, { ...entry, tabLocal: true })
    }
    save(sessionId, text)
    if (visible) setDraft({ text })
    return true
  }, [read, save])

  const clearSent = useCallback((sessionId: string, text: string, revision: number) => {
    const entry = entries.current.get(sessionId)
    if (entry?.revision !== revision || entry.text !== text) return false
    const persisted = read(draftKey(sessionId))
    if (!entry.tabLocal && persisted && persisted !== entry.lastStored) return false
    save(sessionId, '')
    return true
  }, [read, save])
  const revision = useCallback((sessionId: string) => entries.current.get(sessionId)?.revision ?? 0, [])
  const currentText = useCallback((key: string) => entries.current.get(key)?.text ?? '', [])
  const isStored = useCallback((sessionId: string, text: string) => {
    return (entries.current.get(sessionId)?.tabLocal ? readTabDraft(sessionId) : read(draftKey(sessionId))) === text
  }, [read])
  return { draft, currentText, storageUnavailable, load, save, restore, read, write, revision, clearSent, isStored }
}
