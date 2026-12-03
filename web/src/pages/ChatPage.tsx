import { useTranslation } from 'react-i18next'
import { errorNotice, NoticeText, noticeSummary, type Notice } from '../i18n/messages'
import { useCallback, useEffect, useEffectEvent, useRef, useState } from 'react'
import { AlarmClockIcon, CalendarClockIcon, ChevronDownIcon, FolderOpenIcon, FolderPlusIcon, HouseIcon, PlugIcon, PlusIcon, XIcon } from 'lucide-react'
import type { ModelDiscovery, ModelSelection } from '@agent-learning/model'
import type { AbortRequest, AbortResult, ExtensionNotice, PermissionMode, PluginView, ScheduleView, SessionSummary, StartSessionResult, StartSessionRequest, SubmitMessageResult, SubmitMessageRequest, WorkspaceView } from '@agent-learning/server/protocol'
import { SettingsButton, SettingsDialog } from '../components/SettingsDialog'
import { MessageInput } from '../components/MessageInput'
import { ChatFileDrop } from '../components/ChatFileDrop'
import { DraftAttachments } from '../components/MessageAttachments'
import { PlanReview } from '../components/PlanReview'
import { GoalBar } from '../components/GoalBar'
import { PluginsPage, PluginsSidebar, type PluginSelection } from './PluginsPage'
import { useAttachmentDrafts } from '../chat/attachment-drafts'
import { PermissionPicker } from '../components/PermissionPicker'
import { ModelPicker } from '../components/ModelPicker'
import { ContextMeter } from '../components/ContextMeter'
import { CompactionRecords } from '../components/CompactionRecords'
import { MessageQueue } from '../components/MessageQueue'
import { QuestionComposer } from '../components/QuestionComposer'
import { MessageList } from '../components/MessageList'
import { BackgroundTasks } from '../components/BackgroundTasks'
import { NewChatParticles } from '../components/NewChatParticles'
import { ScheduleActionDialog, ScheduleCreateDialog, ScheduleCreationFeedback, ScheduledTasks, ScheduledTasksReadFeedback, ScheduledTaskSidebar, useScheduleCatalog, type ScheduleDialogRequest } from '../components/ScheduledTasks'
import { getModels as queryModels, getWorkspaces as queryWorkspaces, pickWorkspace as chooseWorkspace, getSessions as querySessions, startSession as postFirstMessage, saveModelSelection, getDefaultPermission as queryDefaultPermission, saveDefaultPermission, saveSessionPermission, getWebSettings, getMcpServers, getPlugins, abortMessage as postAbort, submitMessage as postMessage, subscribe as subscribeToChat, createSession, stopSession, type StopSessionResult } from '../chat/client'
import { Button } from '../components/ui/button'
import { InlineFeedback, ToastProvider, useChatToast } from '../components/ui/feedback'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '../components/ui/select'
import { Sidebar, SidebarDismiss, SidebarProvider, SidebarTrigger, useSidebar } from '../components/ui/sidebar'
import { initialState, mergeSubmissions, settleSubmission, type Subscribe, type Subscription } from '../chat/state'
import { useChatScroll } from '../chat/scroll'
import type { LocalSubmission } from '../types'
import {
  newSessionDraft, recentSessionKey, recentWorkspaceKey, useDrafts,
  readDraftPermission, writeDraftPermission, readExtensionDraft, writeExtensionDraft,
  readFirstSend, writeFirstSend, readPlanDraft, writePlanDraft, readPendingSends, writePendingSends,
  readSaveNotices, writeSaveNotices, type StoredPendingSend, type ScheduleCreationDraft,
} from '../chat/drafts'

type Props = {
  subscribe?: Subscribe
  getDefaultPermission?: typeof queryDefaultPermission
  getModels?: () => Promise<ModelDiscovery>
  getSessions?: () => Promise<SessionSummary[]>
  startSession?: (input: StartSessionRequest) => Promise<StartSessionResult>
  pickWorkspace?: typeof chooseWorkspace
  getWorkspaces?: () => Promise<WorkspaceView>
  submitMessage?: (input: SubmitMessageRequest) => Promise<SubmitMessageResult>
  abortMessage?: (input: AbortRequest) => Promise<AbortResult>
}

type FirstSend = { input: StartSessionRequest; source?: 'schedule'; scheduleDraft?: ScheduleCreationDraft; revision: number; sending: boolean }
type FirstSendPhase = 'sending' | 'unconfirmed' | null
type SentDraft = {
  key: string; text: string; revision?: number; attachmentIds?: string[]; referenceSessionIds?: string[]
}
type PendingSend = SentDraft & StoredPendingSend & { pending: boolean; clearedRevision?: number; quoteToken?: symbol }

type StopState = { pending: true } | { pending: false; result: StopSessionResult } | { pending: false; error: Notice }

type AbortState = { runId: string; status: 'pending' | 'unconfirmed'; error?: Notice }

type MainSection = 'home' | 'scheduled' | 'plugins'
type WorkspacePicker = 'composer' | 'sidebar' | 'schedule'
type SettingsTarget = NonNullable<React.ComponentProps<typeof SettingsDialog>['initialTarget']>
type PageFeedback = { notice: Notice; tone?: 'error' | 'warning' | 'info'; action?: { label: Notice['key']; run: () => void } }

function SectionPicker({ section, onChange }: { section: MainSection; onChange(next: MainSection): void }) {
  const { t } = useTranslation()
  const { dismissOnMobile } = useSidebar()
  return <Select value={section} onValueChange={value => {
    onChange(value === 'scheduled' || value === 'plugins' ? value : 'home')
    dismissOnMobile()
  }}>
    <SelectTrigger className="sidebar-section" aria-label={t('sidebar.section')}><SelectValue /></SelectTrigger>
    <SelectContent>
      <SelectItem value="home">
        <span className="sidebar-section-value">
          <span className="sidebar-section-icon" aria-hidden="true"><HouseIcon /></span><span>{t('sidebar.home')}</span>
        </span>
      </SelectItem>
      <SelectItem value="scheduled">
        <span className="sidebar-section-value">
          <span className="sidebar-section-icon" data-tone="gold" aria-hidden="true"><CalendarClockIcon /></span><span>{t('schedule.title')}</span>
        </span>
      </SelectItem>
      <SelectItem value="plugins">
        <span className="sidebar-section-value">
          <span className="sidebar-section-icon" data-tone="teal" aria-hidden="true"><PlugIcon /></span><span>{t('plugins.title')}</span>
        </span>
      </SelectItem>
    </SelectContent>
  </Select>
}

function useServerView<T>(load: () => Promise<T>, failure: Notice['key']) {
  const [view, setView] = useState<T | null>(null)
  const [error, setError] = useState<Notice | null>(null)
  const version = useRef(0)
  const invalidate = useCallback(() => { version.current++ }, [])
  const apply = useCallback((value: T) => {
    invalidate()
    setView(value)
    setError(null)
  }, [invalidate])
  const refresh = useCallback(async ({ requireCurrent }: { requireCurrent?: boolean } = {}) => {
    const request = ++version.current
    try {
      const value = await load()
      if (request === version.current) apply(value)
      else if (requireCurrent) return
      return value
    } catch (error) {
      if (request !== version.current) return
      setError(errorNotice(failure, error))
    }
  }, [apply, failure, load])
  return { view, error, apply, refresh, invalidate, setView }
}

export function ChatPage(props: Props) {
  return <ToastProvider><ChatPageContent {...props} /></ToastProvider>
}

function ChatPageContent({ subscribe = subscribeToChat, getDefaultPermission = queryDefaultPermission, getModels = queryModels, getWorkspaces = queryWorkspaces, getSessions = querySessions, startSession = postFirstMessage, pickWorkspace: pickDirectory = chooseWorkspace, submitMessage = postMessage, abortMessage = postAbort }: Props) {
  const { t, i18n } = useTranslation()
  const { show: showToast, setChatAnchor, clearChat: clearChatToasts } = useChatToast()
  const [state, setState] = useState(initialState)
  const [section, setSection] = useState<MainSection>('home')
  const activeSection = useRef<MainSection>('home')
  const [pluginSelection, setPluginSelection] = useState<PluginSelection>({ kind: 'catalog' })
  const homeSessionId = useRef<string | null>(null)
  const [scheduleRevision, setScheduleRevision] = useState(0)
  const scheduleCatalog = useScheduleCatalog(scheduleRevision, section === 'scheduled')
  const [selectedScheduleId, setSelectedScheduleId] = useState<string>()
  const selectedSchedule = scheduleCatalog.view?.find(schedule => schedule.id === selectedScheduleId)
  const chatVisible = section === 'home' || (section === 'scheduled' && !!selectedSchedule)
  const [scheduleDialog, setScheduleDialog] = useState<ScheduleDialogRequest>()
  const [scheduleRun, setScheduleRun] = useState<{ schedule: ScheduleView; navigation: number; onStarted: () => void }>()
  const [scheduleRunError, setScheduleRunError] = useState<{ scheduleId: string; notice: Notice }>()
  const [scheduleCreateOpen, setScheduleCreateOpen] = useState(false)
  const [scheduleCreatedSession, setScheduleCreatedSession] = useState<string>()
  const scheduleCreateFocus = useRef<HTMLButtonElement>(null)
  const { sessionId } = state
  const [startAtBottom, setStartAtBottom] = useState(false)
  const { scrollRef, showToBottom, updatePosition, scrollToBottom } = useChatScroll(sessionId, state.snapshot !== null, startAtBottom)
  const stateRef = useRef(state)
  const [allSubmissions, setSubmissions] = useState<LocalSubmission[]>([])
  const submissionsRef = useRef(allSubmissions)
  const subscription = useRef<Subscription | null>(null)
  const [aborts, setAborts] = useState(new Map<string, AbortState>())
  const abortRef = useRef(aborts)
  const updateAbort = useCallback((sessionId: string, next: AbortState | null) => {
    const current = new Map(abortRef.current)
    if (next) current.set(sessionId, next)
    else current.delete(sessionId)
    abortRef.current = current
    setAborts(current)
  }, [])
  const timers = useRef(new Set<ReturnType<typeof setTimeout>>())
  const mounted = useRef(false)
  const [discovery, setDiscovery] = useState<ModelDiscovery | null>(null)
  const discoveryRef = useRef(discovery)
  const settingsDiscovery = useRef<ModelDiscovery | null>(null)
  const [selectionBusy, setSelectionBusy] = useState(false)
  const savingSelection = useRef(false)
  const [selectionError, setSelectionError] = useState<{ sessionId: string | null; message: Notice; expected?: ModelSelection }>()
  const [modelError, setModelError] = useState<Notice | null>(null)
  const requestVersion = useRef(0)
  const { view: workspaces, error: workspaceError, apply: applyWorkspaces, refresh: refreshWorkspaces, invalidate: invalidateWorkspaces } = useServerView(getWorkspaces, 'chat.workspaceReadFailed')
  const { view: webSettings, error: webSettingsError, apply: applyWebSettings, refresh: refreshWebSettings, invalidate: invalidateWebSettings } = useServerView(getWebSettings, 'chat.webSettingsReadFailed')
  const { view: mcpServers, error: mcpError, refresh: refreshMcpServers, invalidate: invalidateMcpServers, setView: setMcpServers } = useServerView(getMcpServers, 'mcp.readFailed')
  const { view: plugins, error: pluginError, refresh: refreshPluginCatalog, invalidate: invalidatePluginCatalog, setView: setPlugins } =
    useServerView(getPlugins, 'plugins.readFailed')
  const [skillRevision, setSkillRevision] = useState(0)
  const invalidateSkills = useCallback(() => setSkillRevision(revision => revision + 1), [])
  const applyPlugin = useCallback((next: PluginView) => {
    invalidatePluginCatalog()
    setPlugins(current => current?.some(plugin => plugin.id === next.id)
      ? current.map(plugin => plugin.id === next.id ? next : plugin)
      : [...(current ?? []), next])
  }, [invalidatePluginCatalog, setPlugins])
  const refreshPlugins = useCallback(() => {
    void refreshMcpServers()
    if (activeSection.current === 'plugins') void refreshPluginCatalog()
  }, [refreshMcpServers, refreshPluginCatalog])
  const { view: sessions, error: listError, refresh: refreshSessions, invalidate: invalidateSessions, setView: setSessions } = useServerView(getSessions, 'chat.sessionReadFailed')
  const refreshSessionDirectory = useCallback(() => {
    void refreshSessions()
    setScheduleRevision(value => value + 1)
  }, [refreshSessions])
  function refreshEditedSchedule(saved?: ScheduleView) {
    if (saved) scheduleCatalog.setView(current => current?.map(schedule => schedule.id === saved.id ? saved : schedule))
    refreshSessionDirectory()
  }
  const { view: defaultPermission, error: permissionReadError, refresh: refreshPermission, invalidate: invalidatePermission, setView: setDefaultPermissionView } =
    useServerView(getDefaultPermission, 'permission.readFailed')
  const [draftPermission, setDraftPermission] = useState(readDraftPermission)
  const [permissionError, setPermissionError] = useState<{ sessionId: string; notice: Notice; expected: PermissionMode }>()
  const savingSessionPermission = useRef(false)
  const [sessionPermissionBusy, setSessionPermissionBusy] = useState(false)
  const savingDefaultPermission = useRef(false)
  const [defaultPermissionBusy, setDefaultPermissionBusy] = useState(false)
  const [defaultPermissionError, setDefaultPermissionError] = useState<Notice>()
  const selected = useRef<string | null>(null)
  const initialized = useRef(false)
  const navigation = useRef(0)
  const opening = useRef(false)
  const [sessionError, setSessionError] = useState<Notice | null>(null)
  const [picking, setPicking] = useState(false)
  const pickingRef = useRef(false)
  const [draftWorkspaceId, setDraftWorkspaceId] = useState<string | null>(null)
  const firstSend = useRef<FirstSend | null>(null)
  const scheduleSend = useRef<FirstSend | null>(null)
  const extensionDrafts = useRef(new Map<string, string>())
  const showExtensionNotices = useCallback((id: string | null, notices: ExtensionNotice[], submissionId?: string) => {
    if (!notices.length || selected.current !== id || (id === null && activeSection.current !== 'home')) return
    const tone = notices.some(item => item.level === 'error') ? 'error' : notices.some(item => item.level === 'warning') ? 'warning' : 'info'
    showToast([...new Set(notices.map(item => item.message))].join('\n'), { scope: 'chat', tone, id: submissionId && `extension:${submissionId}` })
  }, [showToast])
  const [firstPhase, setFirstPhase] = useState<FirstSendPhase>(null)
  const [firstError, setFirstError] = useState<Notice | null>(null)
  const [scheduleFirstPhase, setScheduleFirstPhase] = useState<FirstSendPhase>(null)
  const [scheduleFirstError, setScheduleFirstError] = useState<Notice | null>(null)
  const [saveNotices, setSaveNotices] = useState(readSaveNotices)
  const saveNoticesRef = useRef(saveNotices)
  const updateSaveNotice = useCallback((id: string | null, notice?: Notice) => {
    if (!notice && !saveNoticesRef.current.has(id)) return
    const next = new Map(saveNoticesRef.current)
    if (notice) next.set(id, notice)
    else next.delete(id)
    saveNoticesRef.current = next
    writeSaveNotices(next)
    setSaveNotices(next)
  }, [])
  const [pickError, setPickError] = useState<{ origin: WorkspacePicker; notice: Notice }>()
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTarget, setSettingsTarget] = useState<SettingsTarget>()
  useEffect(() => { if (section === 'plugins') refreshPlugins() }, [section, refreshPlugins])
  const settingsButton = useRef<HTMLButtonElement>(null)
  const settingsReturnFocus = useRef<HTMLElement | null>(null)
  const sidebarButton = useRef<HTMLButtonElement>(null)
  const [workspacePickerOpen, setWorkspacePickerOpen] = useState(false)
  const modelPicker = useRef<HTMLButtonElement>(null)
  const editor = useRef<HTMLDivElement>(null)
  const [quotes, setQuotes] = useState<Record<string, string | symbol | undefined>>({})
  const attachmentDrafts = useAttachmentDrafts()
  const removeAttachments = attachmentDrafts.remove
  const uploadDraftIds = useRef(new Map<string, string>())
  const referenceDrafts = useRef(new Map<string, SessionSummary[]>())
  const [referenceView, setReferenceView] = useState(() => new Map(referenceDrafts.current))
  const pendingSends = useRef(new Map<string, PendingSend>())
  const [pendingStorageUnavailable, setPendingStorageUnavailable] = useState(false)
  const stopRequests = useRef(new Set<string>())
  const [stopStates, setStopStates] = useState<Record<string, StopState>>({})
  const [draftIssue, setDraftIssue] = useState<{ key: string; notice: Notice; control?: 'attachment' | 'reference' | 'plan' }>()
  const planCommand = useRef(false)
  const planDrafts = useRef(new Map<string, NonNullable<ReturnType<typeof readPlanDraft>>>())
  const [planBusy, setPlanBusy] = useState(false)
  const discuss = useRef<{ sessionId: string; planId: string } | undefined>(undefined)
  const pendingQuote = sessionId === null ? undefined : quotes[sessionId]
  const quote = typeof pendingQuote === 'string' ? pendingQuote : undefined
  const { draft, currentText, storageUnavailable, load: loadDraft, save: saveDraft, restore: restoreDraft, read: readStorage, write: writeStorage, revision: draftRevision, clearSent: clearSentDraft, isStored: isDraftStored } = useDrafts()
  const session = sessions?.find(item => item.id === sessionId)
  const workspace = workspaces?.workspaces.find(item => item.id === session?.workspaceId)
  const pendingSchedule = scheduleSend.current
  const pendingInput = firstSend.current?.input
  const draftWorkspace = workspaces?.workspaces.find(item => item.id === (pendingInput?.workspaceId ?? draftWorkspaceId))
  const isNew = sessionId === null
  const blockingWorkspaceError = (isNew ? draftWorkspace?.available : workspace?.available) ? null : workspaceError
  const submissions = allSubmissions.filter(item => item.sessionId === sessionId)
  const draftId = sessionId ?? newSessionDraft
  const attachments = attachmentDrafts.items(draftId)
  const references = referenceView.get(draftId) ?? []
  const [selectedQuestion, setSelectedQuestion] = useState<{ sessionId: string; batchId: string }>()
  const [hiddenQuestion, setHiddenQuestion] = useState<{ sessionId: string; batchId: string }>()
  const interaction = state.snapshot?.interaction
  const questionBatches = interaction?.questions ?? []
  const openedQuestion = questionBatches.find(batch => selectedQuestion?.sessionId === sessionId && selectedQuestion.batchId === batch.id)
    ?? questionBatches.find(batch => batch.status === 'waiting' && (hiddenQuestion?.sessionId !== sessionId || hiddenQuestion.batchId !== batch.id))
  const plan = state.snapshot?.plan
  const goal = state.snapshot?.goal
  const planId = plan?.state === 'review' ? plan.assistantMessageId : null
  const referenceWorkspace = isNew ? draftWorkspace?.id : workspace?.id
  const referenceSessions = sessions?.filter(item => item.id !== sessionId).sort((a, b) =>
    Number(b.workspaceId === referenceWorkspace) - Number(a.workspaceId === referenceWorkspace))

  const writeReferences = useCallback((key: string, next: SessionSummary[]) => {
    if (next.length) referenceDrafts.current.set(key, next)
    else referenceDrafts.current.delete(key)
    setReferenceView(new Map(referenceDrafts.current))
  }, [])

  const consumeSources = useCallback((sent: SentDraft) => {
    const { attachmentIds, referenceSessionIds } = sent
    if (attachmentIds?.length) removeAttachments(sent.key, item =>
      item.status === 'ready' && attachmentIds.includes(item.attachment.id))
    if (referenceSessionIds?.length) {
      const items = referenceDrafts.current.get(sent.key)
      if (items?.length) writeReferences(sent.key, items.filter(item => !referenceSessionIds.includes(item.id)))
    }
  }, [removeAttachments, writeReferences])

  const persistPendingSends = useCallback(() => {
    const saved = writePendingSends(pendingSends.current.values())
    setPendingStorageUnavailable(!saved)
    return saved
  }, [])

  const forgetPendingSend = useCallback((id: string) => {
    pendingSends.current.delete(id)
    persistPendingSends()
  }, [persistPendingSends])

  const clearSourceText = useCallback((sent: PendingSend) => {
    if (!sent.edited && clearSentDraft(sent.key, sent.text, sent.revision ?? draftRevision(sent.key)) && selected.current === sent.key) loadDraft(sent.key)
  }, [clearSentDraft, draftRevision, loadDraft])

  const settlePlainQuote = useCallback((sent: PendingSend, restore = false) => {
    if (!sent.quote) return
    const expected = sent.revision === undefined ? sent.quoteToken : sent.quote
    if (restore || expected !== undefined) {
      setQuotes(current => current[sent.key] === expected ? { ...current, [sent.key]: restore ? sent.quote : undefined } : current)
    }
  }, [])

  const settlePendingSend = useCallback((clientMessageId: string) => {
    const sent = pendingSends.current.get(clientMessageId)
    if (!sent) return
    forgetPendingSend(clientMessageId)
    if (sent.plain) {
      settlePlainQuote(sent)
      if (sent.revision !== undefined) clearSourceText(sent)
      return
    }
    consumeSources(sent)
    if (sent.quote) setQuotes(current => current[sent.key] === sent.quote ? { ...current, [sent.key]: undefined } : current)
    clearSourceText(sent)
  }, [clearSourceText, consumeSources, forgetPendingSend, settlePlainQuote])

  function draftUploadScope(workspaceId: string) {
    let draftSessionId = uploadDraftIds.current.get(workspaceId)
    const extensionId = extensionDrafts.current.get(workspaceId) ?? readExtensionDraft(workspaceId)
    if (!draftSessionId && extensionId && !sessions?.some(item => item.id === extensionId)) draftSessionId = extensionId
    draftSessionId ??= crypto.randomUUID()
    uploadDraftIds.current.set(workspaceId, draftSessionId)
    return { workspaceId, draftSessionId }
  }

  const addFiles = (isNew ? draftWorkspace?.available && !firstSend.current : workspace?.available) ? (files: File[]) => {
    if (selected.current !== sessionId || isNew && firstSend.current) return
    const scope = sessionId ? { sessionId } : draftWorkspace && draftUploadScope(draftWorkspace.id)
    if (!scope) return
    const notice = attachmentDrafts.add(draftId, scope, files)
    setDraftIssue(notice ? { key: draftId, notice, control: 'attachment' } : undefined)
  } : undefined

  function selectReference(item: SessionSummary) {
    const previous = referenceDrafts.current.get(draftId) ?? []
    if (previous.some(reference => reference.id === item.id)) return
    if (previous.length === 3) {
      setDraftIssue({ key: draftId, notice: { key: 'chat.referenceLimit' }, control: 'reference' })
      return
    }
    writeReferences(draftId, [...previous, item])
    setDraftIssue(undefined)
  }

  function syncConversation(id: string) {
    if (selected.current === id) subscription.current?.requestSnapshot?.()
  }

  useEffect(() => {
    const request = discuss.current
    if (request && state.connection === 'ready' && state.snapshot && request.sessionId === sessionId && request.planId !== planId) {
      discuss.current = undefined
      editor.current?.focus({ preventScroll: true })
    }
  }, [sessionId, planId, state.connection, state.snapshot])

  const openSession = useCallback((id: string | null, userSection?: MainSection, placement: 'top' | 'bottom' = 'top') => {
    initialized.current = true
    if (userSection) {
      navigation.current++
      if (activeSection.current !== userSection) clearChatToasts()
      activeSection.current = userSection
      setSection(userSection)
    }
    if (activeSection.current === 'home') homeSessionId.current = id
    setSessionError(null)
    setPermissionError(undefined)
    if (selected.current === id) {
      if (id && userSection && stateRef.current.error) subscription.current?.requestSnapshot?.()
      return
    }
    clearChatToasts()
    selected.current = id
    opening.current = id !== null
    loadDraft(id ?? newSessionDraft)
    for (const sent of pendingSends.current.values()) {
      if (sent.key === id && sent.ownsDraft && !sent.failed && !sent.edited && sent.clearedRevision === undefined && !currentText(id)) {
        sent.clearedRevision = draftRevision(id)
      }
    }
    setStartAtBottom(placement === 'bottom')
    stateRef.current = { ...stateRef.current, sessionId: id, snapshot: null }
    setState(stateRef.current)
    subscription.current?.setSession(id)
  }, [clearChatToasts, currentText, draftRevision, loadDraft])

  function openScheduledSession(schedule: ScheduleView) {
    setSelectedScheduleId(schedule.id)
    openSession(schedule.sessionId, 'scheduled')
  }

  function switchSection(next: MainSection) {
    if (next === activeSection.current) return
    if (next === 'home') openSession(homeSessionId.current, 'home')
    else if (next === 'scheduled') openSession(selectedSchedule?.sessionId ?? null, 'scheduled')
    else openSession(null, 'plugins')
  }

  useEffect(() => {
    setDraftWorkspaceId(readStorage(recentWorkspaceKey) ?? null)
    if (selected.current === null) loadDraft(newSessionDraft)
    const savedChat = readFirstSend()
    const savedSchedule = readFirstSend('schedule')
    if (savedChat) {
      const { source, scheduleDraft, ...input } = savedChat
      firstSend.current = { input, revision: draftRevision(newSessionDraft), sending: false }
      setFirstPhase('unconfirmed')
    }
    if (savedSchedule) {
      const { source, scheduleDraft, ...input } = savedSchedule
      scheduleSend.current = { input, source, scheduleDraft, revision: draftRevision(newSessionDraft), sending: false }
      setScheduleFirstPhase('unconfirmed')
      homeSessionId.current = savedChat ? null : readStorage(recentSessionKey) ?? null
      openSession(null, 'scheduled')
      setScheduleCreateOpen(true)
    }
  }, [draftRevision, loadDraft, openSession, readStorage])

  const saveCurrentDraft = useCallback((text: string) => {
    if (sessionId !== selected.current) return
    const key = sessionId ?? newSessionDraft
    if (pendingSends.current.size && currentText(key) !== text) {
      const sent = [...pendingSends.current.values()].find(item => item.key === key && !item.failed && (!item.plain || item.ownsDraft))
      if (sent && !sent.edited) {
        const clearingSubmittedDraft = sent.plain && text === '' && sent.clearedRevision === draftRevision(key) + 1
        if (!clearingSubmittedDraft) {
          sent.edited = true
          persistPendingSends()
        }
      }
    }
    saveDraft(key, text)
  }, [currentText, draftRevision, persistPendingSends, sessionId, saveDraft])

  function chooseDraftWorkspace(id: string) {
    navigation.current++
    if (draftWorkspace?.id !== id && attachmentDrafts.read(newSessionDraft).length) {
      attachmentDrafts.rebind(newSessionDraft, newSessionDraft, draftUploadScope(id))
    }
    setDraftWorkspaceId(id)
    writeStorage(recentWorkspaceKey, id)
    setFirstError(null)
  }

  function openNewSession(workspaceId?: string) {
    if (!draftPermission && !firstSend.current) {
      setDefaultPermissionView(null)
      void refreshPermission()
    }
    openSession(null, 'home')
    if (workspaceId) chooseDraftWorkspace(workspaceId)
  }

  const clearFirstSend = useCallback((source?: FirstSend['source']) => {
    writeFirstSend(null, source)
    if (source === 'schedule') {
      scheduleSend.current = null
      setScheduleFirstPhase(null)
      setScheduleFirstError(null)
    } else {
      firstSend.current = null
      setFirstPhase(null)
      setFirstError(null)
    }
  }, [])

  const finishFirstSend = useCallback((session: SessionSummary, source?: FirstSend['source']) => {
    const pending = source === 'schedule' ? scheduleSend.current : firstSend.current
    if (!pending || (pending.input.draftSessionId ?? pending.input.clientMessageId) !== session.id || pending.input.workspaceId !== session.workspaceId) return
    clearFirstSend(source)
    if (source === 'schedule') {
      setScheduleCreateOpen(false)
      if (scheduleCreateOpen) openSession(session.id, 'home')
      else setScheduleCreatedSession(session.id)
      return
    }
    extensionDrafts.current.delete(session.workspaceId)
    updateSaveNotice(null)
    uploadDraftIds.current.delete(session.workspaceId)
    writeExtensionDraft(session.workspaceId)
    consumeSources({ ...pending.input, key: newSessionDraft, revision: pending.revision })
    writeDraftPermission(null)
    setDraftPermission(null)
    setDefaultPermissionView(null)
    void refreshPermission()
    clearSentDraft(newSessionDraft, pending.input.text, pending.revision)
    if (homeSessionId.current === null) {
      if (activeSection.current === 'home') openSession(session.id)
      else homeSessionId.current = session.id
    }
  }, [clearFirstSend, clearSentDraft, consumeSources, openSession, refreshPermission, scheduleCreateOpen, setDefaultPermissionView, updateSaveNotice])

  function attemptFirstSend(pending: FirstSend) {
    if (pending.sending || stateRef.current.connection !== 'ready') return
    const isSchedule = pending.source === 'schedule'
    const pendingRef = isSchedule ? scheduleSend : firstSend
    const setPhase = isSchedule ? setScheduleFirstPhase : setFirstPhase
    const setError = isSchedule ? setScheduleFirstError : setFirstError
    const retrying = (isSchedule ? scheduleFirstPhase : firstPhase) === 'unconfirmed'
    pending.sending = true
    setPhase('sending')
    setError(null)
    void Promise.resolve().then(() => startSession(pending.input)).then(result => {
      if (!mounted.current || pendingRef.current !== pending) return
      if ('kind' in result) {
        clearFirstSend(pending.source)
        if (isSchedule) {
          setError({ key: 'schedule.notSent' })
          return
        }
        const { workspaceId, text } = pending.input
        extensionDrafts.current.set(workspaceId, result.draftSessionId)
        writeExtensionDraft(workspaceId, result.draftSessionId)
        if (clearSentDraft(newSessionDraft, text, pending.revision) && selected.current === null) loadDraft(newSessionDraft)
        showExtensionNotices(null, result.notices, pending.input.clientMessageId)
        return
      }
      const created = result.session
      invalidateSessions()
      setSessions(previous => previous?.some(item => item.id === created.id) ? previous : [...previous ?? [], created])
      finishFirstSend(created, pending.source)
      void refreshSessions()
    }, error => {
      if (!mounted.current || pendingRef.current !== pending) return
      pending.sending = false
      const status = error?.status
      const authorizationRejected = status === 401 || status === 403
      const saveRejected = error?.code === 'save_rejected'
      const rejected = saveRejected || typeof status === 'number' && status >= 400 && status < 500
      if (rejected && !(retrying && authorizationRejected)) {
        clearFirstSend(pending.source)
        const text = errorNotice(saveRejected ? 'request.saveFailed' : 'chat.firstRejected', error)
        if (saveRejected && !isSchedule) updateSaveNotice(null, text)
        else setError(text)
        if (error?.code === 'model_selection_changed') {
          if (!isSchedule) receiveModels(null)
          void refreshModels()
        }
        void refreshWorkspaces()
        if (pending.input.draftSessionId) void refreshSessions()
      } else {
        setPhase('unconfirmed')
        setError(errorNotice('chat.firstUnconfirmed', error))
        void refreshSessions()
      }
    })
  }

  async function pickWorkspace(origin: WorkspacePicker) {
    if (pickingRef.current || !workspaces) return
    const request = navigation.current
    pickingRef.current = true
    setPicking(true)
    setPickError(undefined)
    try {
      const result = await pickDirectory()
      if (!mounted.current || result.cancelled) return
      applyWorkspaces(result.view)
      void refreshWorkspaces()
      if (origin !== 'schedule' && selected.current === null && !firstSend.current && request === navigation.current) chooseDraftWorkspace(result.workspaceId)
      return result.workspaceId
    } catch (error) {
      if (mounted.current && (origin === 'sidebar' || request === navigation.current)) {
        setPickError({ origin, notice: errorNotice('chat.workspacePickFailed', error) })
      }
    } finally {
      pickingRef.current = false
      if (mounted.current) setPicking(false)
    }
  }

  const updateSubmissions = useCallback((next: LocalSubmission[]) => {
    const { sessionId, snapshot } = stateRef.current
    const current = next.filter(item => item.sessionId === sessionId)
    const merged = mergeSubmissions(snapshot?.messages ?? [], current, snapshot?.compactions, snapshot?.interaction, snapshot?.seq)
    const unresolved = [...next.filter(item => item.sessionId !== sessionId), ...merged.filter((item): item is LocalSubmission => 'state' in item)]
    submissionsRef.current = unresolved
    setSubmissions(unresolved)
  }, [])
  useEffect(() => {
    const restored: LocalSubmission[] = []
    for (const saved of readPendingSends()) {
      const { input, afterMessageId } = saved
      if (pendingSends.current.has(input.clientMessageId)) continue
      pendingSends.current.set(input.clientMessageId, { ...saved, key: input.sessionId, pending: false,
        attachmentIds: input.attachmentIds, referenceSessionIds: input.referenceSessionIds })
      restored.push({ ...input, afterMessageId, state: saved.failed ? 'failed' : 'unconfirmed', kind: input.text.trim() === '/compact' ? 'compaction' : 'message' })
    }
    if (restored.length) updateSubmissions([...submissionsRef.current, ...restored])
  }, [updateSubmissions])

  const invalidateModels = useCallback(() => { requestVersion.current++ }, [])
  const receiveModels = useCallback((result: ModelDiscovery | null) => {
    discoveryRef.current = result
    if (result) settingsDiscovery.current = result
    setDiscovery(result)
  }, [])
  const refreshModels = useCallback(async () => {
    const version = ++requestVersion.current
    try {
      const result = await getModels()
      if (version !== requestVersion.current) return
      receiveModels(result)
      setModelError(null)
    } catch (error) {
      if (version !== requestVersion.current) return
      receiveModels(null)
      setModelError(errorNotice('model.loadFailed', error))
    }
  }, [getModels, receiveModels])
  const applyModels = useCallback((result: ModelDiscovery) => {
    invalidateModels()
    receiveModels(result)
    setModelError(null)
    void refreshModels()
  }, [invalidateModels, receiveModels, refreshModels])
  useEffect(() => {
    mounted.current = true
    void refreshModels()
    void refreshWorkspaces()
    void refreshWebSettings()
    void refreshSessions()
    void refreshPermission()
    let needsRefresh = true
    let extensionBatch: { id: string; navigation: number; notices: ExtensionNotice[] } | undefined
    let extensionTimer: ReturnType<typeof setTimeout> | undefined
    const stop = subscribe(next => {
      if (next.sessionId !== selected.current) return
      if (next.connection === 'disconnected' || next.connection === 'connecting') needsRefresh = true
      if (next.connection === 'ready' && needsRefresh) {
        needsRefresh = false
        void refreshModels()
        void refreshWorkspaces()
        void refreshWebSettings()
        refreshPlugins()
        invalidateSkills()
        refreshSessionDirectory()
        void refreshPermission()
      }
      if (next.connection === 'ready' && next.sessionId) {
        if (next.snapshot) {
          setSessionError(null)
          setPermissionError(current => current?.sessionId === next.sessionId && current.expected === next.snapshot?.permissionMode ? undefined : current)
          const { messages, compactions } = next.snapshot
          if (submissionsRef.current.some(local => local.sessionId === next.sessionId && local.state !== 'failed'
            && (messages.some(message => message.clientMessageId === local.clientMessageId)
              || compactions.some(record => record.clientMessageId === local.clientMessageId)))) updateSaveNotice(next.sessionId)
          const pendingAbort = abortRef.current.get(next.sessionId)
          if (pendingAbort && next.snapshot.running?.runId !== pendingAbort.runId) updateAbort(next.sessionId, null)
          if (opening.current) {
            opening.current = false
            writeStorage(recentSessionKey, next.sessionId)
          }
        } else if (next.error) {
          setSessionError({ key: 'chat.sessionReadFailed', detail: next.error })
          void refreshSessions()
        }
      }
      stateRef.current = next
      if (pendingSends.current.size) {
        const interaction = next.snapshot?.interaction
        for (const message of [...next.snapshot?.messages ?? [], ...interaction?.queue.items ?? [], ...interaction?.steering ?? []]) {
          if (message.clientMessageId) settlePendingSend(message.clientMessageId)
        }
        for (const record of next.snapshot?.compactions ?? []) {
          if (record.clientMessageId) settlePendingSend(record.clientMessageId)
        }
      }
      updateSubmissions(submissionsRef.current)
      setState(next)
    }, refreshModels, refreshWorkspaces, refreshWebSettings, refreshSessionDirectory, refreshPermission,
    (notice, id) => {
      if (extensionBatch?.id === id && extensionBatch.navigation === navigation.current) {
        extensionBatch.notices.push(notice)
        return
      }
      clearTimeout(extensionTimer)
      const batch = extensionBatch = { id, navigation: navigation.current, notices: [notice] }
      // Consecutive notifications from an extension can arrive as separate WebSocket frames.
      extensionTimer = setTimeout(() => {
        extensionBatch = undefined
        if (batch.navigation === navigation.current) showExtensionNotices(batch.id, batch.notices)
      }, 32)
    }, () => { refreshPlugins(); invalidateSkills() })
    subscription.current = stop
    stop.setSession(selected.current)
    return () => {
      mounted.current = false
      invalidateModels()
      invalidateWorkspaces()
      invalidateWebSettings()
      invalidateMcpServers()
      invalidatePluginCatalog()
      invalidateSessions()
      invalidatePermission()
      clearTimeout(extensionTimer)
      stop()
      subscription.current = null
      for (const timer of timers.current) clearTimeout(timer)
      timers.current.clear()
    }
  }, [subscribe, refreshModels, refreshWorkspaces, refreshWebSettings, refreshPlugins, invalidateSkills, refreshSessions, refreshSessionDirectory, invalidateModels, invalidateWorkspaces, invalidateWebSettings, invalidateMcpServers, invalidatePluginCatalog, invalidateSessions, refreshPermission, invalidatePermission, updateSubmissions, updateAbort, updateSaveNotice, writeStorage, showExtensionNotices, settlePendingSend])

  useEffect(() => {
    if (!sessions) return
    if (!initialized.current) {
      initialized.current = true
      const recent = readStorage(recentSessionKey)
      if (!recent) return
      if (sessions.some(item => item.id === recent)) {
        openSession(recent)
        return
      }
    } else if (!selected.current || sessions.some(item => item.id === selected.current)) return
    openSession(null)
    setSessionError({ key: 'chat.sessionUnavailable' })
  }, [sessions, openSession, readStorage])

  useEffect(() => {
    for (const pending of [firstSend.current, scheduleSend.current]) {
      if (!pending) continue
      const { input, source } = pending
      const id = input.draftSessionId ?? input.clientMessageId
      const sent = sessions?.find(item => item.id === id)
      if (!sent) continue
      const snapshot = state.connection === 'ready' && state.sessionId === id ? state.snapshot : null
      const confirmed = snapshot?.messages.some(message =>
        message.message.role === 'user' && message.clientMessageId === input.clientMessageId)
        || snapshot?.runs?.some(run => run.kind === 'task' && run.clientMessageId === input.clientMessageId)
      // A shared draft ID can be promoted by another tab's first message.
      if (id === input.clientMessageId || confirmed) finishFirstSend(sent, source)
    }
  }, [finishFirstSend, sessions, state.connection, state.sessionId, state.snapshot])

  useEffect(() => {
    if (selected.current === null && sessions && draftPermission === null && !firstSend.current && defaultPermission && !permissionReadError) {
      writeDraftPermission(defaultPermission)
      setDraftPermission(defaultPermission)
    }
  }, [sessions, isNew, draftPermission, defaultPermission, permissionReadError])

  function changeDraftPermission(mode: PermissionMode) {
    if (firstSend.current || selected.current !== null) return
    writeDraftPermission(mode)
    setDraftPermission(mode)
  }

  async function changeSessionPermission(id: string, mode: PermissionMode) {
    if (savingSessionPermission.current || selected.current !== id || stateRef.current.connection !== 'ready') return
    savingSessionPermission.current = true
    setSessionPermissionBusy(true)
    setPermissionError(undefined)
    try {
      await saveSessionPermission(id, mode)
    } catch (error) {
      if (mounted.current && selected.current === id) {
        if (stateRef.current.snapshot?.permissionMode !== mode) {
          setPermissionError({ sessionId: id, notice: errorNotice('permission.saveFailed', error), expected: mode })
        }
        subscription.current?.requestSnapshot?.()
      }
    } finally {
      savingSessionPermission.current = false
      if (mounted.current) setSessionPermissionBusy(false)
    }
  }

  async function changeDefaultPermission(mode: PermissionMode) {
    if (savingDefaultPermission.current) return
    savingDefaultPermission.current = true
    setDefaultPermissionBusy(true)
    setDefaultPermissionError(undefined)
    try {
      await saveDefaultPermission(mode)
      await refreshPermission()
    } catch (error) {
      const confirmed = await refreshPermission()
      if (mounted.current && confirmed !== mode) setDefaultPermissionError(errorNotice('permission.saveFailed', error))
    } finally {
      savingDefaultPermission.current = false
      if (mounted.current) setDefaultPermissionBusy(false)
    }
  }

  const selection = state.snapshot?.modelSelection ?? discovery?.defaultSelection
  const selectedModel = discovery?.models.find(model => model.id === selection?.modelId && model.provider === selection.provider)
  const hasModel = (choice = selection) => !savingSelection.current && !!choice && discoveryRef.current?.models.some(model =>
    model.id === choice.modelId && model.provider === choice.provider
    && (model.reasoningEfforts ? model.reasoningEfforts.some(level => level === choice.reasoningEffort) : choice.reasoningEffort === undefined))
  const expected = selectionError?.expected
  const selectionConfirmed = expected && expected.provider === selection?.provider && expected.modelId === selection?.modelId
    && expected?.reasoningEffort === selection?.reasoningEffort
  useEffect(() => {
    if (expected && selectionConfirmed && selectionError?.sessionId === sessionId) setSelectionError(undefined)
  }, [expected, selectionConfirmed, selectionError?.sessionId, sessionId])

  async function selectModel(next: ModelSelection) {
    if (savingSelection.current || stateRef.current.connection !== 'ready' || selected.current !== sessionId
      || (sessionId ? !stateRef.current.snapshot : !!firstSend.current)) return
    if (next.provider === selection?.provider && next.modelId === selection.modelId && next.reasoningEffort === selection.reasoningEffort) return
    savingSelection.current = true
    setSelectionBusy(true)
    setSelectionError(undefined)
    try {
      await saveModelSelection({ ...next, ...(sessionId && { sessionId }) })
    } catch (error) {
      if (mounted.current) setSelectionError({ sessionId, message: errorNotice('model.selectionUnconfirmed', error), expected: next })
    } finally {
      if (mounted.current) {
        if (sessionId && selected.current === sessionId) subscription.current?.requestSnapshot?.()
        await refreshModels()
      }
      savingSelection.current = false
      if (mounted.current) setSelectionBusy(false)
    }
  }
  const canStart = () => selected.current === null && draftWorkspace?.available && !pickingRef.current
    && stateRef.current.connection === 'ready' && hasModel() && draftPermission !== null && !firstSend.current && !planCommand.current
  const canSubmit = (allowRunning = false) => {
    const { snapshot } = stateRef.current
    if (!sessionId || sessionId !== selected.current || !workspace?.available
      || stateRef.current.sessionId !== sessionId || stateRef.current.connection !== 'ready' || !snapshot
      || !hasModel() || stopRequests.current.has(sessionId) || savingSessionPermission.current || planCommand.current || snapshot.plan?.state === 'review'
      || openedQuestion || !allowRunning && snapshot.running) return false
    const stopping = abortRef.current.get(sessionId)
    return !(stopping?.status === 'pending' && stopping.runId === snapshot.running?.runId)
      && !submissionsRef.current.some(local => local.sessionId === sessionId && local.state !== 'failed'
        && local.accepted?.kind !== 'queued' && local.accepted?.kind !== 'steering')
  }

  function queueFirstSend(input: StartSessionRequest, source?: FirstSend['source'], scheduleDraft?: ScheduleCreationDraft) {
    const pending = { input, source, scheduleDraft, revision: draftRevision(newSessionDraft), sending: false }
    if (source === 'schedule') scheduleSend.current = pending
    else firstSend.current = pending
    writeFirstSend(input, source, scheduleDraft)
    attemptFirstSend(pending)
  }

  function openScheduleCreate(trigger: HTMLButtonElement) {
    if (scheduleSend.current?.sending) return
    if (!scheduleSend.current) setScheduleFirstError(null)
    setPickError(undefined)
    scheduleCreateFocus.current = trigger
    setScheduleCreateOpen(true)
    void refreshPermission()
  }

  function createScheduleConversation(workspaceId: string, text: string, draft: ScheduleCreationDraft) {
    const choice = discoveryRef.current?.defaultSelection
    if (!choice || !hasModel(choice) || scheduleSend.current || planCommand.current || pickingRef.current
      || stateRef.current.connection !== 'ready' || defaultPermission !== 'normal'
      || workspaceError || !workspaces?.workspaces.some(item => item.id === workspaceId && item.available)) return
    setScheduleCreatedSession(undefined)
    queueFirstSend({ ...choice, workspaceId, clientMessageId: crypto.randomUUID(), text, permissionMode: defaultPermission }, 'schedule', draft)
  }

  async function activatePlan(draftText: string) {
    if (!selection || !(sessionId === null ? canStart() : canSubmit())) return
    const originalId = sessionId
    const workspaceId = originalId ? workspace?.id : draftWorkspace?.id
    let saved = workspaceId ? planDrafts.current.get(workspaceId) ?? readPlanDraft(workspaceId) : undefined
    let targetId = sessionId ?? saved?.id
    const revision = draftRevision(draftId)
    const navigationVersion = navigation.current
    planCommand.current = true
    setPlanBusy(true)
    setDraftIssue(undefined)
    try {
      if (!originalId && workspaceId && draftPermission) {
        if (!targetId) {
          const created = await createSession(workspaceId, draftPermission)
          targetId = created.id
          saved = { id: targetId, permissionMode: draftPermission }
          planDrafts.current.set(workspaceId, saved)
          writePlanDraft(workspaceId, saved)
          if (!mounted.current) return
          invalidateSessions()
          setSessions(previous => previous?.some(item => item.id === created.id) ? previous : [...previous ?? [], created])
        } else if (saved?.permissionMode !== draftPermission) {
          await saveSessionPermission(targetId, draftPermission)
          saved = { id: targetId, permissionMode: draftPermission }
          planDrafts.current.set(workspaceId, saved)
          writePlanDraft(workspaceId, saved)
        }
        await saveModelSelection({ ...selection, sessionId: targetId })
      }
      if (!targetId) return
      await submitMessage({ ...selection, clientMessageId: crypto.randomUUID(), sessionId: targetId, text: '/plan' })
      if (workspaceId && saved?.id === targetId) {
        planDrafts.current.delete(workspaceId)
        writePlanDraft(workspaceId)
      }
      if (!mounted.current) return
      if (originalId) {
        if (clearSentDraft(draftId, draftText, revision) && selected.current === originalId) loadDraft(draftId)
        syncConversation(targetId)
      } else if (selected.current === null && navigation.current === navigationVersion) {
        if (!clearSentDraft(draftId, draftText, revision)) {
          saveDraft(targetId, currentText(draftId))
          saveDraft(draftId, '')
        }
        attachmentDrafts.rebind(draftId, targetId, { sessionId: targetId })
        writeReferences(targetId, referenceDrafts.current.get(draftId) ?? [])
        writeReferences(draftId, [])
        openSession(targetId)
      }
    } catch (error) {
      if (mounted.current) {
        setDraftIssue({ key: draftId, notice: errorNotice('plan.commandFailed', error), control: 'plan' })
        if (targetId) syncConversation(targetId)
      }
    } finally {
      planCommand.current = false
      if (mounted.current) setPlanBusy(false)
    }
  }

  async function exitPlan(commandDraft?: string) {
    if (!sessionId || !selection || selected.current !== sessionId || planCommand.current || stateRef.current.connection !== 'ready') return
    const revision = draftRevision(sessionId)
    planCommand.current = true
    setPlanBusy(true)
    setDraftIssue(undefined)
    try {
      await submitMessage({ ...selection, sessionId, clientMessageId: crypto.randomUUID(), text: '/plan off' })
      if (mounted.current && commandDraft !== undefined && clearSentDraft(sessionId, commandDraft, revision) && selected.current === sessionId) loadDraft(sessionId)
    } catch (error) {
      if (mounted.current) setDraftIssue({ key: sessionId, notice: errorNotice('plan.commandFailed', error), control: 'plan' })
    } finally {
      planCommand.current = false
      if (mounted.current) {
        setPlanBusy(false)
        syncConversation(sessionId)
      }
    }
  }

  async function sendSources(sent: PendingSend) {
    if (sent.pending) return
    const { input, key } = sent
    const id = input.clientMessageId
    const retry = submissionsRef.current.some(item => item.clientMessageId === id && item.state === 'unconfirmed')
    sent.pending = true
    updateSubmissions(settleSubmission(submissionsRef.current, id, { state: 'pending', errorMessage: undefined }))
    try {
      const result = await submitMessage(input)
      if (!mounted.current || !pendingSends.current.has(id)) return
      if (result.kind === 'handled') {
        forgetPendingSend(id)
        clearSourceText(sent)
        updateSubmissions(submissionsRef.current.filter(item => item.clientMessageId !== id))
        showExtensionNotices(key, result.notices, id)
      } else {
        updateSaveNotice(key)
        settlePendingSend(id)
        updateSubmissions(settleSubmission(submissionsRef.current, id, { accepted: result, state: 'pending' }))
      }
    } catch (cause) {
      if (!mounted.current || !pendingSends.current.has(id)) return
      const error = cause as { status?: number; code?: string } | null
      const selectionChanged = error?.code === 'model_selection_changed'
      const saveRejected = error?.code === 'save_rejected'
      const status = error?.status
      const rejected = saveRejected || selectionChanged || typeof status === 'number' && status >= 400 && status < 500
        && !(retry && (status === 401 || status === 403))
      if (rejected) {
        forgetPendingSend(id)
        const notice = errorNotice(saveRejected ? 'request.saveFailed' : selectionChanged ? 'model.selectionChanged' : 'chat.sendFailed', cause)
        if (saveRejected || selectionChanged) {
          updateSubmissions(submissionsRef.current.filter(item => item.clientMessageId !== id))
          if (saveRejected) updateSaveNotice(key, notice)
          else {
            setSelectionError({ sessionId: key, message: notice })
            void refreshModels()
          }
        } else if (status === 400 && Boolean(input.referenceSessionIds?.length) !== Boolean(input.attachmentIds?.length)) {
          updateSubmissions(submissionsRef.current.filter(item => item.clientMessageId !== id))
          setDraftIssue({ key, notice, control: input.referenceSessionIds?.length ? 'reference' : 'attachment' })
        } else updateSubmissions(settleSubmission(submissionsRef.current, id, { state: 'failed', errorMessage: notice }))
        if (status === 404) void refreshSessions()
        void refreshWorkspaces()
      } else updateSubmissions(settleSubmission(submissionsRef.current, id, { state: 'unconfirmed', errorMessage: errorNotice('chat.notConfirmed', cause) }))
      syncConversation(key)
    } finally {
      sent.pending = false
    }
  }

  function sendPlain(sent: PendingSend, retry = false) {
    const { input, text, clearedRevision, quote } = sent
    const { sessionId, clientMessageId: id } = input
    let request: Promise<SubmitMessageResult>
    try { request = submitMessage(input) }
    catch { return false }
    if (!retry && quote && sent.revision === undefined) {
      const token = sent.quoteToken = Symbol()
      setQuotes(current => current[sessionId] === quote ? { ...current, [sessionId]: token } : current)
    }
    const current = () => submissionsRef.current.find(item => item.clientMessageId === id)
    updateSubmissions(settleSubmission(submissionsRef.current, id, { state: 'pending', errorMessage: undefined }))
    let attempt = current()
    const timer = setTimeout(() => {
      timers.current.delete(timer)
      if (!mounted.current || !attempt || current() !== attempt) return
      updateSubmissions(settleSubmission(submissionsRef.current, id, { state: 'unconfirmed', errorMessage: { key: 'chat.receiptTimeout' } }))
      attempt = current()
      syncConversation(sessionId)
    }, 10_000)
    timers.current.add(timer)
    void request.then(accepted => {
      if (!mounted.current || !pendingSends.current.has(id)) return
      settlePendingSend(id)
      if (accepted.kind === 'handled') {
        updateSubmissions(submissionsRef.current.filter(item => item.clientMessageId !== id))
        showExtensionNotices(sessionId, accepted.notices, id)
        return
      }
      updateSaveNotice(sessionId)
      updateSubmissions(settleSubmission(submissionsRef.current, id, { accepted, state: 'pending', errorMessage: undefined }))
    }, error => {
      if (!mounted.current) return
      const local = current()
      if (!local || local !== attempt || local.accepted) return
      const saveRejected = error?.code === 'save_rejected'
      const selectionChanged = error?.code === 'model_selection_changed'
      const status = error?.status
      const rejected = saveRejected || selectionChanged || typeof status === 'number' && status >= 400 && status < 500
        && !(retry && (status === 401 || status === 403))
      const message = errorNotice(saveRejected ? 'request.saveFailed' : selectionChanged ? 'model.selectionChanged' : rejected ? 'chat.sendFailed' : 'chat.notConfirmed', error)
      const restored = rejected && !sent.edited && clearedRevision !== undefined && restoreDraft(sessionId, text, clearedRevision, selected.current === sessionId, selectionChanged)
      if (restored || rejected && sent.quoteToken) settlePlainQuote(sent, restored)
      if ((saveRejected || selectionChanged) && restored) {
        updateSubmissions(submissionsRef.current.filter(item => item.clientMessageId !== id))
      } else updateSubmissions(settleSubmission(submissionsRef.current, id, { state: rejected ? 'failed' : 'unconfirmed', errorMessage: selectionChanged || saveRejected ? undefined : message }))
      if (selectionChanged) {
        setSelectionError({ sessionId, message })
        syncConversation(sessionId)
      } else if (saveRejected) updateSaveNotice(sessionId, message)
      if (rejected) {
        if (isDraftStored(sessionId, text)) forgetPendingSend(id)
        else {
          sent.failed = true
          persistPendingSends()
        }
        void refreshWorkspaces()
        if (status === 404) void refreshSessions()
      } else syncConversation(sessionId)
    }).finally(() => {
      clearTimeout(timer)
      timers.current.delete(timer)
    })
    return true
  }

  const send = (text: string, fromSchedule = false, mode?: SubmitMessageRequest['mode']) => {
    const draftQuote = fromSchedule ? undefined : quote
    const control = text.trim() === '/compact' && !draftQuote
    const currentAttachments = control || fromSchedule ? [] : attachmentDrafts.read(draftId)
    if (currentAttachments.some(item => item.status !== 'ready') || !selection || !text.trim() && !currentAttachments.length) return false
    const readyAttachments = currentAttachments.filter(item => item.status === 'ready')
    const submittedAttachments = readyAttachments.map(item => item.attachment)
    const submittedReferences = control || fromSchedule ? [] : referenceDrafts.current.get(draftId) ?? []
    const attachmentIds = submittedAttachments.map(item => item.id)
    const referenceSessionIds = submittedReferences.map(item => item.id)
    if (referenceSessionIds.length && !text.trim()) return false
    const sources = {
      ...(attachmentIds.length && { attachmentIds }),
      ...(referenceSessionIds.length && { referenceSessionIds }),
    }
    const keepDraft = attachmentIds.length > 0 || referenceSessionIds.length > 0
    setDraftIssue(undefined)
    if (sessionId === null) {
      if (fromSchedule) return false
      if (!canStart() || !draftWorkspace || !draftPermission) return false
      if (text.trim() === '/compact') {
        setFirstError({ key: 'chat.compactNeedsHistory' })
        return false
      }
      const existingDraft = extensionDrafts.current.get(draftWorkspace.id) ?? readExtensionDraft(draftWorkspace.id)
      let draftSessionId = sessions?.some(session => session.id === existingDraft) ? undefined : existingDraft
      if (attachmentIds.length) {
        const scope = draftUploadScope(draftWorkspace.id)
        if (sessions?.some(item => item.id === scope.draftSessionId)) {
          const next = { workspaceId: scope.workspaceId, draftSessionId: crypto.randomUUID() }
          uploadDraftIds.current.set(next.workspaceId, next.draftSessionId)
          attachmentDrafts.rebind(draftId, draftId, next)
          return false
        }
        draftSessionId = scope.draftSessionId
      }
      if (existingDraft && !draftSessionId) {
        extensionDrafts.current.delete(draftWorkspace.id)
        writeExtensionDraft(draftWorkspace.id)
      }
      queueFirstSend({ workspaceId: draftWorkspace.id, clientMessageId: crypto.randomUUID(), ...selection, text, permissionMode: draftPermission,
        ...sources, ...(draftSessionId && { draftSessionId }) })
      // Keep the text until the server accepts the first message.
      return false
    }
    if (!canSubmit(!fromSchedule && !control)) return false
    if (stopStates[sessionId]) setStopStates(previous => {
      const next = { ...previous }
      delete next[sessionId]
      return next
    })
    setSelectionError(undefined)
    const quotedText = draftQuote && draftQuote.split(/\r\n|\n|\r/).map(line => `> ${line}`).join('\n')
    const body = text.trimStart()
    let requestText = text
    if (quotedText) {
      requestText = /^\/plan\s/u.test(body)
        ? `/plan ${quotedText}\n\n${body.slice(5).trimStart()}`
        : `${quotedText}\n\n${text}`
    }
    const input: SubmitMessageRequest = {
      clientMessageId: crypto.randomUUID(), ...selection, ...sources, sessionId, text: requestText, ...(mode && { mode }),
    }
    const snapshot = stateRef.current.snapshot
    const local: LocalSubmission = {
      ...input, kind: control ? 'compaction' : 'message', state: 'pending',
      deferred: Boolean(snapshot?.running || snapshot?.interaction?.queue.items.length),
      afterMessageId: snapshot?.messages.at(-1)?.id,
      attachments: submittedAttachments,
      references: submittedReferences.map(item => ({ sourceSessionId: item.id, label: item.name })),
      ...(mode === 'steer' && readyAttachments.length && {
        attachmentPreviews: new Map(readyAttachments.map(item => [item.attachment.id, item.preview])),
      }),
    }
    // 同步写门禁，React 渲染前的第二次发送手势也会被拦住。
    const previous = submissionsRef.current
    submissionsRef.current = [...previous, local]
    const sent: PendingSend = { key: sessionId, text, ...sources, input, pending: false, quote: draftQuote, afterMessageId: local.afterMessageId,
      ...(keepDraft ? { revision: draftRevision(sessionId) } : { plain: true, ...(!fromSchedule && { ownsDraft: true, clearedRevision: draftRevision(sessionId) + 1 }) }) }
    pendingSends.current.set(input.clientMessageId, sent)
    const persisted = persistPendingSends()
    if (keepDraft) {
      void sendSources(sent)
      return false
    }
    if (!persisted && sent.ownsDraft) {
      sent.clearedRevision = undefined
      sent.revision = draftRevision(sessionId)
    }
    if (sendPlain(sent)) return persisted || fromSchedule
    forgetPendingSend(input.clientMessageId)
    submissionsRef.current = previous
    return false
  }

  const sendScheduledPrompt = useEffectEvent((schedule: ScheduleView, onStarted: () => void) => {
    if (send(schedule.prompt, true)) onStarted()
    else setScheduleRunError({ scheduleId: schedule.id, notice: { key: 'schedule.runUnavailable' } })
  })
  useEffect(() => {
    if (!scheduleRun) return
    const { schedule } = scheduleRun
    if (section !== 'scheduled' || scheduleRun.navigation !== navigation.current || selectedSchedule?.id !== schedule.id) {
      setScheduleRun(undefined)
      return
    }
    if (sessionId !== schedule.sessionId || (state.connection !== 'disconnected' && !state.error && !state.snapshot)) return
    setScheduleRun(undefined)
    sendScheduledPrompt(schedule, scheduleRun.onStarted)
  }, [scheduleRun, section, selectedSchedule?.id, sessionId, state])

  const retryDisabled = state.connection !== 'ready' || !state.snapshot
  function retrySubmission(submission: LocalSubmission) {
    if (stateRef.current.connection !== 'ready' || !stateRef.current.snapshot || stateRef.current.sessionId !== submission.sessionId) return
    const local = submissionsRef.current.find(item => item.clientMessageId === submission.clientMessageId && item.state === 'unconfirmed')
    if (!local) return
    const sent = pendingSends.current.get(local.clientMessageId)
    if (!sent) return
    if (sent.plain) sendPlain(sent, true)
    else void sendSources(sent)
  }
  const canRetrySubmission = (item: LocalSubmission) => pendingSends.current.has(item.clientMessageId)
  const messages = mergeSubmissions(state.snapshot?.messages ?? [], submissions.filter(local => local.kind === 'message'
    && local.accepted?.kind !== 'queued' && (!local.deferred || local.mode === 'steer' || local.state !== 'pending' || local.accepted?.kind === 'message')))
  const waiting = submissions.some(local => local.state !== 'failed' && local.accepted?.kind !== 'queued' && local.accepted?.kind !== 'steering')
  const target = state.snapshot?.running?.runId
  const abortState = sessionId ? aborts.get(sessionId) : undefined
  const activeAbort = abortState?.runId === target ? abortState : null
  const abortDisabled = !target || (activeAbort?.status === 'unconfirmed' && state.connection !== 'ready')
  const action = target || waiting ? activeAbort?.status === 'pending' ? 'aborting' : 'abort' : 'send'
  const abort = async (runId: string | undefined) => {
    if (!sessionId || !runId || stateRef.current.sessionId !== sessionId || stateRef.current.snapshot?.running?.runId !== runId) return
    const previous = abortRef.current.get(sessionId)
    if (previous?.runId === runId && previous.status === 'pending') return
    updateAbort(sessionId, { runId, status: 'pending' })
    try {
      await abortMessage({ sessionId, runId })
    } catch (error) {
      if (!mounted.current || abortRef.current.get(sessionId)?.runId !== runId) return
      updateAbort(sessionId, { runId, status: 'unconfirmed', error: errorNotice('request.abortFailed', error) })
    }
    if (mounted.current && selected.current === sessionId && abortRef.current.get(sessionId)?.runId === runId) subscription.current?.requestSnapshot?.()
  }
  const stopState = sessionId ? stopStates[sessionId] : undefined
  const stopPending = stopState?.pending === true
  const stopReady = Boolean(sessionId && state.sessionId === sessionId && state.connection === 'ready' && state.snapshot)
  const stopWork = () => {
    const current = stateRef.current
    if (!sessionId || sessionId !== selected.current || sessionId !== current.sessionId ||
      current.connection !== 'ready' || !current.snapshot || stopRequests.current.has(sessionId)) return false
    stopRequests.current.add(sessionId)
    setStopStates(previous => ({ ...previous, [sessionId]: { pending: true } }))
    void stopSession(sessionId).then(result => {
      if (mounted.current) setStopStates(previous => ({ ...previous, [sessionId]: { pending: false, result } }))
    }, error => {
      if (mounted.current) setStopStates(previous => ({ ...previous, [sessionId]: { pending: false, error: errorNotice('chat.stopFailed', error) } }))
    }).finally(() => {
      stopRequests.current.delete(sessionId)
      if (mounted.current && selected.current === sessionId) subscription.current?.requestSnapshot?.()
    })
    return true
  }
  const stopResult = stopState && !stopState.pending && 'result' in stopState ? stopState.result : undefined
  const connectionKey = state.connectionNotice ?? (state.slow ? 'chat.connectionSlow' : ({
    connecting: 'chat.connecting', awaitingSnapshot: 'chat.restoring', disconnected: 'chat.disconnected', ready: undefined,
  } as const)[state.connection])
  const progress = state.snapshot?.running?.phase === 'compaction' ? 'chat.compacting'
    : state.snapshot?.running?.phase === 'tools' ? 'chat.runningTools'
    : state.snapshot?.running ? 'chat.generating' : null
  const connectionFeedback: PageFeedback | undefined = connectionKey && {
    notice: { key: connectionKey }, tone: state.connection === 'disconnected' ? 'warning' : 'info',
    action: state.connection === 'disconnected' && connectionKey !== 'chat.offline'
      ? { label: 'chat.reconnect', run: () => subscription.current?.reconnect?.() } : undefined,
  }

  function openModelSettings(eventualTarget: SettingsTarget) {
    settingsReturnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    setSettingsTarget(eventualTarget)
    setSettingsOpen(true)
  }

  function chooseReplacementModel() { modelPicker.current?.click() }

  const modelAvailable = hasModel()
  const alternateModels = Boolean(discovery?.models.length)
  const providerIssue = discovery?.providers.find(item => item.id === selection?.provider && item.status.state === 'error')
    ?? (!selection && !alternateModels ? discovery?.providers.find(item => item.status.state === 'error') : undefined)
  const affectedProvider = selection?.provider ?? providerIssue?.id
  let modelFeedback: PageFeedback | undefined
  if (modelError) {
    modelFeedback = { notice: modelError, action: { label: 'common.retry', run: () => { void refreshModels() } } }
  } else if (discovery && !modelAvailable && !selectionBusy) {
    const modelSettings = { label: 'model.openSettings', run: () => openModelSettings({ section: 'models', providerId: affectedProvider }) } as const
    if (providerIssue?.status.state === 'error') modelFeedback = { notice: { key: 'model.providerUnavailable', detail: providerIssue.status.message }, action: modelSettings }
    else if (selection) modelFeedback = { notice: { key: alternateModels ? 'model.unavailable' : 'model.currentUnavailable' }, action: alternateModels ? { label: 'model.chooseAnother', run: chooseReplacementModel } : modelSettings }
    else if (!alternateModels) modelFeedback = { notice: { key: 'model.none' }, action: modelSettings }
  }
  const workspaceUnavailable = workspaces && (isNew ? (pendingInput?.workspaceId ?? draftWorkspaceId) && !draftWorkspace?.available : session?.workspaceId && !workspace?.available)
  const firstChatAttempt = isNew && section === 'home'
  const firstUnconfirmedDetail = firstError && [firstError.key !== 'chat.firstUnconfirmed' && noticeSummary(t, firstError), firstError.detail].filter(Boolean).join(' · ')
  const saveNotice = saveNotices.get(sessionId)
  let pageFeedback: PageFeedback | undefined
  if (sessionError) pageFeedback = { notice: sessionError, action: sessionId ? { label: 'common.retry', run: () => subscription.current?.requestSnapshot?.() } : undefined }
  else if (firstChatAttempt && firstPhase === 'unconfirmed') pageFeedback = {
    notice: { key: 'chat.firstUnconfirmed', detail: firstUnconfirmedDetail || undefined }, tone: 'warning',
    action: { label: 'chat.retryFirst', run: () => { if (firstSend.current) attemptFirstSend(firstSend.current) } },
  }
  else if (blockingWorkspaceError) pageFeedback = { notice: blockingWorkspaceError, action: { label: 'common.retry', run: () => { void refreshWorkspaces() } } }
  else if (workspaceUnavailable) pageFeedback = isNew
    ? { notice: { key: 'chat.workspaceUnavailable' }, action: { label: 'chat.chooseWorkspace', run: () => setWorkspacePickerOpen(true) } }
    : { notice: { key: 'chat.restoreWorkspace', detail: workspace?.path }, action: { label: 'chat.checkWorkspace', run: () => { void refreshWorkspaces() } } }
  else if (firstChatAttempt && !draftPermission && !pendingInput && permissionReadError) pageFeedback = {
    notice: permissionReadError, action: { label: 'common.retry', run: () => { void refreshPermission() } },
  }
  else if (saveNotice) pageFeedback = { notice: saveNotice }
  else if (firstChatAttempt && firstError) pageFeedback = {
    notice: firstError, action: { label: 'chat.editDraft', run: () => editor.current?.focus({ preventScroll: true }) },
  }
  else pageFeedback = modelFeedback ?? (storageUnavailable || pendingStorageUnavailable ? {
    notice: { key: storageUnavailable ? 'chat.draftStorageUnavailable' : 'chat.pendingStorageUnavailable' }, tone: 'warning',
  } : undefined)

  function renderFeedback({ notice, tone, action }: PageFeedback) {
    return <div className="chat-feedback-content">
      <InlineFeedback tone={tone} role={tone === 'info' ? 'status' : 'alert'}><NoticeText notice={notice} /></InlineFeedback>
      {action && <Button type="button" size="sm" variant="outline" onClick={action.run}>{t(action.label)}</Button>}
    </div>
  }

  const modelSelect = <ModelPicker discovery={discovery} selection={selection} model={selectedModel}
    disabled={!discovery?.models.length || selectionBusy || state.connection !== 'ready' || (isNew ? firstPhase !== null : !state.snapshot)}
    placeholder={t(discovery ? selection && alternateModels ? 'model.reselect' : 'model.label' : modelError ? 'model.label' : 'model.loading')}
    triggerRef={modelPicker} error={!modelFeedback && selectionError?.sessionId === sessionId && !selectionConfirmed ? selectionError.message : undefined}
    onSelect={next => { void selectModel(next) }} />
  const draftFeedback = draftIssue?.key === draftId ? draftIssue : undefined
  const scheduleCreateBlocker: Notice | undefined = workspaceError ?? permissionReadError
    ?? (state.connection !== 'ready' ? { key: 'schedule.connection' }
      : !discovery?.defaultSelection || !hasModel(discovery.defaultSelection) ? { key: 'schedule.modelRequired' }
      : defaultPermission === 'read-only' ? { key: 'schedule.normalRequired' }
      : defaultPermission === null || planBusy ? { key: 'schedule.loading' } : undefined)
  const resumeCreation = !!pendingSchedule && scheduleFirstPhase === 'unconfirmed'
  const scheduleCreateAction = { onCreate: openScheduleCreate, createDisabled: scheduleFirstPhase === 'sending', resumeCreation }
  const openCreatedSession = scheduleCreatedSession ? () => {
    setScheduleCreatedSession(undefined)
    openSession(scheduleCreatedSession, 'home')
  } : undefined
  const pluginCatalog = { plugins, selection: pluginSelection, onSelect: setPluginSelection }


  return (
    <SidebarProvider>
      <SidebarTrigger ref={sidebarButton} />
      <Sidebar>
        <div className="sidebar-title">
          <img src="/si-mark.svg" width={22} height={22} alt="SI" />
        </div>
        <SectionPicker section={section} onChange={switchSection} />
        {section === 'plugins' ? <PluginsSidebar {...pluginCatalog} />
        : section === 'scheduled' ? <ScheduledTaskSidebar schedules={scheduleCatalog.view} sessions={sessions} selectedId={selectedSchedule?.id}
          runError={scheduleRunError}
          onSelect={openScheduledSession} onRun={(schedule, onStarted) => {
            setScheduleRunError(undefined)
            openScheduledSession(schedule)
            setScheduleRun({ schedule, navigation: navigation.current, onStarted })
          }} onDialog={setScheduleDialog} onChanged={refreshEditedSchedule} {...scheduleCreateAction} /> : <>
        <SidebarDismiss>
          <Button className="sidebar-section-action" variant={isNew ? 'secondary' : 'ghost'} aria-label={t('chat.new')} aria-current={isNew ? 'page' : undefined} onClick={() => openNewSession()}>
            <PlusIcon aria-hidden="true" />
            <span>{t('chat.new')}</span>
          </Button>
        </SidebarDismiss>
        <nav className="sidebar-workspaces" aria-label={t('chat.workspaces')}>
          <div className="sidebar-workspaces-heading">
            <span>{t('chat.workspace')}</span>
            <Button variant="ghost" size="icon-sm" aria-label={t('chat.addWorkspace')} title={t('chat.addWorkspace')} disabled={picking || !workspaces} onClick={() => { void pickWorkspace('sidebar') }}>
              <FolderPlusIcon aria-hidden="true" />
            </Button>
          </div>
          {pickError?.origin === 'sidebar' && <InlineFeedback role="alert"><NoticeText notice={pickError.notice} /></InlineFeedback>}
          {workspaceError && !blockingWorkspaceError && <div className="sidebar-read-feedback">
            <InlineFeedback role="alert"><NoticeText notice={workspaceError} /></InlineFeedback>
            <Button type="button" size="sm" variant="outline" onClick={() => { void refreshWorkspaces() }}>{t('common.retry')}</Button>
          </div>}
          {listError && <div className="sidebar-read-feedback">
            <InlineFeedback role="alert"><NoticeText notice={listError} /></InlineFeedback>
            <Button type="button" size="sm" variant="outline" onClick={() => { void refreshSessions() }}>{t('chat.reloadSessions')}</Button>
          </div>}
          <div className="sidebar-workspace-list">
            {workspaces?.workspaces.map(group => <div className="sidebar-workspace" key={group.id} role="group" aria-label={group.name}>
              <div className="workspace-row" data-bound={group.id === workspace?.id}>
                <FolderOpenIcon aria-hidden="true" /><span title={group.path}>{group.name}</span>
                <SidebarDismiss>
                  <Button className="workspace-add-session" variant="ghost" size="icon-sm" aria-label={t('chat.create')} title={t(group.available ? 'chat.create' : 'chat.workspaceUnavailable')} disabled={!group.available || firstPhase !== null} onClick={() => openNewSession(group.id)}>
                    <PlusIcon aria-hidden="true" />
                  </Button>
                </SidebarDismiss>
              </div>
              <div className="workspace-conversations">
                {isNew && group.id === draftWorkspace?.id && <SidebarDismiss>
                  <Button className="workspace-conversation" variant="secondary" aria-label={t('chat.unsent')} aria-current="page" onClick={() => openNewSession()}>{t('chat.new')}</Button>
                </SidebarDismiss>}
                {sessions?.filter(item => item.workspaceId === group.id).map(item => {
                  const active = item.id === sessionId
                  const alarmDescription = item.hasScheduledTask ? `schedule-mark-${item.id}` : undefined
                  return <SidebarDismiss key={item.id}>
                    <Button className="workspace-conversation" variant={active ? 'secondary' : 'ghost'} data-session-id={item.id}
                      aria-current={active ? 'page' : undefined} aria-describedby={alarmDescription} onClick={() => openSession(item.id, 'home')}>
                      <span className="sidebar-session-title" title={item.name}>{item.name}</span>
                      {alarmDescription && <>
                        <AlarmClockIcon className="workspace-conversation-alarm" aria-hidden="true" />
                        <span id={alarmDescription} hidden>{t('schedule.sessionMark')}</span>
                      </>}
                    </Button>
                  </SidebarDismiss>
                })}
              </div>
            </div>)}
          </div>
        </nav>
        </>}
        <SidebarDismiss>
          <SettingsButton ref={settingsButton} aria-expanded={settingsOpen} onClick={() => setSettingsOpen(true)} />
        </SidebarDismiss>
      </Sidebar>
      <SettingsDialog open={settingsOpen} initialTarget={settingsTarget} onOpenChange={setSettingsOpen} onCloseAutoFocus={event => {
        event.preventDefault()
        const trigger = settingsReturnFocus.current ?? settingsButton.current
        setSettingsTarget(undefined)
        settingsReturnFocus.current = null
        if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus({ preventScroll: true })
        else sidebarButton.current?.focus()
      }} permissionSettings={{ mode: defaultPermission, busy: defaultPermissionBusy,
        readError: permissionReadError, saveError: defaultPermissionError,
        onSelect: changeDefaultPermission, onRetry: () => { setDefaultPermissionError(undefined); void refreshPermission() },
      }} showQuestionWait discovery={settingsDiscovery.current} onChange={applyModels} webSettings={webSettings} webSettingsError={webSettingsError} onWebSettingsChange={result => {
        if (!mounted.current) return
        applyWebSettings(result)
        void refreshWebSettings()
      }} />
      <PluginsPage {...pluginCatalog} hidden={section !== 'plugins'} error={pluginError ?? mcpError}
        servers={mcpServers} skillRevision={skillRevision} onPluginChange={applyPlugin} onSkillChanged={invalidateSkills}
        refreshPlugins={refreshPluginCatalog} refreshServers={refreshMcpServers} onRemoved={id => {
          invalidateMcpServers()
          setMcpServers(servers => servers?.filter(server => server.id !== id) ?? null)
        }} />
      {section === 'scheduled' && !selectedSchedule && <ScheduledTasks catalog={scheduleCatalog} onOpenCreatedSession={openCreatedSession} {...scheduleCreateAction} />}
      {scheduleDialog && <ScheduleActionDialog request={scheduleDialog}
        workspace={workspaces?.workspaces.find(item => item.id === scheduleDialog.schedule.workspaceId)}
        onChanged={refreshEditedSchedule}
        onDeleted={id => {
          scheduleCatalog.setView(current => current?.filter(schedule => schedule.id !== id))
          setSelectedScheduleId(current => current === id ? undefined : current)
        }}
        onClose={() => setScheduleDialog(undefined)} restoreFocus={() => {
          const trigger = scheduleDialog.trigger
          if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus()
          else sidebarButton.current?.focus()
        }} />}
      {scheduleCreateOpen && <ScheduleCreateDialog workspaces={workspaces} preferredWorkspaceId={workspace?.id ?? draftWorkspace?.id}
        previous={pendingSchedule ? { text: pendingSchedule.input.text, workspaceId: pendingSchedule.input.workspaceId, draft: pendingSchedule.scheduleDraft } : undefined}
        retryDisabled={state.connection !== 'ready'}
        picking={picking} blocker={scheduleCreateBlocker} error={scheduleFirstError} workspaceError={pickError?.origin === 'schedule' ? pickError.notice : undefined} phase={scheduleFirstPhase}
        onPickWorkspace={() => pickWorkspace('schedule')} onSubmit={createScheduleConversation}
        onRetry={() => { if (scheduleSend.current) attemptFirstSend(scheduleSend.current) }}
        onClose={() => {
          setScheduleCreateOpen(false)
          if (!scheduleSend.current) setScheduleFirstError(null)
        }} restoreFocus={() => {
          const trigger = scheduleCreateFocus.current
          if (trigger?.isConnected && !trigger.closest('[hidden]')) trigger.focus()
          else sidebarButton.current?.focus()
        }} />}
      <div className="chat-workspace" hidden={!chatVisible}>
      <div className="chat-page" data-new-session={isNew || undefined} data-connection={state.connection} data-session-id={sessionId ?? undefined}>
      {!isNew && <header className="chat-header">
        <h1 title={session?.name}>{session?.name || t('chat.title')}</h1>
        <div className="chat-header-controls">
          {connectionFeedback ? renderFeedback(connectionFeedback) : <p className="connection-status" role="status">{stopPending ? t('background.stopping') : progress && t(progress)}</p>}
          {sessionId && <BackgroundTasks sessionId={sessionId} subagents={state.snapshot?.subagents}
            stopDisabled={state.connection !== 'ready' || stopPending} onSync={() => syncConversation(sessionId)} />}
        </div>
      </header>}
      <div className="chat-top-feedback">
        {stopState && !stopState.pending && 'error' in stopState &&
          <InlineFeedback role="alert"><NoticeText notice={stopState.error} /></InlineFeedback>}
        {stopResult && <InlineFeedback tone="info" role="status">
          {[stopResult.stopped > 0 && t('chat.stopStopped', { count: stopResult.stopped }),
            stopResult.completed > 0 && t('chat.stopCompleted', { count: stopResult.completed }),
            stopResult.unconfirmed > 0 && t('chat.stopUnconfirmed', { count: stopResult.unconfirmed })].filter(Boolean).join(' · ') || t('chat.stopEmpty')}
        </InlineFeedback>}
        {isNew && connectionFeedback ? renderFeedback(connectionFeedback)
          : connectionFeedback ? null
          : pageFeedback ? renderFeedback(pageFeedback)
          : section === 'scheduled' && selectedSchedule && scheduleCatalog.error
            ? <ScheduledTasksReadFeedback error={scheduleCatalog.error} retry={scheduleCatalog.retry} /> : null}
        {section === 'scheduled' && selectedSchedule && openCreatedSession && <ScheduleCreationFeedback onOpen={openCreatedSession} />}
        {chatVisible && <div className="chat-toast-anchor" ref={setChatAnchor} />}
      </div>
      <div className="chat-main-frame">
      {section === 'home' && isNew && <NewChatParticles />}
      <main ref={scrollRef} className="chat-main" onScroll={updatePosition}>
        {!isNew && <MessageList key={sessionId} messages={messages} showRetry={state.connection === 'ready'} activeContent={state.snapshot?.activeContent} running={state.snapshot?.running} runs={state.snapshot?.runs} saveFailures={state.snapshot?.saveFailures}
          delegationOutputs={state.snapshot?.delegationOutputs} nestedToolCalls={state.snapshot?.nestedToolCalls} steering={interaction?.steering} questions={questionBatches}
          onOpenQuestion={batch => {
            if (!sessionId) return
            if (batch.status === 'waiting') {
              setSelectedQuestion(undefined)
              setHiddenQuestion(undefined)
            } else setSelectedQuestion({ sessionId, batchId: batch.id })
          }}
          retryDisabled={retryDisabled} onRetrySubmission={retrySubmission} canRetrySubmission={canRetrySubmission}
          onQuote={text => {
            setQuotes(current => ({ ...current, [sessionId]: text }))
            editor.current?.focus({ preventScroll: true })
          }} />}
        <div className="composer-stack">
          {!isNew && showToBottom && <Button type="button" className="chat-to-bottom" variant="outline" size="icon"
            aria-label={t('chat.toBottom')} title={t('chat.toBottom')} onClick={scrollToBottom}>
            <ChevronDownIcon aria-hidden="true" />
          </Button>}
          {isNew && <>
            <h1 className="new-session-title" lang={i18n.language}>{t('chat.welcome')}</h1>
            <div className="new-session-workspace">
              <Select open={workspacePickerOpen} onOpenChange={setWorkspacePickerOpen} value={draftWorkspace?.id ?? ''}
                disabled={picking || !workspaces || firstPhase !== null || planBusy} onValueChange={value => {
                if (value === 'add-workspace') void pickWorkspace('composer')
                else chooseDraftWorkspace(value)
              }}>
                <SelectTrigger aria-label={t('chat.workspace')} aria-describedby={pickError?.origin === 'composer' ? 'workspace-choice-feedback' : undefined}>
                  <FolderOpenIcon className="new-session-folder" aria-hidden="true" />
                  <SelectValue placeholder={t('chat.chooseWorkspace')} />
                </SelectTrigger>
                <SelectContent>
                  {workspaces?.workspaces.map(item => <SelectItem key={item.id} value={item.id} disabled={!item.available}>{item.name}</SelectItem>)}
                  <SelectItem value="add-workspace">{t('chat.addWorkspaceOption')}</SelectItem>
                </SelectContent>
              </Select>
              {pickError?.origin === 'composer' && <div id="workspace-choice-feedback"><InlineFeedback role="alert"><NoticeText notice={pickError.notice} /></InlineFeedback></div>}
            </div>
          </>}
          <CompactionRecords saveFailures={state.snapshot?.saveFailures} records={state.snapshot?.compactions ?? []} messages={state.snapshot?.messages ?? []} pending={submissions.filter(local => local.kind === 'compaction')}
            retryDisabled={retryDisabled} onRetrySubmission={retrySubmission} canRetrySubmission={canRetrySubmission} />
          {chatVisible && <ChatFileDrop onAddFiles={settingsOpen || openedQuestion || scheduleDialog || scheduleCreateOpen ? undefined : addFiles} onDirectoryDrop={() => {
            showToast(t('attachment.folderUnsupported'), { scope: 'chat', tone: 'warning' })
          }} />}
          {sessionId && plan?.state === 'review' && <PlanReview
            key={`${sessionId}:${plan.assistantMessageId}`} sessionId={sessionId} planId={plan.assistantMessageId} steps={plan.steps}
            disabled={state.connection !== 'ready'} onSync={() => syncConversation(sessionId)}
            onAction={action => { discuss.current = action === 'discuss' ? { sessionId, planId: plan.assistantMessageId } : undefined }} />}
          {submissions.some(item => item.deferred && !item.mode && item.state === 'pending' && !item.accepted) &&
            <p className="interaction-note" role="status">{t('chat.sending')}</p>}
          {sessionId && interaction && <MessageQueue key={`queue:${sessionId}`} sessionId={sessionId} value={interaction.queue}
            disabled={state.connection !== 'ready' || stopPending} canSteer={state.snapshot?.running?.kind === 'task' && activeAbort?.status !== 'pending'}
            onSync={() => syncConversation(sessionId)} />}
          {sessionId && questionBatches.filter(batch => batch.status === 'waiting' || batch.status === 'timed-out' || batch.id === openedQuestion?.id).map(batch =>
            <QuestionComposer key={`${sessionId}:${batch.id}`} sessionId={sessionId} batch={batch} open={openedQuestion?.id === batch.id}
              disabled={state.connection !== 'ready' || activeAbort?.status === 'pending' && batch.status === 'waiting'}
              onAbort={target ? () => { void abort(target) } : undefined} abortPending={activeAbort?.status === 'pending'} abortDisabled={abortDisabled}
              onClose={() => {
                if (batch.status === 'waiting') setHiddenQuestion({ sessionId, batchId: batch.id })
                setSelectedQuestion(current => current?.sessionId === sessionId && current.batchId === batch.id ? undefined : current)
              }}
              onSync={() => syncConversation(sessionId)} />)}
          {sessionId && goal && <GoalBar key={`${sessionId}:${goal.id}`} goal={goal} sessionId={sessionId}
            disabled={state.connection !== 'ready'} onSync={() => syncConversation(sessionId)} />}
          <MessageInput key={draftId} editorRef={editor} draft={draft} onDraftChange={saveCurrentDraft} hidden={!!openedQuestion}
            attachments={<DraftAttachments items={attachments} remove={id => {
              removeAttachments(draftId, item => item.key === id)
              editor.current?.focus({ preventScroll: true })
            }} retry={id => {
              const scope = sessionId ? { sessionId } : draftWorkspace?.available ? draftUploadScope(draftWorkspace.id) : undefined
              if (scope && (!isNew || !firstSend.current)) attachmentDrafts.retry(draftId, scope, id)
            }} />}
            onAddFiles={addFiles}
            addError={draftFeedback?.control === 'attachment' ? draftFeedback.notice : undefined}
            referenceError={draftFeedback?.control === 'reference' ? draftFeedback.notice : undefined}
            planError={draftFeedback?.control === 'plan' ? draftFeedback.notice : undefined}
            hasAttachments={attachments.length > 0} attachmentsPending={attachments.some(item => item.status !== 'ready')}
            referenceSessions={referenceSessions} onSelectReference={selectReference}
            referenceDraft={references.length > 0 && <div className="reference-list" role="group" aria-label={t('chat.selectedReferences')}>
              {references.map(ref => {
                const name = sessions?.find(item => item.id === ref.id)?.name ?? ref.name
                return <span className="reference-draft" key={ref.id}><span>{name}</span>
                  <Button type="button" variant="ghost" size="icon-sm" aria-label={t('chat.removeReference', { name })} onClick={() => {
                    writeReferences(draftId, (referenceDrafts.current.get(draftId) ?? []).filter(item => item.id !== ref.id))
                    setDraftIssue(undefined)
                    editor.current?.focus({ preventScroll: true })
                  }}><XIcon aria-hidden="true" /></Button>
                </span>
              })}
            </div>}
            quote={quote} onRemoveQuote={sessionId === null ? undefined : () => setQuotes(current => {
              const next = { ...current }
              delete next[sessionId]
              return next
            })}
            contextMeter={<ContextMeter usage={state.snapshot?.contextUsage} />}
            planActive={Boolean(plan)} onExitPlan={sessionId && selection && state.connection === 'ready' && !planBusy ? exitPlan : undefined}
            permissionControl={<PermissionPicker mode={isNew ? pendingInput?.permissionMode ?? draftPermission : state.snapshot?.permissionMode ?? null}
                disabled={state.connection !== 'ready' || (isNew ? firstPhase !== null : sessionPermissionBusy)}
                error={permissionError?.sessionId === sessionId ? permissionError.notice : undefined}
                onSelect={mode => { if (sessionId) void changeSessionPermission(sessionId, mode); else changeDraftPermission(mode) }} />}
            footerControl={modelSelect}
            skillWorkspaceId={quote ? undefined : (isNew ? draftWorkspace?.id : workspace?.id)} skillRevision={skillRevision}
            goalCommandEnabled={!quote && !target && goal?.phase !== 'judging'}
            commandsEnabled={!isNew && !quote && !target} onPlan={target ? undefined : text => { void activatePlan(text) }}
            onSend={text => send(text)} onSteer={state.snapshot?.running?.kind === 'task' ? text => send(text, false, 'steer') : undefined}
            sending={firstChatAttempt && firstPhase === 'sending'} abortNotice={activeAbort?.status === 'unconfirmed' ? activeAbort.error ?? { key: 'chat.abortUnconfirmed' } : undefined}
            activeRunId={target} sendDisabled={isNew ? !canStart() : !canSubmit(true)}
            action={action} abortDisabled={abortDisabled || stopPending} onAbort={() => { void abort(target) }}
            onStop={stopReady && !stopPending ? stopWork : undefined} />
        </div>
      </main>
      </div>
      </div>
      </div>
    </SidebarProvider>
  )
}
