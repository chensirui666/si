import type { EndpointModel, ModelDiscovery } from '@agent-learning/model'
import { isEndpointApi, isEndpointDiscoveryErrorCode, isModelId, isModelInteractionErrorCode, isModelProviderId } from '@agent-learning/model/selection'
import type { CustomProviderSaveRequest, DiscoverProviderModelsRequest, ModelLoginState } from '@agent-learning/server/protocol'
import { isModelOAuthErrorCode, isPermissionMode, isSettingsErrorCode } from '@agent-learning/server/protocol'
import type { BashJobsView, StopBashJobResult, WorkspaceSkills, PermissionMode, PermissionSettings, SessionPermission, SaveModelSelectionRequest, AbortRequest, AbortResult, ClientFrame, InterfaceLanguage, McpOAuthStartView, McpServerView, ManagedSkillView, PluginView, SaveMcpServerRequest, SessionList, SessionSummary, StartSessionResult, StartSessionRequest, SubmitMessageAccepted, SubmitMessageRequest, SubmitMessageResult, WebSettingsView, WorkspacePick, WorkspaceView } from '@agent-learning/server/protocol'
import type { QuestionAnswer, QuestionReply, QuestionWaitSettings, QueueAction, QueueResult } from '@agent-learning/server/protocol'
import type { AppConnectionCancel, AppConnectionStart, AppConnectionView, ComposioSettingsView } from '@agent-learning/server/protocol'
import type { GoalControlInput, GoalView, DirectoryListing, SessionFileActionResult, SessionFileErrorCode, SessionFileMetadata } from '@agent-learning/server/protocol'
import type { DeleteMemoryEntryView, MemorySettingsView, ProjectMemoriesView, ProjectMemoryView, ScheduledRunView, SchedulePatch, ScheduleView, UserMemoryView } from '@agent-learning/server/protocol'
import { RequestError } from '../i18n/messages'
import type { CopyKey } from '../i18n/en'
import { applyFrame, goalView, messageAttachment, extensionNotice, initialState, isSkillSource, modelSelection, reasoningEffort, type ChatState, type Subscribe } from './state'

const connectionTimeoutMs = 15_000

export const subscribe: Subscribe = (onState, onModelsChanged, onWorkspacesChanged, onWebSettingsChanged, onSessionsChanged, onPermissionSettingsChanged, onExtensionNotice, onMcpSettingsChanged, onSessionActivityChanged) => {
  let state: ChatState = initialState
  let stopped = false
  let socket: WebSocket | null = null
  let subscriptionId = ''
  let removeSocketListeners = () => {}
  let retryCount = 0
  let slowTimer: ReturnType<typeof setTimeout> | undefined
  let deadline: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let probeTimer: ReturnType<typeof setTimeout> | undefined
  let probeId: string | undefined
  const oauth = new Map<string, { version: number; onState: (state: ModelLoginState) => void; onExpired: () => void; onConnected?: () => void }>()

  function publish(next: ChatState) { state = next; onState(state) }
  function clearPreparation() { clearTimeout(slowTimer); clearTimeout(deadline) }
  function clearProbe() { clearTimeout(probeTimer); probeId = undefined }
  function sendOAuth(type: 'subscribe_model_oauth' | 'unsubscribe_model_oauth', loginId: string) {
    if (socket?.readyState !== 1) return
    try { socket.send(JSON.stringify({ type, loginId } satisfies ClientFrame)) } catch { fail() }
  }
  function connectOAuth(loginId: string) {
    const current = socket
    if (current?.readyState !== 1) return
    sendOAuth('subscribe_model_oauth', loginId)
    if (socket === current) oauth.get(loginId)?.onConnected?.()
  }
  function releaseSocket() {
    clearPreparation()
    clearProbe()
    removeSocketListeners()
    const previous = socket
    socket = null
    if (!previous) return
    if (previous.readyState === 1 && subscriptionId) {
      try { previous.send(JSON.stringify({ type: 'unsubscribe', subscriptionId } satisfies ClientFrame)) } catch { /* Closing releases the server subscription too. */ }
    }
    subscriptionId = ''
    previous.close()
  }
  function fail() {
    clearTimeout(retryTimer)
    releaseSocket()
    if (stopped) return
    const online = navigator.onLine
    publish({ ...state, connection: 'disconnected', slow: false, error: null, connectionNotice: online ? 'chat.disconnected' : 'chat.offline' })
    if (!online || stopped) return
    const upper = Math.min(500 * 2 ** retryCount, 10_000)
    retryCount = Math.min(retryCount + 1, 5)
    retryTimer = setTimeout(connect, upper * (0.5 + Math.random() * 0.5))
  }
  function prepare() {
    clearPreparation()
    slowTimer = setTimeout(() => {
      if (!stopped && socket) publish({ ...state, slow: true })
    }, 3000)
    deadline = setTimeout(fail, connectionTimeoutMs)
  }
  function ready(next: ChatState) {
    clearPreparation()
    retryCount = 0
    publish({ ...next, connection: 'ready', slow: false, connectionNotice: undefined })
  }
  function probe(current: WebSocket) {
    if (probeId) return
    probeId = crypto.randomUUID()
    probeTimer = setTimeout(fail, connectionTimeoutMs)
    try { current.send(JSON.stringify({ type: 'ping', probeId } satisfies ClientFrame)) } catch { fail() }
  }
  function requestSnapshot() {
    const sessionId = state.sessionId
    if (!sessionId) return
    subscriptionId = crypto.randomUUID()
    publish({ ...state, connection: 'awaitingSnapshot', error: null })
    try { socket!.send(JSON.stringify({ type: 'subscribe', sessionId, subscriptionId } satisfies ClientFrame)) } catch { fail() }
  }
  function connect() {
    clearTimeout(retryTimer)
    if (stopped || socket) return
    const connectionNotice = state.connectionNotice ? 'chat.disconnected' : undefined
    publish({ ...state, connection: 'connecting', slow: false, error: null, connectionNotice })
    try {
      const url = new URL('/api/events', window.location.href)
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
      socket = new WebSocket(url.href)
    } catch { fail(); return }
    const current = socket
    const open = () => {
      if (stopped || socket !== current) return
      for (const loginId of oauth.keys()) connectOAuth(loginId)
      if (socket !== current) return
      if (state.sessionId) requestSnapshot()
      else if (!navigator.onLine) probe(current)
      else ready(state)
    }
    const message = (event: MessageEvent) => {
      if (stopped || socket !== current) return
      let frame: unknown
      try { frame = JSON.parse(event.data) } catch { return }
      if (record(frame)) {
        if (frame.type === 'pong') {
          if (probeId && frame.probeId === probeId) {
            clearProbe()
            if (!state.sessionId && state.connection !== 'ready') ready(state)
          }
          return
        }
        if (frame.type === 'models_changed') { onModelsChanged?.(); return }
        if (frame.type === 'model_oauth_state' || frame.type === 'model_oauth_expired') {
          const listener = typeof frame.loginId === 'string' ? oauth.get(frame.loginId) : undefined
          if (!listener) return
          if (frame.type === 'model_oauth_expired') listener.onExpired()
          else if (modelLoginState(frame.state) && frame.state.loginId === frame.loginId && frame.state.version > listener.version) {
            listener.version = frame.state.version
            listener.onState(frame.state)
          }
          return
        }
        if (frame.type === 'workspaces_changed') { onWorkspacesChanged?.(); return }
        if (frame.type === 'sessions_changed') { onSessionsChanged?.(); return }
        if (frame.type === 'session_activity_changed') { onSessionActivityChanged?.(); return }
        if (frame.type === 'permission_settings_changed') { onPermissionSettingsChanged?.(); return }
        if (frame.type === 'mcp_settings_changed') { onMcpSettingsChanged?.(); return }
        if (frame.type === 'web_settings_changed') { onWebSettingsChanged?.(); return }
      }
      const result = applyFrame(state, frame, subscriptionId)
      if (result.resubscribe) { prepare(); requestSnapshot(); return }
      if (result.state === state) return
      if (result.state.connection === 'ready' && state.connection !== 'ready') {
        clearProbe()
        ready(result.state)
      } else {
        if (result.state.connectionNotice === 'chat.restoring') {
          clearPreparation()
          clearProbe()
        }
        publish(result.state)
      }
      if (result.notice && result.state.sessionId) onExtensionNotice?.(result.notice, result.state.sessionId)
    }
    const failure = () => { if (!stopped && socket === current) fail() }
    current.addEventListener('open', open)
    current.addEventListener('message', message)
    current.addEventListener('error', failure)
    current.addEventListener('close', failure)
    removeSocketListeners = () => {
      current.removeEventListener('open', open)
      current.removeEventListener('message', message)
      current.removeEventListener('error', failure)
      current.removeEventListener('close', failure)
    }
    prepare()
  }
  const offline = () => {
    // A queued retry can still reach the local server while the browser reports offline.
    if (stopped || !socket || state.connection !== 'ready') return
    if (socket.readyState === 1) probe(socket)
    else fail()
  }
  const online = () => {
    if (stopped) return
    if (socket?.readyState === 1) {
      if (probeId) {
        clearProbe()
        probe(socket)
      }
      return
    }
    if (socket) releaseSocket()
    retryCount = 0
    connect()
  }
  window.addEventListener('offline', offline)
  window.addEventListener('online', online)
  connect()
  const stop = () => {
    if (stopped) return
    stopped = true
    clearTimeout(retryTimer)
    window.removeEventListener('offline', offline)
    window.removeEventListener('online', online)
    oauth.clear()
    releaseSocket()
  }
  return Object.assign(stop, {
    subscribeModelOAuth: (loginId: string, onState: (state: ModelLoginState) => void, onExpired: () => void, onConnected?: () => void) => {
      const listener = { version: -1, onState, onExpired, onConnected }
      oauth.set(loginId, listener)
      connectOAuth(loginId)
      return () => {
        if (oauth.get(loginId) !== listener) return
        oauth.delete(loginId)
        sendOAuth('unsubscribe_model_oauth', loginId)
      }
    },
    reconnect: () => {
      if (stopped || state.connection !== 'disconnected' || !navigator.onLine) return
      retryCount = 0
      connect()
    },
    requestSnapshot: () => {
      if (stopped || socket?.readyState !== 1 || !state.sessionId) return
      prepare()
      requestSnapshot()
    },
    setSession: (sessionId: string | null) => {
      if (stopped || state.sessionId === sessionId) return
      const connectionNotice = state.connectionNotice === 'chat.restoring' ? undefined : state.connectionNotice
      state = { ...state, sessionId, snapshot: null, slow: false, error: null, connectionNotice }
      if (socket?.readyState !== 1) {
        publish(state)
        return
      }
      if (sessionId) {
        prepare()
        requestSnapshot()
      } else {
        const previous = subscriptionId
        subscriptionId = ''
        if (previous) {
          try { socket.send(JSON.stringify({ type: 'unsubscribe', subscriptionId: previous } satisfies ClientFrame)) }
          catch { fail(); return }
        }
        if (!navigator.onLine && state.connection !== 'ready') {
          publish({ ...state, connection: 'connecting' })
          probe(socket)
        } else ready(state)
      }
    },
  })
}


const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)

const credentialStatus = (value: unknown) => record(value) && (value.state === 'missing' || value.state === 'configured'
  || (value.state === 'error' && typeof value.message === 'string'))

const optionalString = (value: unknown) => value === undefined || typeof value === 'string'
const positiveInteger = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value > 0
const authMethod = (value: unknown) => value === 'api_key' || value === 'oauth'

function editableModel(value: unknown) {
  return record(value) && isModelId(value.id) && optionalString(value.name)
    && (value.contextWindow === undefined || positiveInteger(value.contextWindow))
    && (value.maxTokens === undefined || positiveInteger(value.maxTokens))
}

function modelProvider(value: unknown) {
  if (!record(value) || !isModelProviderId(value.id) || typeof value.name !== 'string'
    || !Array.isArray(value.authMethods) || !value.authMethods.every(authMethod)
    || !(credentialStatus(value.status) || record(value.status) && value.status.state === 'needs-confirmation' && typeof value.status.message === 'string')
    || !(value.authSource === undefined || ['file', 'environment', 'local'].some(source => source === value.authSource))
    || !(value.authType === undefined || authMethod(value.authType))) return false
  const { definition } = value
  if (value.kind === 'builtin') return definition === undefined
  return value.kind === 'custom' && record(definition) && typeof definition.baseUrl === 'string'
    && isEndpointApi(definition.api) && optionalString(definition.name)
    && Array.isArray(definition.models) && definition.models.every(editableModel)
}

function modelDiscovery(value: unknown): value is ModelDiscovery {
  if (!record(value) || typeof value.configVersion !== 'string' || !optionalString(value.configError)
    || !(value.credentialFileError === undefined || value.credentialFileError === 'unreadable')
    || (value.reservedProviderIds !== undefined && !strings(value.reservedProviderIds))
    || !Array.isArray(value.models) || !Array.isArray(value.providers)) return false
  return value.models.every(model => record(model) && ['id', 'name', 'provider', 'api'].every(key => typeof model[key] === 'string')
    && ['contextWindow', 'maxTokens'].every(key => typeof model[key] === 'number' && Number.isSafeInteger(model[key]) && (model[key] as number) > 0)
    && (model.reasoningEfforts === undefined ? model.defaultReasoningEffort === undefined
      : Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.every(reasoningEffort) && model.reasoningEfforts.some(level => level === model.defaultReasoningEffort)))
    && value.providers.every(modelProvider)
    && (value.defaultSelection === undefined || modelSelection(value.defaultSelection))
}

function modelLoginState(value: unknown): value is ModelLoginState {
  if (!record(value) || typeof value.loginId !== 'string' || typeof value.providerId !== 'string'
    || !validRevision(value.version) || !['waiting', 'done', 'cancelled', 'failed'].some(status => status === value.status)
    || !(value.errorCode === undefined || isModelOAuthErrorCode(value.errorCode))
    || !(value.noticeCode === undefined || value.noticeCode === 'port_busy_manual')) return false
  const { notice, prompt } = value
  return (notice === undefined || record(notice) && ['auth_url', 'device_code', 'info', 'progress'].some(type => type === notice.type)
    && typeof notice.message === 'string' && optionalString(notice.url) && optionalString(notice.code))
    && (prompt === undefined || record(prompt) && ['text', 'secret', 'select', 'manual_code'].some(type => type === prompt.type)
      && typeof prompt.promptId === 'string' && typeof prompt.message === 'string' && optionalString(prompt.placeholder)
      && (prompt.allowEmpty === undefined || prompt.type === 'text' && typeof prompt.allowEmpty === 'boolean')
      && (prompt.options === undefined || Array.isArray(prompt.options) && prompt.options.every(option => record(option)
        && typeof option.id === 'string' && typeof option.label === 'string' && optionalString(option.description))))
}

function workspaceView(value: unknown): value is WorkspaceView {
  return record(value) && Array.isArray(value.workspaces) && value.workspaces.every(workspace => record(workspace) && typeof workspace.id === 'string'
      && typeof workspace.name === 'string' && typeof workspace.path === 'string' && typeof workspace.available === 'boolean')
}

function workspacePick(value: unknown): value is WorkspacePick {
  return record(value) && (value.cancelled === true || (value.cancelled === false && typeof value.created === 'boolean'
    && workspaceView(value.view) && value.view.workspaces.some(workspace => workspace.id === value.workspaceId)))
}

function sessionSummary(value: unknown): value is SessionSummary {
  return record(value) && typeof value.id === 'string' && !!value.id.trim()
    && typeof value.workspaceId === 'string' && !!value.workspaceId.trim()
    && typeof value.name === 'string' && !!value.name.trim()
    && typeof value.createdAt === 'string' && Number.isFinite(Date.parse(value.createdAt))
    && (value.hasScheduledTask === undefined || typeof value.hasScheduledTask === 'boolean')
    && (value.lastUserMessageAt === undefined || typeof value.lastUserMessageAt === 'number' && Number.isFinite(value.lastUserMessageAt))
    && (value.activity === undefined || value.activity === 'running' || value.activity === 'waiting')
    && (value.lastResult === undefined || (record(value.lastResult) && typeof value.lastResult.runId === 'string' && !!value.lastResult.runId.trim()
      && typeof value.lastResult.finishedAt === 'number' && Number.isFinite(value.lastResult.finishedAt)
      && (value.lastResult.goalChecked === undefined || value.lastResult.goalChecked === true)
      && (value.lastResult.status === 'completed' || value.lastResult.status === 'failed')))
}

function sessionList(value: unknown): value is SessionList {
  return record(value) && Array.isArray(value.sessions) && value.sessions.every(sessionSummary)
    && new Set(value.sessions.map(item => item.id)).size === value.sessions.length
}

function webSettings(value: unknown): value is WebSettingsView {
  return record(value) && typeof value.searchProvider === 'string' && typeof value.fetchProvider === 'string'
    && Array.isArray(value.providers) && value.providers.every(provider => record(provider) && typeof provider.id === 'string'
      && typeof provider.name === 'string' && Array.isArray(provider.capabilities) && provider.capabilities.every(item => item === 'search' || item === 'fetch')
      && credentialStatus(provider.status))
}

async function requestView<T>(path: string, label: CopyKey, validate: (value: unknown) => value is T, options: RequestInit = {}, apiKey = ''): Promise<T> {
  let response: Response
  try { response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options }) }
  catch { throw new RequestError({ key: 'request.network' }) }
  if (response.status === 401) throw new RequestError({ key: 'request.unauthorized' })
  if (response.status === 403) throw new RequestError({ key: 'request.forbidden' })
  let value: unknown
  try { if (response.status !== 204) value = await response.json() } catch { throw new RequestError({ key: 'request.invalid', label }) }
  if (!response.ok) {
    if (record(value) && isEndpointDiscoveryErrorCode(value.errorCode)) {
      const upstreamStatus = typeof value.upstreamStatus === 'number' && Number.isInteger(value.upstreamStatus)
        && value.upstreamStatus >= 300 && value.upstreamStatus <= 599 ? value.upstreamStatus : undefined
      const key = value.errorCode === 'discovery_http_error' && upstreamStatus === undefined
        ? 'settings.error.discovery_failed' : `settings.error.${value.errorCode}` as const
      throw new RequestError({ key, status: response.status, upstreamStatus })
    }
    if (record(value) && isModelInteractionErrorCode(value.errorCode)) {
      throw new RequestError({ key: `model.error.${value.errorCode}`, status: response.status })
    }
    if (record(value) && value.errorCode === 'schedule_model_invalid') {
      throw new RequestError({ key: 'schedule.modelInvalid', status: response.status })
    }
    if (record(value) && isSettingsErrorCode(value.errorCode)) {
      throw new RequestError({ key: `settings.error.${value.errorCode}`, status: response.status })
    }
    if (record(value) && isModelOAuthErrorCode(value.errorCode)) {
      throw new RequestError({ key: `modelOAuth.error.${value.errorCode}`, status: response.status })
    }
    const detail = label !== 'modelOAuth.title' && record(value) && typeof value.error === 'string' ? value.error : undefined
    throw new RequestError({ key: 'request.failed', label, status: response.status, detail: apiKey ? detail?.split(apiKey).join('•••') : detail })
  }
  if (!validate(value)) throw new RequestError({ key: 'request.invalid', label })
  return value
}

export function getWorkspaceSkills(workspaceId: string, signal: AbortSignal) {
  return requestView(`/api/workspaces/${encodeURIComponent(workspaceId)}/skills`, 'chat.skills',
    (value): value is WorkspaceSkills => record(value) && typeof value.complete === 'boolean'
      && Array.isArray(value.skills) && value.skills.every(skill => record(skill)
        && typeof skill.name === 'string' && typeof skill.description === 'string'
        && isSkillSource(skill.source) && typeof skill.disableModelInvocation === 'boolean'),
    { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)]) })
}

const putJson = (value: unknown): RequestInit => ({ method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) })

const memorySettingsPath = '/api/settings/memory'
const userMemoryPath = '/api/memory/user'
const projectMemoriesPath = '/api/memory/projects'
const validRevision = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
const isMemorySettings = (value: unknown): value is MemorySettingsView =>
  record(value) && typeof value.memoryEnabled === 'boolean'
const isUserMemory = (value: unknown): value is UserMemoryView =>
  record(value) && typeof value.markdown === 'string' && validRevision(value.revision)
function isProjectMemory(value: unknown): value is ProjectMemoryView {
  return record(value) && typeof value.projectId === 'string' && typeof value.name === 'string'
    && typeof value.path === 'string' && typeof value.directoryPath === 'string' && typeof value.markdown === 'string'
    && validRevision(value.count) && validRevision(value.bytes) && Array.isArray(value.entries) && value.count === value.entries.length
    && value.entries.every(entry => record(entry) && typeof entry.entryId === 'string' && validRevision(entry.revision)
      && typeof entry.title === 'string' && typeof entry.summary === 'string' && typeof entry.path === 'string' && typeof entry.line === 'string')
}

export const getMemorySettings = () => requestView(memorySettingsPath, 'memory.title', isMemorySettings, { signal: AbortSignal.timeout(5000) })
export const saveMemorySettings = (memoryEnabled: boolean) => requestView(memorySettingsPath, 'memory.title', isMemorySettings, {
  ...putJson({ memoryEnabled }), signal: AbortSignal.timeout(5000),
})
export const getUserMemory = () => requestView(userMemoryPath, 'memory.user', isUserMemory, { signal: AbortSignal.timeout(5000) })
export const saveUserMemory = (markdown: string, expectedRevision: number) => requestView(userMemoryPath, 'memory.user', isUserMemory, {
  ...putJson({ markdown, expectedRevision }), signal: AbortSignal.timeout(5000),
})
export const getProjectMemories = () => requestView(projectMemoriesPath, 'memory.projects',
  (value): value is ProjectMemoriesView => record(value) && Array.isArray(value.projects) && value.projects.every(isProjectMemory),
  { signal: AbortSignal.timeout(5000) })
export const deleteProjectMemoryEntry = (projectId: string, entryId: string, expectedRevision: number) =>
  requestView(`${projectMemoriesPath}/${encodeURIComponent(projectId)}/entries/${encodeURIComponent(entryId)}`, 'memory.projects',
    (value): value is DeleteMemoryEntryView => record(value) && (value.project === null || isProjectMemory(value.project)),
    { ...putJson({ expectedRevision }), method: 'DELETE', signal: AbortSignal.timeout(5000) })

const permissionPath = '/api/settings/permission'
const permissionSettings = (value: unknown): value is PermissionSettings =>
  record(value) && isPermissionMode(value.defaultPermissionMode)
const sessionPermission = (value: unknown): value is SessionPermission =>
  record(value) && isPermissionMode(value.permissionMode)

export async function getDefaultPermission() {
  const view = await requestView(permissionPath, 'permission.label', permissionSettings, { signal: AbortSignal.timeout(5000) })
  return view.defaultPermissionMode
}

export async function saveDefaultPermission(defaultPermissionMode: PermissionMode) {
  const view = await requestView(permissionPath, 'permission.label', permissionSettings, {
    ...putJson({ defaultPermissionMode }), signal: AbortSignal.timeout(5000),
  })
  if (view.defaultPermissionMode !== defaultPermissionMode) throw new Error('Unexpected default permission response')
}

export async function saveSessionPermission(sessionId: string, permissionMode: PermissionMode) {
  const view = await requestView(`/api/sessions/${encodeURIComponent(sessionId)}/permission`, 'permission.label', sessionPermission, {
    ...putJson({ permissionMode }), signal: AbortSignal.timeout(5000),
  })
  if (view.permissionMode !== permissionMode) throw new Error('Unexpected session permission response')
}

const languagePath = '/api/settings/language'

async function languageFrom(response: Response): Promise<InterfaceLanguage> {
  if (response.status !== 200) {
    const error: unknown = await response.json().catch(() => undefined)
    throw new RequestError({ key: 'settings.language.readFailed', status: response.status,
      detail: record(error) && typeof error.error === 'string' ? error.error : undefined })
  }
  const value: unknown = await response.json()
  if (!record(value) || (value.language !== 'en' && value.language !== 'zh-CN')) throw new Error('Invalid language settings response')
  return value.language
}

export async function getLanguage() {
  return languageFrom(await fetch(languagePath, { credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(2500) }))
}

export async function saveLanguage(language: InterfaceLanguage) {
  const response = await fetch(languagePath, { ...putJson({ language }), credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(5000) })
  if (await languageFrom(response) !== language) throw new Error('Unexpected language settings response')
}

export const getModels = () => requestView('/api/models', 'request.models', modelDiscovery)
export const saveApiKey = (provider: string, apiKey: string, replaceOAuth?: boolean) => requestView(`/api/providers/${encodeURIComponent(provider)}`, 'request.models',
  modelDiscovery, putJson({ apiKey, ...(replaceOAuth === true && { replaceOAuth: true }) }), apiKey)
export const deleteApiKey = (provider: string) => requestView(`/api/providers/${encodeURIComponent(provider)}`, 'request.models', modelDiscovery, { method: 'DELETE' })
const customProviderPath = (id: string) => `/api/custom-providers/${encodeURIComponent(id)}`
export const saveCustomProvider = (id: string, input: CustomProviderSaveRequest) =>
  requestView(customProviderPath(id), 'request.models', modelDiscovery, putJson(input), input.key.action === 'replace' ? input.key.apiKey : undefined)
export const deleteCustomProvider = (id: string, configVersion: string) =>
  requestView(customProviderPath(id), 'request.models', modelDiscovery, { ...putJson({ configVersion }), method: 'DELETE' })
export const discoverProviderModels = async (input: DiscoverProviderModelsRequest, signal?: AbortSignal) =>
  (await requestView('/api/providers/discover-models', 'settings.probe',
    (value): value is { models: EndpointModel[] } => record(value) && Array.isArray(value.models)
      && value.models.every(model => record(model) && typeof model.name === 'string' && editableModel(model)),
    { ...postJson(input), signal }, input.apiKey)).models

const oauthPath = (id: string) => `/api/oauth/${encodeURIComponent(id)}`
export const startModelOAuth = (provider: string) => requestView(`/api/providers/${encodeURIComponent(provider)}/oauth/start`,
  'modelOAuth.title', modelLoginState, { method: 'POST', signal: AbortSignal.timeout(10_000) })
export const getModelOAuth = (id: string, signal?: AbortSignal) =>
  requestView(oauthPath(id), 'modelOAuth.title', modelLoginState, { signal })
export const respondModelOAuth = (id: string, promptId: string, answer: string) =>
  requestView(`${oauthPath(id)}/respond`, 'modelOAuth.title', modelLoginState, postJson({ promptId, answer }), answer)
export const cancelModelOAuth = (id: string) =>
  requestView(oauthPath(id), 'modelOAuth.title', modelLoginState, { method: 'DELETE' })

export const saveModelSelection = (input: SaveModelSelectionRequest) =>
  requestView('/api/model-selection', 'request.selection', modelSelection, { ...putJson(input), signal: AbortSignal.timeout(10_000) })

export const getWorkspaces = () => requestView('/api/workspaces', 'request.workspaces', workspaceView)
export const pickWorkspace = () => requestView('/api/workspaces/pick', 'request.workspacePicker', workspacePick, { method: 'POST' })

export const getSessions = async () => (await requestView('/api/sessions', 'request.sessions', sessionList)).sessions

export type SessionExportFormat = 'markdown' | 'html' | 'json'

export async function getSessionExport(sessionId: string, format: SessionExportFormat) {
  const response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/export?format=${format}`, {
    credentials: 'same-origin', cache: 'no-store',
  })
  if (response.status !== 200) throw new Error(`Session export failed (${response.status})`)
  const disposition = response.headers.get('Content-Disposition')
  const encodedFilename = disposition?.match(/^attachment;.*;\s*filename\*=UTF-8''([^;\s]+)$/i)?.[1]
  if (!encodedFilename) throw new Error('Session export has no attachment filename')
  const filename = decodeURIComponent(encodedFilename)
  const file = await response.blob()
  if (!file.size) throw new Error('Session export is empty')
  return { filename, file }
}

const schedulesPath = '/api/schedules'
const schedulePath = (id: string) => `${schedulesPath}/${encodeURIComponent(id)}`
const isTimestamp = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(new Date(value).getTime())

function isTimeZone(value: unknown): value is string {
  if (typeof value !== 'string') return false
  try { return Boolean(new Intl.DateTimeFormat('en', { timeZone: value })) }
  catch { return false }
}

function isSchedule(value: unknown): value is ScheduleView {
  if (!record(value) || !record(value.schedule)) return false
  const rule = value.schedule
  return typeof value.id === 'string' && typeof value.sessionId === 'string' && typeof value.workspaceId === 'string'
    && typeof value.prompt === 'string' && isTimeZone(value.timezone)
    && (value.status === 'enabled' || value.status === 'paused') && (value.sessionMode === 'reuse' || value.sessionMode === 'new')
    && (value.nextRunAt === null || isTimestamp(value.nextRunAt))
    && typeof rule.time === 'string' && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(rule.time)
    && (rule.kind === 'daily' || rule.kind === 'weekdays' || (rule.kind === 'weekly' && Array.isArray(rule.weekdays)
      && rule.weekdays.length > 0 && rule.weekdays.every(day => Number.isInteger(day) && day >= 1 && day <= 7)))
}

export async function getSchedules(signal: AbortSignal) {
  return (await requestView(schedulesPath, 'schedule.title',
    (value): value is { schedules: ScheduleView[] } => record(value) && Array.isArray(value.schedules) && value.schedules.every(isSchedule),
    { signal })).schedules
}

export async function getScheduleRuns(id: string, signal: AbortSignal) {
  return (await requestView(`${schedulePath(id)}/runs`, 'schedule.runs',
    (value): value is { runs: ScheduledRunView[] } => record(value) && Array.isArray(value.runs)
      && value.runs.every(run => record(run) && typeof run.id === 'string' && run.scheduleId === id
        && isTimestamp(run.scheduledAt) && isTimestamp(run.claimedAt)
        && typeof run.status === 'string' && ['pending', 'submitting', 'accepted', 'skipped', 'failed', 'unknown'].includes(run.status)
        && (run.reason === undefined || typeof run.reason === 'string')
        && (run.errorCode === undefined || run.errorCode === 'schedule_model_invalid')
        && (run.sessionId === undefined || typeof run.sessionId === 'string')
        && (run.runId === undefined || typeof run.runId === 'string')
        && (run.acceptedAt === undefined || isTimestamp(run.acceptedAt))
        && (run.runStatus === undefined || typeof run.runStatus === 'string' && ['running', 'completed', 'failed', 'aborted', 'interrupted'].includes(run.runStatus))),
    { signal })).runs
}

export async function updateSchedule(id: string, patch: SchedulePatch) {
  return (await requestView(schedulePath(id), 'schedule.title',
    (value): value is { schedule: ScheduleView } => record(value) && isSchedule(value.schedule) && value.schedule.id === id,
    { ...putJson(patch), method: 'PATCH', signal: AbortSignal.timeout(10_000) })).schedule
}

export const deleteSchedule = (id: string) => requestView(schedulePath(id), 'schedule.title',
  (value): value is undefined => value === undefined, { method: 'DELETE', signal: AbortSignal.timeout(10_000) })

const jobsPath = (sessionId: string) => `/api/sessions/${encodeURIComponent(sessionId)}/jobs`

export const getBashJobs = async (sessionId: string, signal: AbortSignal) => (await requestView(jobsPath(sessionId), 'background.title',
  (value): value is BashJobsView => record(value) && value.sessionId === sessionId && Array.isArray(value.jobs)
    && value.jobs.every(job => record(job) && typeof job.jobId === 'string' && !!job.jobId && typeof job.command === 'string' && job.status === 'running')
    && new Set(value.jobs.map(job => job.jobId)).size === value.jobs.length,
  { signal })).jobs

export const stopBashJob = (sessionId: string, jobId: string) => requestView(`${jobsPath(sessionId)}/${encodeURIComponent(jobId)}/stop`, 'background.stop',
  (value): value is StopBashJobResult => record(value) && value.sessionId === sessionId && record(value.job) && value.job.jobId === jobId
    && typeof value.job.command === 'string' && (value.job.status === 'exited' || value.job.status === 'stopped' || value.job.status === 'failed')
    && (value.job.exitCode === null || Number.isInteger(value.job.exitCode))
    && (value.job.signal === null || typeof value.job.signal === 'string')
    && (value.job.reason === undefined || typeof value.job.reason === 'string'),
  { method: 'POST', signal: AbortSignal.timeout(10_000) })

export const getWebSettings = () => requestView('/api/web/settings', 'request.web', webSettings)
export const saveWebSettings = (selection: Pick<WebSettingsView, 'searchProvider' | 'fetchProvider'>) =>
  requestView('/api/web/settings', 'request.web', webSettings, putJson(selection))
export const saveWebApiKey = (providerId: string, apiKey: string) =>
  requestView(`/api/web/providers/${encodeURIComponent(providerId)}`, 'request.web', webSettings, putJson({ apiKey }), apiKey)
export const deleteWebApiKey = (providerId: string) =>
  requestView(`/api/web/providers/${encodeURIComponent(providerId)}`, 'request.web', webSettings, { method: 'DELETE' })

const composioSettingsPath = '/api/settings/composio'
const composioSettings = (value: unknown): value is ComposioSettingsView =>
  record(value) && typeof value.configured === 'boolean'

export const getComposioSettings = (signal?: AbortSignal) =>
  requestView(composioSettingsPath, 'apps.composio', composioSettings, { signal })

export const saveComposioApiKey = (apiKey: string) =>
  requestView(composioSettingsPath, 'apps.composio', composioSettings, putJson({ apiKey }), apiKey)

const appsPath = '/api/app-connections'
const appPath = (id: string) => `${appsPath}/${encodeURIComponent(id)}`
const appStatuses = ['disconnected', 'connecting', 'enabled', 'disabled', 'disconnect_pending'] satisfies AppConnectionView['status'][]
const appErrors = ['connection_failed', 'authorization_expired', 'cleanup_failed', 'revoke_failed', 'configuration_required'] satisfies NonNullable<AppConnectionView['error']>[]

function appConnection(value: unknown): value is AppConnectionView {
  if (!record(value)) return false
  const { progress } = value
  return typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.hasAccount === 'boolean' && typeof value.cleanupPending === 'boolean'
    && (value.enabled === undefined || typeof value.enabled === 'boolean')
    && appStatuses.some(status => status === value.status)
    && (value.error === undefined || appErrors.some(error => error === value.error))
    && (value.attemptId === undefined || typeof value.attemptId === 'string')
    && (progress === undefined || record(progress) && (progress.phase === 'starting' || progress.phase === 'preparing'
      || progress.phase === 'authorizing' && Number.isSafeInteger(progress.expiresAt)))
}

function appConnectionStart(value: unknown): value is AppConnectionStart {
  if (!record(value) || !appConnection(value.app)) return false
  const authorization = value.authorization
  if (authorization === undefined) return true
  if (!record(authorization) || typeof authorization.attemptId !== 'string' || typeof authorization.url !== 'string') return false
  try {
    const url = new URL(authorization.url)
    const local = url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
    return (url.protocol === 'https:' || local) && !url.username && !url.password
  } catch { return false }
}

const postJson = (value: unknown): RequestInit => ({ ...putJson(value), method: 'POST' })

export const getAppConnections = async (signal?: AbortSignal) => (await requestView(appsPath, 'apps.title',
  (value): value is { apps: AppConnectionView[] } => record(value) && Array.isArray(value.apps) && value.apps.every(appConnection),
  { signal })).apps

export const startAppConnection = (id: string, attemptId: string, replaceAccount: boolean) =>
  requestView(`${appPath(id)}/connect`, 'apps.title', appConnectionStart,
    postJson({ attemptId, ...(replaceAccount && { replaceAccount: true }) }))

export const cancelAppConnection = (id: string, attemptId: string) =>
  requestView(`${appPath(id)}/cancel`, 'apps.title',
    (value): value is AppConnectionCancel => record(value) && appConnection(value.app)
      && (value.outcome === undefined || value.outcome === 'already_switched'),
    postJson({ attemptId }))

export const updateAppConnection = async (id: string, action: 'authorization-closed' | 'disable' | 'disconnect' | 'retry-cleanup', attemptId?: string) =>
  (await requestView(`${appPath(id)}/${action}`, 'apps.title',
    (value): value is { app: AppConnectionView } => record(value) && appConnection(value.app),
    postJson(attemptId ? { attemptId } : {}))).app

const mcpPath = '/api/mcp/servers'
const mcpServerPath = (id: string) => `${mcpPath}/${encodeURIComponent(id)}`
const mcpStatuses = [
  'not_connected', 'connecting', 'connected', 'connection_failed', 'authorization_required', 'authorizing', 'disconnected', 'recovering', 'disabled',
] satisfies McpServerView['status'][]
const mcpAuthorizationStatuses = [
  'succeeded', 'denied', 'expired', 'failed', 'cancelled',
] satisfies NonNullable<McpServerView['authorizationResults']>[number]['status'][]

function mcpServer(value: unknown): value is McpServerView {
  return record(value) && typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.enabled === 'boolean' && typeof value.hasCredential === 'boolean'
    && (value.transport === 'stdio'
      ? typeof value.command === 'string' && Array.isArray(value.args) && value.args.every(arg => typeof arg === 'string')
        && (value.cwd === undefined || typeof value.cwd === 'string')
      : (value.transport === 'http' || value.transport === undefined) && typeof value.url === 'string'
        && (value.authMode === 'token' || value.authMode === 'oauth'))
    && (value.clientId === undefined || typeof value.clientId === 'string')
    && (value.pluginId === undefined || typeof value.pluginId === 'string')
    && (value.pluginEnabled === undefined || typeof value.pluginEnabled === 'boolean')
    && (value.error === undefined || typeof value.error === 'string')
    && (value.attemptId === undefined || typeof value.attemptId === 'string')
    && (value.authorizationResults === undefined || Array.isArray(value.authorizationResults)
      && value.authorizationResults.every(result => record(result) && typeof result.attemptId === 'string'
        && mcpAuthorizationStatuses.some(status => status === result.status)))
    && mcpStatuses.some(status => status === value.status)
    && Array.isArray(value.tools) && value.tools.every(tool => record(tool) && typeof tool.name === 'string'
      && (tool.description === undefined || typeof tool.description === 'string'))
}

function mcpOAuthStart(value: unknown): value is McpOAuthStartView {
  if (!record(value) || typeof value.attemptId !== 'string') return false
  if (value.authorizationUrl === undefined) return true
  if (typeof value.authorizationUrl !== 'string') return false
  try {
    const url = new URL(value.authorizationUrl)
    return (url.protocol === 'https:' || url.protocol === 'http:') && !url.username && !url.password
  } catch { return false }
}

const requestMcp = <T>(path: string, validate: (value: unknown) => value is T, options?: RequestInit, secret?: string) =>
  requestView(path, 'settings.mcp', validate, { signal: AbortSignal.timeout(30_000), ...options }, secret)

export const getMcpServers = async () => (await requestMcp(mcpPath, (value): value is { servers: McpServerView[] } =>
  record(value) && Array.isArray(value.servers) && value.servers.every(mcpServer))).servers

export const saveMcpServer = (input: SaveMcpServerRequest, id?: string) =>
  requestMcp(id ? mcpServerPath(id) : mcpPath, mcpServer, { ...putJson(input), method: id ? 'PUT' : 'POST' }, ('token' in input ? input.token : undefined) ?? ('clientSecret' in input ? input.clientSecret : undefined))

export const enableMcpServer = (id: string, enabled: boolean) =>
  requestMcp(`${mcpServerPath(id)}/enabled`, mcpServer, putJson({ enabled }))

export const reconnectMcpServer = (id: string) =>
  requestMcp(`${mcpServerPath(id)}/reconnect`, mcpServer, { method: 'POST' })

export const deleteMcpServer = (id: string) => requestMcp(mcpServerPath(id),
  (value): value is { removed: true; error?: string } => record(value) && value.removed === true
    && (value.error === undefined || typeof value.error === 'string'), { method: 'DELETE' })

export const startMcpOAuth = (id: string) =>
  requestMcp(`${mcpServerPath(id)}/oauth`, mcpOAuthStart, { method: 'POST' })

export const cancelMcpOAuth = (id: string, attemptId: string) =>
  requestMcp(`${mcpServerPath(id)}/oauth/${encodeURIComponent(attemptId)}`, (value): value is undefined => value === undefined, { method: 'DELETE' })

const pluginsPath = '/api/plugins'
const pluginPath = (id: string) => `${pluginsPath}/${encodeURIComponent(id)}`

function managedSkill(value: unknown): value is ManagedSkillView {
  return record(value) && typeof value.id === 'string' && typeof value.name === 'string'
    && typeof value.description === 'string' && typeof value.enabled === 'boolean' && typeof value.available === 'boolean'
    && ['user-si', 'user-agents', 'plugin'].some(source => source === value.source)
    && (value.pluginId === undefined || typeof value.pluginId === 'string')
}

function pluginSource(value: unknown) {
  return record(value) && (value.kind === 'local' || value.kind === 'github') && typeof value.path === 'string'
    && (value.repository === undefined || typeof value.repository === 'string')
    && (value.revision === undefined || typeof value.revision === 'string')
    && (value.version === undefined || typeof value.version === 'string')
}

function pluginProgress(value: unknown, states: readonly string[]) {
  return value === undefined || record(value) && states.some(status => status === value.status)
    && (value.failure === undefined || value.failure === 'download' || value.failure === 'install')
    && (value.error === undefined || typeof value.error === 'string')
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string')
}

function pluginCopy(value: unknown) {
  return record(value) && typeof value.name === 'string' && typeof value.description === 'string'
    && (value.examples === undefined || strings(value.examples))
    && (value.capabilities === undefined || strings(value.capabilities))
}

function pluginView(value: unknown): value is PluginView {
  return record(value) && typeof value.id === 'string' && pluginCopy(value)
    && (value.english === undefined || pluginCopy(value.english))
    && (value.category === undefined || typeof value.category === 'string')
    && (value.publisher === undefined || typeof value.publisher === 'string')
    && (value.homepage === undefined || typeof value.homepage === 'string')
    && typeof value.available === 'boolean' && typeof value.installed === 'boolean' && typeof value.enabled === 'boolean'
    && pluginSource(value.source) && (value.package === undefined || pluginSource(value.package))
    && pluginProgress(value.installation, ['preparing', 'failed'])
    && pluginProgress(value.update, ['available', 'preparing', 'failed'])
    && Array.isArray(value.skills) && value.skills.every(managedSkill) && strings(value.connectors)
    && Array.isArray(value.mcp) && value.mcp.every(item => record(item) && typeof item.id === 'string'
      && typeof item.name === 'string' && (item.serverId === undefined || typeof item.serverId === 'string')
      && (item.error === undefined || typeof item.error === 'string')
      && (item.status === undefined || ['dependency_required', 'preparing', 'credential_required', 'failed'].some(status => status === item.status)))
}

export const getPlugins = async () => (await requestMcp(pluginsPath, (value): value is { plugins: PluginView[] } =>
  record(value) && Array.isArray(value.plugins) && value.plugins.every(pluginView))).plugins

async function changePlugin(path: string, options: RequestInit, secret?: string) {
  return (await requestMcp(path, (value): value is { plugin: PluginView } =>
    record(value) && pluginView(value.plugin), options, secret)).plugin
}

export const installPlugin = (id: string) => changePlugin(`${pluginPath(id)}/install`, { method: 'POST' })
export const updatePlugin = (id: string) => changePlugin(`${pluginPath(id)}/update`, { method: 'POST' })
export const enablePlugin = (id: string, enabled: boolean) => changePlugin(`${pluginPath(id)}/enabled`, putJson({ enabled }))

export const preparePluginMcp = (id: string, componentId: string, input: { confirm?: boolean; token?: string }) =>
  changePlugin(`${pluginPath(id)}/mcp/${encodeURIComponent(componentId)}/prepare`, { ...putJson(input), method: 'POST' }, input.token)

export const saveMcpToken = (id: string, token: string) =>
  requestMcp(`${mcpServerPath(id)}/token`, mcpServer, putJson({ token }), token)

export const deletePlugin = (id: string) => requestMcp(pluginPath(id),
  (value): value is { removed: true; error?: string } => record(value) && value.removed === true
    && (value.error === undefined || typeof value.error === 'string'), { method: 'DELETE' })

const skillPath = (id: string) => `/api/skills/${encodeURIComponent(id)}`
export const getPersonalSkills = async () => (await requestView('/api/skills/personal', 'plugins.personalSkills',
  (value): value is { skills: ManagedSkillView[] } => record(value) && Array.isArray(value.skills) && value.skills.every(managedSkill))).skills

export const getSkill = (id: string, signal: AbortSignal) => requestView(skillPath(id), 'plugins.skills',
  (value): value is ManagedSkillView & { body: string } => managedSkill(value) && typeof (value as { body?: unknown }).body === 'string', { signal })
export const enableSkill = (id: string, enabled: boolean) =>
  requestView(`${skillPath(id)}/enabled`, 'plugins.skills', managedSkill, putJson({ enabled }))

export type StopSessionResult = { stopped: number; completed: number; unconfirmed: number }
export const stopSession = (sessionId: string) => requestView(`/api/sessions/${encodeURIComponent(sessionId)}/stop`, 'chat.stopCommand',
  (value): value is StopSessionResult => record(value) && [value.stopped, value.completed, value.unconfirmed]
    .every(count => typeof count === 'number' && Number.isSafeInteger(count) && count >= 0),
  { method: 'POST', signal: AbortSignal.timeout(30_000) })

export const stopSubagent = (sessionId: string, childId: string, runId: string) => requestView(
  `/api/sessions/${encodeURIComponent(sessionId)}/subagents/${encodeURIComponent(childId)}/stop`, 'background.stop',
  (value): value is { status: string } => record(value) && ['running', 'completed', 'failed', 'aborted', 'interrupted'].includes(value.status as string),
  { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ runId }), signal: AbortSignal.timeout(30_000) })

export async function abortMessage(input: AbortRequest): Promise<AbortResult> {
  let response: Response
  try { response = await fetch('/api/abort', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input) }) }
  catch { throw new RequestError({ key: 'request.abortNetwork' }) }
  if (response.status === 401) throw new RequestError({ key: 'request.unauthorized' })
  if (response.status === 403) throw new RequestError({ key: 'request.forbidden' })
  let value: unknown
  try { value = await response.json() } catch { value = null }
  if (!response.ok) throw new RequestError({ key: 'request.abortFailed', detail: record(value) && typeof value.error === 'string' ? value.error : undefined })
  if (response.status !== 200 || !record(value) || value.sessionId !== input.sessionId || value.runId !== input.runId || typeof value.handled !== 'boolean') {
    throw new RequestError({ key: 'request.abortInvalid' })
  }
  return value as AbortResult
}

async function postSubmission(path: string, input: SubmitMessageRequest | StartSessionRequest, signal?: AbortSignal) {
  let response: Response
  try { response = await fetch(path, { ...putJson(input), method: 'POST', credentials: 'same-origin', cache: 'no-store', ...(signal && { signal }) }) }
  catch { throw new RequestError({ key: 'request.sendNetwork' }) }
  let value: unknown
  try { value = await response.json() } catch { value = null }
  const code = record(value) ? value.code : undefined
  if (record(value) && isModelInteractionErrorCode(value.errorCode)) {
    throw Object.assign(new RequestError({ key: `model.error.${value.errorCode}`, status: response.status }), { status: response.status })
  }
  if (code === 'save_rejected' || code === 'save_unconfirmed' || code === 'model_selection_changed') {
    const key = code === 'model_selection_changed' ? 'model.selectionChanged' : code === 'save_unconfirmed' ? 'save.unconfirmed' : 'request.saveFailed'
    const detail = code !== 'model_selection_changed' && record(value) && typeof value.error === 'string' ? value.error : undefined
    throw Object.assign(new RequestError({ key, detail }), { status: response.status, code })
  }
  if (response.status >= 400 && response.status < 500) {
    const { status } = response
    const key = status === 401 ? 'request.unauthorized' : status === 403 ? 'request.forbidden' : status === 409 ? 'request.busy' : 'request.sendRejected'
    const detail = status !== 401 && status !== 403 && record(value) && typeof value.error === 'string' ? value.error : undefined
    throw Object.assign(new RequestError({ key, detail, status }), { status })
  }
  if (response.status !== 202) throw new RequestError({ key: 'request.sendInvalid' })
  return value
}

function acceptedSubmission(value: unknown, sessionId: string, clientMessageId: string, kind: SubmitMessageAccepted['kind']): value is SubmitMessageAccepted {
  return record(value) && value.sessionId === sessionId && value.clientMessageId === clientMessageId
    && value.kind === kind && typeof value[kind === 'compaction' ? 'compactionId' : 'userMessageId'] === 'string'
    && !!value[kind === 'compaction' ? 'compactionId' : 'userMessageId']
    && Number.isSafeInteger(value.acceptedSeq) && (value.acceptedSeq as number) >= 0
}

function handledSubmission(value: unknown, id: string, key: 'sessionId' | 'draftSessionId', sessionId: string) {
  return record(value) && value.kind === 'handled' && value.clientMessageId === id && value[key] === sessionId
    && Array.isArray(value.notices) && value.notices.every(extensionNotice)
    ? { kind: 'handled' as const, clientMessageId: id, notices: value.notices } : undefined
}

export async function submitMessage(input: SubmitMessageRequest): Promise<SubmitMessageResult> {
  const awaitsReceipt = input.attachmentIds?.length || input.referenceSessionIds?.length || ['/plan', '/plan off'].includes(input.text.trim())
  const value = await postSubmission('/api/messages', input, awaitsReceipt ? AbortSignal.timeout(10_000) : undefined)
  const handled = input.text.trim() !== '/compact' && handledSubmission(value, input.clientMessageId, 'sessionId', input.sessionId)
  if (handled) return { ...handled, sessionId: input.sessionId }
  const isCompaction = input.text.trim() === '/compact'
  if (!isCompaction && record(value) && (value.kind === 'queued' || value.kind === 'steering')
    && value.sessionId === input.sessionId && value.clientMessageId === input.clientMessageId
    && typeof value.acceptedSeq === 'number' && Number.isSafeInteger(value.acceptedSeq) && value.acceptedSeq >= 0) {
    return { kind: value.kind, sessionId: input.sessionId, clientMessageId: input.clientMessageId, acceptedSeq: value.acceptedSeq }
  }
  if (!acceptedSubmission(value, input.sessionId, input.clientMessageId, isCompaction ? 'compaction' : 'message')) {
    throw new RequestError({ key: 'request.sendInvalid' })
  }
  return value
}

export function updateQueuedMessage(sessionId: string, messageId: string, action: QueueAction) {
  const statuses: QueueResult['status'][] = ['queued', 'steering', 'started', 'deleted', 'delivered', 'undelivered', 'missing', 'unavailable']
  return requestView(`/api/sessions/${encodeURIComponent(sessionId)}/queue/${encodeURIComponent(messageId)}`, 'queue.label',
    (value): value is QueueResult => record(value) && statuses.some(status => status === value.status),
    { ...(action.action === 'delete' ? { method: 'DELETE' } : { ...putJson(action), method: 'PATCH' }), signal: AbortSignal.timeout(10_000) })
}

export function controlGoal(sessionId: string, input: GoalControlInput) {
  return requestView(`/api/sessions/${encodeURIComponent(sessionId)}/goal/control`, 'goal.label',
    (value): value is { goal: GoalView | null } => record(value) && goalView(value.goal),
    { ...putJson(input), method: 'POST', signal: AbortSignal.timeout(10_000) })
}

export function replyToQuestions(sessionId: string, batchId: string, replyId: string, answers: QuestionAnswer[]) {
  return requestView(`/api/sessions/${encodeURIComponent(sessionId)}/questions/${encodeURIComponent(batchId)}/reply`, 'question.submit',
    (value): value is QuestionReply =>
      record(value) && (value.kind === 'answered' || value.kind === 'late' || value.kind === 'closed') && value.replyId === replyId,
    { ...putJson({ replyId, answers }), method: 'POST', signal: AbortSignal.timeout(10_000) })
}

const isQuestionWait = (value: unknown): value is QuestionWaitSettings => record(value) && (value.timeout === 120 || value.timeout === -1)

export function getQuestionWait() {
  return requestView('/api/settings/question-wait', 'question.setting', isQuestionWait)
}

export function saveQuestionWait(timeout: QuestionWaitSettings['timeout']) {
  return requestView('/api/settings/question-wait', 'question.setting', isQuestionWait,
    { ...putJson({ timeout }), signal: AbortSignal.timeout(10_000) })
}

export async function startSession(input: StartSessionRequest): Promise<StartSessionResult> {
  const value = await postSubmission('/api/sessions/start', input, AbortSignal.timeout(10_000))
  const draftSessionId = input.draftSessionId ?? input.clientMessageId
  const handled = handledSubmission(value, input.clientMessageId, 'draftSessionId', draftSessionId)
  if (handled) return { ...handled, draftSessionId }
  if (!record(value) || !sessionSummary(value.session) || value.session.id !== draftSessionId || value.session.workspaceId !== input.workspaceId
    || !acceptedSubmission(value.accepted, value.session.id, input.clientMessageId, 'message')) {
    throw new RequestError({ key: 'request.firstInvalid' })
  }
  return { session: value.session, accepted: value.accepted }
}

export type { MessageAttachment as Attachment } from '@agent-learning/server/protocol'
export type AttachmentScope = { sessionId: string } | { workspaceId: string; draftSessionId: string }
export const attachmentPath = (id: string) => `/api/attachments/${encodeURIComponent(id)}`

export function uploadAttachment(scope: AttachmentScope, file: File, signal: AbortSignal) {
  return requestView(`/api/attachments?${new URLSearchParams(scope)}`, 'attachment.uploadFailed',
    messageAttachment,
    { method: 'POST', headers: { 'X-Attachment-Name': encodeURIComponent(file.name) }, body: file, signal })
}

export function createSession(workspaceId: string, permissionMode: PermissionMode) {
  return requestView('/api/sessions', 'chat.create', sessionSummary, {
    ...putJson({ workspaceId, permissionMode }), method: 'POST', signal: AbortSignal.timeout(10_000),
  })
}

export type PlanReviewAction = 'approve' | 'discuss'
export async function reviewPlan(sessionId: string, planId: string, action: PlanReviewAction) {
  let response: Response
  try {
    response = await fetch(`/api/sessions/${encodeURIComponent(sessionId)}/plan/review`, {
      ...putJson({ planId, action }), method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new RequestError({ key: 'request.network' })
  }
  if (response.ok) return
  const value: unknown = await response.json().catch(() => null)
  throw new RequestError({
    key: 'plan.reviewFailed',
    status: record(value) && value.code === 'save_rejected' ? undefined : response.status,
    detail: record(value) && typeof value.error === 'string' ? value.error : undefined,
  })
}

export type FileScope = `session:${string}` | `workspace:${string}`

function fileBase(scope: FileScope) {
  const kind = scope.startsWith('session:') ? 'sessions' : 'workspaces'
  return `/api/${kind}/${encodeURIComponent(scope.slice(scope.indexOf(':') + 1))}/files`
}

export function sessionFileUrl(scope: FileScope, action: 'list' | 'metadata' | 'content' | 'download', path: string, options?: {
  image?: boolean; version?: string; imageRevision?: number
}) {
  const query = new URLSearchParams({ path })
  if (options?.image) query.set('image', '1')
  if (options?.version) query.set('v', options.version)
  if (options?.imageRevision) query.set('r', String(options.imageRevision))
  return `${fileBase(scope)}/${action}?${query}`
}

const sessionFileErrors = new Set([
  'outside_workspace', 'invalid_path', 'not_found', 'symlink', 'not_file', 'protected_path', 'unreadable', 'too_large',
  'unsupported_content', 'open_blocked', 'open_failed', 'changed', 'invalid_origin', 'request_failed',
] satisfies SessionFileErrorCode[])

async function requestSessionFile(path: string, signal: AbortSignal, options?: RequestInit) {
  const response = await fetch(path, { credentials: 'same-origin', cache: 'no-store', ...options, signal })
  if (response.ok) return response
  const error: unknown = await response.json().catch(() => undefined)
  if (record(error) && typeof error.code === 'string' && sessionFileErrors.has(error.code as SessionFileErrorCode)) {
    throw new RequestError({ key: `file.error.${error.code as SessionFileErrorCode}`, status: response.status })
  }
  throw new RequestError({ key: response.status === 401 ? 'request.unauthorized'
    : response.status === 403 ? 'request.forbidden' : 'file.error.request_failed', status: response.status })
}

export async function getDirectoryListing(scope: FileScope, path: string, signal: AbortSignal): Promise<DirectoryListing> {
  const response = await requestSessionFile(sessionFileUrl(scope, 'list', path), signal)
  const value: unknown = await response.json()
  if (!record(value) || typeof value.path !== 'string' || !value.path.startsWith('/') || typeof value.truncated !== 'boolean'
    || !Array.isArray(value.entries) || !value.entries.every(entry => record(entry) && typeof entry.name === 'string'
      && entry.name && entry.name !== '.' && entry.name !== '..' && !entry.name.includes('/')
      && (entry.kind === 'directory' || entry.kind === 'file'))) {
    throw new RequestError({ key: 'file.error.request_failed' })
  }
  return value as DirectoryListing
}

export async function getSessionFileMetadata(scope: FileScope, path: string, signal: AbortSignal): Promise<SessionFileMetadata> {
  const response = await requestSessionFile(sessionFileUrl(scope, 'metadata', path), signal)
  const value: unknown = await response.json()
  if (!record(value) || typeof value.path !== 'string' || !value.path.startsWith('/') || typeof value.name !== 'string' ||
    typeof value.version !== 'string' || typeof value.size !== 'number' || !Number.isSafeInteger(value.size) || value.size < 0 ||
    typeof value.canOpen !== 'boolean' || typeof value.desktopAvailable !== 'boolean' ||
    !['markdown', 'text', 'image', 'external', 'unsupported'].some(kind => kind === value.kind)) {
    throw new RequestError({ key: 'file.error.request_failed' })
  }
  return value as SessionFileMetadata
}

export async function getSessionFileContent(scope: FileScope, file: SessionFileMetadata, signal: AbortSignal) {
  const image = file.kind === 'image'
  const response = await requestSessionFile(sessionFileUrl(scope, 'content', file.path, { image, version: file.version }), signal)
  return image ? response.blob() : response.text()
}

export async function actOnSessionFile(scope: FileScope, action: 'open' | 'reveal', path: string, signal: AbortSignal): Promise<SessionFileActionResult> {
  const response = await requestSessionFile(`${fileBase(scope)}/${action}`, signal, postJson({ path }))
  const value: unknown = await response.json()
  const expected = action === 'open' ? 'opened' : 'revealed'
  if (record(value)) {
    if (value.status === 'download') return { status: 'download' }
    if (value.status === expected) return { status: expected }
  }
  throw new RequestError({ key: 'file.error.request_failed' })
}
