import { isModelId, isModelProviderId, type ModelInteractionErrorCode } from '@agent-learning/model/selection'
import { createServer, validateHeaderValue, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { existsSync } from 'node:fs'
import { readFile, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, extname, join, resolve, sep } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import { WebSocketServer, WebSocket } from 'ws'
import {
  AgentSession, SessionSubmitError, Sessions, SessionStore, SessionReadError, SessionWriteError, ToolRuntime, createTools, createWebTools, discoverSkills, isPermissionMode, loadExtensions,
  AttachmentInputError, SessionAttachments, ATTACHMENT_TTL_MS, MAX_ATTACHMENT_UPLOAD_BYTES,
  McpManager, McpSettingsError, AppConnections, type AppConnectionOptions, MemoryStore, MemoryStoreError, PluginManager, type PluginManagerOptions,
  type AttachmentScope, type ConversationMessage, type ExtensionEntry, type PermissionMode, type QuestionWaitSettings, type SessionPersistence, type SessionSubscriptionEvent, type WebProvider,
} from '@agent-learning/coding-agent'
import { Credentials, OAuthReplacementRequiredError, loadOrCreateBrowserSecret } from '@agent-learning/credentials'
import {
  cleanupSessionResources, createModelStream, EndpointDiscoveryError, isAvailableModelSelection, ModelRegistry, ModelsConfigError,
  type AssistantMessage, type ModelSelection, type ToolCall,
} from '@agent-learning/model'
import { ScheduleError, ScheduleRunner, Schedules, type ScheduledPlan, type ScheduledRun, type ScheduledSubmission } from '@agent-learning/scheduler'
import { pickDirectory, type DirectoryPicker } from '../directory-picker.js'
import { Workspaces, WorkspaceBindingError } from '../workspaces.js'
import { WebSettings } from '../web-settings.js'
import { isSettingsObject, readSettingsFile, updateSettingsFile } from '../settings-file.js'
import { createTavilyProvider } from '../web-providers.js'
import { BrowserAuth, trustedRequest } from './browser-auth.js'
import { listenOnLoopback } from './listen.js'
import { finishMcpOAuth, handleMcpSettings, isMcpOAuthCallback, isMcpSettingsPath, mcpClientMetadataDocuments } from './mcp.js'
import { handlePluginSettings, isPluginSettingsPath } from './plugins.js'
import { handleAppConnections, isAppConnectionPath } from './app-connections.js'
import { MemorySettings } from './memory.js'
import { ModelSettings } from './model-settings.js'
import { ModelOAuth, ModelOAuthError } from './model-oauth.js'
import { classifyScheduleHandoffError } from './schedule-handoff.js'
import { formatSessionExport, isSessionExportFormat } from './session-export.js'
import { listDirectory } from './directory-listing.js'
import { desktopSessionFile, downloadSessionFile, fileContentCsp, SessionFileError, sessionFileContent, sessionFileMetadata, type FileDesktopExecutor } from './session-files.js'
import type { DeleteMemoryEntryView, MemorySettingsView, ProjectMemoriesView, ScheduleView, UserMemoryView } from './protocol.js'
import type { BashJobsView, StopBashJobResult, GoalControlInput, ClientFrame, ConversationMessage as BrowserMessage, LanguageSettings, PermissionSettings, SessionPermission, ServerFrame, StartSessionResult, StartSessionRequest, WorkspaceSkills } from './protocol.js'

type SessionTarget = {
  subscribe(signal: AbortSignal): AsyncIterable<SessionSubscriptionEvent>
} & Partial<Pick<AgentSession, 'submit' | 'abort' | 'close' | 'initialize' | 'selectModel' | 'selectPermissionMode' | 'reviewPlan' | 'getScheduledSettings' | 'submitScheduled' | 'updateQueue' | 'replyToQuestion' | 'freezeQueue' | 'controlGoal' | 'hasActiveWork'>>

type Notification = Exclude<ServerFrame, { subscriptionId: string } | { loginId: string } | { type: 'pong' }>['type']

function scheduleView({ creationRunId: _run, deleted: _deleted, ...plan }: ScheduledPlan): ScheduleView {
  return plan
}

function visibleToolCall({ thoughtSignature: _signature, namespace: _namespace, ...call }: ToolCall): ToolCall {
  return call
}

function visibleAssistant({ providerThinkingLevel: _effort, ...message }: AssistantMessage): AssistantMessage {
  return { ...message, content: message.content.map(block => {
    if (block.type === 'toolCall') return visibleToolCall(block)
    if (block.type === 'thinking') return { type: 'thinking', thinking: block.redacted ? '' : block.thinking }
    return { type: 'text', text: block.text }
  }) }
}

function browserMessage({ message, skillInvocation, references, toolDisplay, agentSource, ...stored }: ConversationMessage): BrowserMessage {
  const source = agentSource && { kind: agentSource.kind, sessionId: agentSource.sessionId, name: agentSource.name }
  const entry = { ...stored, ...(source && { agentSource: source }),
    ...(references && { references: references.map(({ sourceSessionId, label }) => ({ sourceSessionId, label })) }) }
  if (skillInvocation) {
    const { name, source, status } = skillInvocation
    return { ...entry, message, skillInvocation: status === 'loaded'
      ? { name, source, status } : { name, source, status, reason: skillInvocation.reason } }
  }
  if (message.role === 'assistant') return { ...entry, message: visibleAssistant(message) }
  if (message.role !== 'toolResult' || toolDisplay === undefined && !message.content.some(block => block.type === 'image')) return { ...entry, message }
  const content = message.content.flatMap((block, index) => block.type === 'text'
    ? [index === 0 && toolDisplay !== undefined ? { ...block, text: toolDisplay } : block] : [])
  return { ...entry, message: { ...message, content } }
}

type BrowserEvent = Omit<Extract<ServerFrame, { type: 'snapshot' }>, 'sessionId' | 'subscriptionId'>
  | Omit<Extract<ServerFrame, { type: 'update' }>, 'sessionId' | 'subscriptionId'>

function browserEvent(event: SessionSubscriptionEvent): BrowserEvent {
  if (event.type === 'snapshot') {
    return { ...event, snapshot: { ...event.snapshot,
      messages: event.snapshot.messages.filter(entry => entry.message.role !== 'system').map(browserMessage) } }
  }
  const { change } = event.update
  if (change.type === 'accepted') {
    return { ...event, update: { ...event.update, change: { ...change, user: browserMessage(change.user), ...(change.steering && { steering: change.steering.map(browserMessage) }) } } }
  }
  if (change.type === 'task') {
    return { ...event, update: { ...event.update, change: change.message
      ? { ...change, message: browserMessage(change.message) } : change } }
  }
  if (change.type === 'goal') {
    return { ...event, update: { ...event.update, change: change.conclusion
      ? { ...change, conclusion: browserMessage(change.conclusion) } : change } }
  }
  if (change.type !== 'model') return { ...event, update: { ...event.update, change } }
  const frame = change.event
  const visible = frame.type === 'done' || frame.type === 'replace' ? { ...frame, message: visibleAssistant(frame.message) }
    : frame.type === 'error' ? { ...frame, error: visibleAssistant(frame.error) }
    : frame.type === 'toolcall_end' ? { ...frame, toolCall: visibleToolCall(frame.toolCall) } : frame
  return { ...event, update: { ...event.update, change: { ...change, event: visible } } }
}

const siRoot = fileURLToPath(new URL('../../../../', import.meta.url))

export type WebServerOptions = {
  port?: number
  webRoot?: string
  browserSecretPath?: string
  modelAuthPath?: string
  modelsConfigPath?: string
  migrateLegacyModelProviders?: boolean
  modelRegistry?: ModelRegistry
  modelDiscoveryFetch?: typeof fetch
  workspacePath?: string
  sessionPath?: string
  webSettingsPath?: string
  memoryDirectory?: string
  globalContextDirectory?: string
  mcpConfigDirectory?: string
  mcpClientMetadataBaseUrl?: string
  appConnections?: AppConnectionOptions & { fetch?: ConstructorParameters<typeof McpManager>[2] }
  plugins?: Pick<PluginManagerOptions, 'fetch' | 'findChrome'> & { applicationRoot?: string; refreshOnStart?: boolean }
  skillHome?: string
  extensionsDirectory?: string
  directoryPicker?: DirectoryPicker
  fileDesktop?: FileDesktopExecutor | false
  webProviders?: WebProvider[]
  createSession?: (resolveDirectory: () => Promise<string>, persistence?: SessionPersistence, permissionMode?: PermissionMode) => SessionTarget
  modelOptions?: Parameters<typeof createModelStream>[1]
  compaction?: { triggerTokens: number; keepRecentTokens: number }
  now?: () => number
  sessionIdleMs?: number
}
const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' }
const maxBufferedBytes = 1024 * 1024
const fileRoute = /^\/api\/(sessions|workspaces)\/([^/]+)\/files\/(list|metadata|content|download|open|reveal)$/
const responseSecurityHeaders = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
}
const memoryErrorStatus: Partial<Record<string, number>> = {
  version_conflict: 409, capacity_exceeded: 422, invalid_request: 400,
}
class InputError extends Error {
  constructor(readonly status: number, message: string, readonly errorCode?: ModelInteractionErrorCode) { super(message) }
}
async function readJson(req: IncomingMessage): Promise<unknown> {
  if (req.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
    req.resume()
    throw new InputError(415, '请使用 JSON 提交请求')
  }
  const bytes = await readBody(req, 64 * 1024, '请求过大')
  try { return JSON.parse(bytes.toString('utf8')) }
  catch { throw new InputError(400, '请求必须是有效 JSON') }
}
async function readBody(req: IncomingMessage, limit: number, message: string): Promise<Buffer> {
  if (Number(req.headers['content-length']) > limit) { req.resume(); throw new InputError(413, message) }
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > limit) { req.resume(); throw new InputError(413, message) }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size)
}
function validId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 128 && !!value.trim()
}
function checkedPathId(segment: string): string {
  let id: string
  try { id = decodeURIComponent(segment) }
  catch { throw new InputError(400, '编号无效') }
  if (!validId(id)) throw new InputError(400, '编号无效')
  return id
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
function sourceIds(value: unknown, validate: (id: string) => boolean): string[] {
  if (!Array.isArray(value) || !value.every(id => validId(id) && validate(id))) {
    throw new InputError(400, '附件或会话引用编号无效')
  }
  return [...new Set(value as string[])]
}
async function messageInput(req: IncomingMessage, target: 'sessionId' | 'workspaceId') {
  const value = await readJson(req)
  const targetLabel = target === 'sessionId' ? '会话' : '工作区'
  const targetId = value && typeof value === 'object' ? (value as Record<string, unknown>)[target] : undefined
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => ![target, 'text', 'modelId', 'provider', 'reasoningEffort', 'directoryVersion', 'clientMessageId', 'attachmentIds', 'referenceSessionIds'].includes(key)
    && !(target === 'workspaceId' && ['permissionMode', 'draftSessionId'].includes(key))
    && !(target === 'sessionId' && key === 'mode'))
    || !validId(targetId)
    || !('text' in value) || typeof value.text !== 'string'
    || !('modelId' in value) || !isModelId(value.modelId)
    || ('provider' in value && !isModelProviderId(value.provider))
    || ('reasoningEffort' in value && (!('provider' in value) || !validId(value.reasoningEffort)))
    || ('directoryVersion' in value && value.directoryVersion !== 1)
    || ('mode' in value && value.mode !== 'steer')
    || !('clientMessageId' in value) || !validId(value.clientMessageId)) {
    throw new InputError(400, `请提交原文、模型、有效临时编号和${targetLabel}编号`)
  }
  const permissionMode = 'permissionMode' in value ? value.permissionMode : undefined
  if (permissionMode !== undefined && !isPermissionMode(permissionMode)) throw new InputError(400, '权限模式无效')
  const draftSessionId = 'draftSessionId' in value ? value.draftSessionId : undefined
  if (draftSessionId !== undefined && (typeof draftSessionId !== 'string' || !uuid.test(draftSessionId))) throw new InputError(400, '草稿会话编号无效')
  const attachmentIds = 'attachmentIds' in value ? sourceIds(value.attachmentIds, id => uuid.test(id)) : []
  const referenceSessionIds = 'referenceSessionIds' in value ? sourceIds(value.referenceSessionIds, () => true) : []
  if (!value.text.trim() && !attachmentIds.length) throw new InputError(400, '请填写原文或添加附件')
  return { targetId, permissionMode, draftSessionId, message: { clientMessageId: value.clientMessageId, modelId: value.modelId, text: value.text,
    ...(attachmentIds.length && { attachmentIds }), ...(referenceSessionIds.length && { referenceSessionIds }),
    ...('mode' in value && value.mode === 'steer' && { mode: 'steer' as const }),
    ...('provider' in value && { provider: value.provider as string }),
    ...('directoryVersion' in value && value.directoryVersion === 1 && { directoryVersion: 1 as const }),
    ...('reasoningEffort' in value && { reasoningEffort: value.reasoningEffort as ModelSelection['reasoningEffort'] }), } }
}
function validFrame(value: unknown): value is ClientFrame {
  if (!value || typeof value !== 'object') return false
  const frame = value as Partial<ClientFrame>
  switch (frame.type) {
    case 'ping': return validId(frame.probeId)
    case 'subscribe': return validId(frame.subscriptionId) && validId(frame.sessionId)
    case 'unsubscribe': return validId(frame.subscriptionId)
    case 'subscribe_model_oauth':
    case 'unsubscribe_model_oauth': return typeof frame.loginId === 'string' && uuid.test(frame.loginId)
    default: return false
  }
}

export class WebServer {
  private sessions!: Sessions<SessionTarget>
  private runtime!: ToolRuntime
  private store?: SessionStore
  private schedules?: Schedules
  private scheduleRunner?: ScheduleRunner
  private server?: Server
  private ws?: WebSocketServer
  private heartbeat?: ReturnType<typeof setInterval>
  private listenOrigin?: string
  private auth?: BrowserAuth
  private readonly disposers = new Map<WebSocket, () => void>()
  private closing?: Promise<void>
  private readonly credentials: Credentials
  private readonly modelRegistry: ModelRegistry
  private readonly modelSettings: ModelSettings
  private modelOAuth: ModelOAuth
  private readonly workspaces: Workspaces
  private readonly sessionPath: string
  private readonly mcpConfigDirectory: string
  private readonly protectedFilePaths: string[]
  private readonly attachments: SessionAttachments
  private attachmentCleanup?: ReturnType<typeof setInterval>
  private readonly memorySettings: MemorySettings
  private readonly memoryStore: MemoryStore
  private readonly webSettings: WebSettings
  private selection?: AbortController
  private stopWatching?: () => void
  private mcp?: McpManager
  private appConnections?: AppConnections
  private plugins?: PluginManager
  private stopWatchingMcp?: () => void

  constructor(private readonly options: WebServerOptions = {}) {
    this.credentials = new Credentials(options.modelAuthPath)
    const webProviders = options.webProviders ?? [createTavilyProvider(this.credentials)]
    this.modelRegistry = options.modelRegistry ?? new ModelRegistry({ credentials: this.credentials, filename: options.modelsConfigPath })
    this.modelRegistry.reserveProviderIds(['composio', ...webProviders.map(provider => provider.id)])
    this.modelSettings = new ModelSettings(this.modelRegistry, this.credentials, () => this.notify('models_changed'),
      () => this.store?.getDefaultSelection(), provider => this.modelOAuth.beginCredentialWrite(provider))
    this.modelOAuth = this.createModelOAuth()
    const appData = options.globalContextDirectory ?? (options.webSettingsPath ? dirname(options.webSettingsPath) : join(homedir(), '.agent-learning'))
    const memoryDirectory = options.memoryDirectory ?? join(appData, 'memory')
    this.memoryStore = new MemoryStore(memoryDirectory, options.now)
    this.memorySettings = new MemorySettings(options.webSettingsPath)
    this.workspaces = new Workspaces(options.workspacePath)
    this.sessionPath = options.sessionPath ?? join(homedir(), '.agent-learning', 'sessions.sqlite')
    this.mcpConfigDirectory = options.mcpConfigDirectory ?? dirname(resolve(this.credentials.filename))
    this.protectedFilePaths = [
      memoryDirectory, this.credentials.filename, this.credentials.migrationBackupPath, this.modelRegistry.filename,
      this.sessionPath, this.sessionPath + '-wal', this.sessionPath + '-shm', this.sessionPath + '-journal', this.sessionPath + '.files',
      ...['mcp-auth.json', 'mcp.json', 'app-connections.json', 'plugins', 'cache'].map(name => join(this.mcpConfigDirectory, name)),
      ...[options.browserSecretPath, options.globalContextDirectory, options.mcpConfigDirectory,
        options.webSettingsPath, options.workspacePath].filter((path): path is string => path !== undefined),
    ]
    this.attachments = new SessionAttachments(resolve(this.sessionPath + '.files', 'attachments'))
    this.webSettings = new WebSettings(webProviders, this.credentials, options.webSettingsPath)
  }
  private createModelOAuth() {
    return new ModelOAuth(this.modelRegistry, provider => this.modelSettings.refreshAndPublish(provider))
  }

  private createSessions(extensions: readonly ExtensionEntry[]) {
    const runtime = this.runtime = new ToolRuntime(id => this.sessions.activityChanged(id))
    const toolResultsRoot = resolve(this.sessionPath + '.files', 'tool-results')
    const stream = createModelStream(this.modelRegistry, this.options.modelOptions)
    return new Sessions<SessionTarget>({
      resolveDirectory: id => this.workspaces.resolveDirectory(id),
      store: this.store,
      modelRegistry: this.modelRegistry,
      ...(!this.options.createSession && { subagents: {
        home: this.options.skillHome, models: () => this.modelDiscovery(),
        projectEnabled: id => this.workspaces.getProjectAgentsEnabled(id),
        stopBash: ids => runtime.stopSessionJobs(ids),
      } }),
      getDefaultPermissionMode: () => this.readDefaultPermissionMode(),
      createSession: this.options.createSession ?? ((resolveDirectory, persistence, permissionMode, sessionId) => new AgentSession({
        resolveDirectory, persistence, permissionMode, sessionId, extensions, modelRegistry: this.modelRegistry, stream, subagents: () => this.sessions.subagents, discoverModels: () => this.modelDiscovery(),
        toolResultsRoot,
        tools: (cwd, fileVersions) => createTools(runtime, createWebTools(this.webSettings, runtime, sessionId), cwd, sessionId, toolResultsRoot, fileVersions, this.protectedFilePaths),
        compaction: this.options.compaction,
        mcp: this.mcp, pluginSkills: () => this.plugins?.skillSnapshot(), questionWait: () => this.readQuestionWaitSettings(),
        memory: {
          store: this.memoryStore,
          settings: () => this.memorySettings.read(true),
        },
        ...(this.schedules && { manageSchedule: (owner, input) => {
          if (!this.schedules) throw new InputError(503, 'Schedule service temporarily unavailable')
          const { outcome, ...plan } = this.schedules.manageFromChat(owner, input)
          return { ...scheduleView(plan), outcome }
        } }),
        onScheduledRunFinished: id => this.scheduleRunner?.finished(id),
        onActivityChanged: () => { if (sessionId) this.sessions.activityChanged(sessionId) },
        onSessionActivityChanged: () => this.notify('session_activity_changed'),
        titleStream: stream, onTitleChanged: () => this.notify('sessions_changed'), attachments: this.attachments,
        referenceDirectory: resolve(this.sessionPath + '.files', 'references'),
        isWorkspaceRegistered: id => this.workspaces.isRegistered(id),
        resolveWorkspaceDirectory: id => this.workspaces.resolveDirectory(id),
        globalContextDirectory: this.options.globalContextDirectory ?? join(homedir(), '.agent-learning'),
        skillHome: this.options.skillHome,
        documentationRoot: existsSync(resolve(siRoot, 'README.md')) && existsSync(resolve(siRoot, 'web/README.md')) ? siRoot : undefined,
      })),
      closeTools: () => runtime.close(),
      releaseTools: async (id, owner) => {
        const results = await Promise.allSettled([this.mcp?.releaseSession(owner), runtime.releaseSession(id)])
        const failed = results.find(result => result.status === 'rejected')
        if (failed) throw failed.reason
      },
      hasBackgroundJobs: id => runtime.hasSessionJobs(id),
      onReleased: () => this.scheduleRunner?.rescan(),
      idleMs: this.options.sessionIdleMs,
      onStarted: () => this.notify('sessions_changed'),
    })
  }
  private async initializeModelDirectory() {
    const legacy = this.options.migrateLegacyModelProviders ?? (this.store?.hasLegacyModelSelections() || undefined)
    await this.modelSettings.initialize(legacy)
  }

  async start(): Promise<{ url: string; authUrl: string }> {
    if (this.closing) await this.closing
    if (this.server) throw new Error('服务已经启动')
    const secret = await loadOrCreateBrowserSecret(this.options.browserSecretPath)
    const extensions = this.options.createSession ? [] : await loadExtensions(this.options.extensionsDirectory
      ?? join(this.options.globalContextDirectory ?? join(homedir(), '.agent-learning'), 'extensions'),
    (path, error) => console.error('个人扩展加载失败', path, error))
    if (this.server) throw new Error('服务已经启动')
    this.auth = new BrowserAuth(secret, this.options.now)
    this.closing = undefined
    this.modelOAuth = this.createModelOAuth()
    if (!this.options.createSession || this.options.sessionPath) {
      this.store = SessionStore.open(this.sessionPath)
      this.schedules = new Schedules(this.store.schedules, this.options.now ?? Date.now, () => this.notify('sessions_changed'))
    }
    try {
      await this.initializeModelDirectory()
      this.sessions = this.createSessions(extensions)
    }
    catch (error) { this.store?.close(); this.store = undefined; throw error }
    if (this.store) {
      void this.pruneAttachments(this.store).catch(() => undefined)
      this.attachmentCleanup = setInterval(() => {
        if (this.store) void this.pruneAttachments(this.store).catch(() => undefined)
      }, 60 * 60 * 1000)
      this.attachmentCleanup.unref()
    }
    const server = this.server = createServer((req, res) => {
      const releases: (() => void)[] = []
      void this.handleHttp(req, res, release => releases.push(release)).catch(() => {
        if (!res.headersSent) this.respond(res, 500, '服务暂时不可用')
        else res.destroy()
      }).finally(() => { for (const release of releases) release() })
    })
    const ws = this.ws = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false })
    server.on('upgrade', (req, socket, head) => {
      if (this.closing) { socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); return }
      const status = this.admit(req)
      if (status !== 200 || req.url !== '/api/events') {
        const code = status === 200 ? 404 : status
        socket.end(`HTTP/1.1 ${code} ${code === 401 ? 'Unauthorized' : 'Forbidden'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
        return
      }
      ws.handleUpgrade(req, socket, head, client => this.connect(client))
    })
    try {
      const port = await listenOnLoopback(server, this.options.port)
      if (this.server !== server) throw new Error('服务启动已取消')
      const url = `http://127.0.0.1:${port}`
      const configDirectory = this.mcpConfigDirectory
      const mcp = this.mcp = new McpManager(configDirectory, mcpClientMetadataDocuments(this.options.mcpClientMetadataBaseUrl), this.options.appConnections?.fetch)
      const stopChanges = mcp.subscribe(() => this.notify('mcp_settings_changed'))
      const stopCatalog = mcp.subscribeToolCatalog(catalog => this.store?.reconcileMcpToolLoads(catalog))
      this.stopWatchingMcp = () => { stopCatalog(); stopChanges() }
      await mcp.start()
      const appConnections = new AppConnections(configDirectory, mcp, this.options.appConnections)
      try {
        await appConnections.start()
        this.appConnections = appConnections
      } catch {
        await appConnections.close()
        console.error('无法读取本机应用连接配置。')
      }
      if (this.server !== server) throw new Error('服务启动已取消')
      this.plugins = new PluginManager(configDirectory, mcp, {
        applicationRoot: this.options.plugins?.applicationRoot ?? siRoot,
        fetch: this.options.plugins?.fetch, findChrome: this.options.plugins?.findChrome,
        home: this.options.skillHome, onChange: () => this.notify('mcp_settings_changed'),
      })
      await this.plugins.recoverPackages()
      if (this.server !== server) throw new Error('服务启动已取消')
      if (this.options.plugins?.refreshOnStart !== false) this.plugins.start()
      const registeredMcp = mcp.registeredToolReferences()
      if (registeredMcp && this.appConnections) {
        try { this.store?.pruneMcpToolLoads(registeredMcp) }
        catch { console.error('无法清理已移除的 MCP 工具引用。') }
      }
      this.listenOrigin = url
      this.stopWatching = await this.modelSettings.start(() => this.notify('web_settings_changed'))
      this.heartbeat = setInterval(() => {
        for (const client of ws.clients) {
          const state = this.missedPongs.get(client) ?? 0
          if (state >= 2 || client.bufferedAmount > maxBufferedBytes) { this.disposers.get(client)?.(); client.terminate(); continue }
          this.missedPongs.set(client, state + 1)
          client.ping(undefined, undefined, error => { if (error) { this.disposers.get(client)?.(); client.terminate() } })
        }
      }, 2000)
      this.heartbeat.unref()
      this.sessions.subagents?.recover()
      this.sessions.recoverGoals()
      if (this.store) {
        this.scheduleRunner = new ScheduleRunner({
          store: this.store.schedules, now: this.options.now ?? Date.now,
          hold: run => {
            const id = run.submission?.sessionId
            if (!id || id === run.id) return () => {}
            const lease = this.sessions.tryAcquirePublic(id)
            if (lease === null) return
            if (!lease) throw new InputError(404, '原会话已不可用')
            return lease.release
          },
          prepare: run => this.prepareScheduled(run), submit: (run, signal) => this.submitScheduled(run, signal),
          classifyError: classifyScheduleHandoffError,
          changed: () => this.notify('sessions_changed'),
          report: error => console.error('定时任务扫描失败', error),
        })
        await this.scheduleRunner.start()
      }
      if (this.server !== server) throw new Error('服务启动已取消')
      return { url, authUrl: this.auth.authenticatedUrl(url) }
    } catch (error) {
      if (this.server === server) await this.close()
      throw error
    }
  }
  scanScheduledTasks(): Promise<void> {
    return this.scheduleRunner?.scan() ?? Promise.resolve()
  }

  private async prepareScheduled(run: ScheduledRun): Promise<ScheduledSubmission> {
    const submission = run.submission
    if (!submission) throw new Error('定时任务缺少提交内容')
    if (submission.modelSelection && submission.permissionMode) {
      await this.validateScheduledModel(submission.modelSelection)
      return submission
    }

    const reuse = submission.sessionId !== run.id
    const target = reuse ? this.sessions.getPublic(submission.sessionId) : undefined
    if (reuse && !target?.getScheduledSettings) throw new InputError(404, '原会话已不可用')
    const settings = target?.getScheduledSettings?.()
    const modelSelection = submission.modelSelection ?? settings?.modelSelection ?? (await this.modelDiscovery()).defaultSelection
    if (!modelSelection) throw new ScheduleError(400, '没有可用模型，请先配置模型', 'schedule_model_invalid')
    await this.validateScheduledModel(modelSelection)
    const permissionMode = submission.permissionMode ?? settings?.permissionMode ?? await this.readDefaultPermissionMode()
    return { ...submission, modelSelection, permissionMode }
  }

  private async validateScheduledModel(selection: ModelSelection) {
    if (!isAvailableModelSelection(selection, (await this.modelDiscovery()).models)) {
      throw new ScheduleError(400, '定时任务的模型或推理强度已不可用，请重新选择。', 'schedule_model_invalid')
    }
  }

  private async submitScheduled(run: ScheduledRun, signal: AbortSignal) {
    const submission = run.submission
    if (!submission?.modelSelection) throw new ScheduleError(400, '定时任务缺少模型选择', 'schedule_model_invalid')
    const { workspaceId, sessionId, modelSelection, permissionMode, text } = submission
    await this.validateScheduledModel(modelSelection)
    signal.throwIfAborted()
    const input = { ...modelSelection, text, clientMessageId: run.id }
    const submit = (target: SessionTarget, firstPermission?: PermissionMode) => {
      if (!target.submitScheduled) throw new InputError(503, '当前会话不支持定时执行')
      return target.submitScheduled({ ...input, ...(firstPermission && { permissionMode: firstPermission }) }, signal)
    }
    if (sessionId === run.id) {
      const result = await this.sessions.start({ ...input, workspaceId, permissionMode }, target => submit(target, permissionMode), true)
      if (!('session' in result)) throw new InputError(409, '会话未接收定时任务')
      return
    }
    const target = this.sessions.getPublic(sessionId)
    if (!target) throw new InputError(404, '原会话已不可用')
    const result = await submit(target)
    if (result.kind === 'handled') throw new InputError(409, '会话未接收定时任务')
  }

  private admit(req: IncomingMessage): number {
    if (!trustedRequest(req.headers, this.listenOrigin)) return 403
    return this.auth!.authenticated(req.headers.host!, req.headers.cookie) ? 200 : 401
  }
  private respond(res: ServerResponse, status: number, text: string | Buffer, headers: Record<string, string> = {}) {
    res.writeHead(status, { ...responseSecurityHeaders, 'content-type': 'text/plain; charset=utf-8', ...headers })
    res.end(text)
  }
  private async handleHttp(req: IncomingMessage, res: ServerResponse, onRelease: (release: () => void) => void): Promise<void> {
    const target = req.url ?? '/'
    if (req.method === 'GET' && isMcpOAuthCallback(target.split('?', 1)[0])) {
      if (!this.listenOrigin || this.listenOrigin !== `http://${req.headers.host}`) { this.respond(res, 403, '访问地址不可信'); return }
      const ok = !!this.mcp && !this.closing && await finishMcpOAuth(this.mcp, new URL(target, this.listenOrigin))
      this.respond(res, ok ? 200 : 400, ok ? 'MCP 授权成功。请返回插件页查看连接状态。' : 'MCP 授权未完成。请返回插件页重新登录。')
      return
    }
    if (!trustedRequest(req.headers, this.listenOrigin)) {
      if (fileRoute.test(target.split('?', 1)[0]!)) this.respond(res, 403, JSON.stringify({ code: 'invalid_origin' }), {
        'content-type': 'application/json; charset=utf-8', 'content-security-policy': fileContentCsp,
      })
      else this.respond(res, 403, '访问地址或来源不可信')
      return
    }
    const url = new URL(target, 'http://local.invalid')
    const files = fileRoute.exec(url.pathname)
    const tokens = url.searchParams.getAll('token')
    if (url.pathname === '/' && req.method === 'GET' && tokens.length) {
      if (tokens.length === 1 && this.auth!.matchesToken(tokens[0]!)) {
        this.respond(res, 303, '', { location: './', 'set-cookie': this.auth!.issue(req.headers.host!) })
        return
      }
      if (this.admit(req) === 200) { this.respond(res, 303, '', { location: './' }); return }
    }
    if (this.admit(req) !== 200) { this.respond(res, 401, '需要网页授权，请重新打开终端中的启动链接。'); return }
    if (this.closing) { this.json(res, 503, { error: '服务正在关闭' }); return }
    if (files) { await this.handleFile(req, res, url, files[1]!, files[2]!, files[3]!); return }
    if (isAppConnectionPath(url.pathname)) {
      try {
        if (!this.appConnections) throw new InputError(503, '应用连接设置暂时不可用。')
        const result = await handleAppConnections(this.appConnections, url.pathname, req.method, () => readJson(req))
        this.json(res, result.status, result.body)
      } catch (error) { this.sessionError(res, error, '无法读取或更新应用连接，请重试。') }
      return
    }
    if (this.plugins && isPluginSettingsPath(url.pathname)) {
      try {
        const result = await handlePluginSettings(this.plugins, url.pathname, req.method, () => readJson(req))
        if (result.contentType) this.respond(res, result.status, result.body, {
          'content-type': result.contentType,
          'content-security-policy': "default-src 'none'; sandbox",
        })
        else this.json(res, result.status, result.body)
      } catch (error) {
        if (error instanceof McpSettingsError) this.json(res, error.statusCode, { error: error.message })
        else this.sessionError(res, error, '无法读取或更新插件设置，请检查本机配置后重试。')
      }
      return
    }
    if (this.mcp && this.listenOrigin && isMcpSettingsPath(url.pathname)) {
      try {
        const result = await handleMcpSettings(this.mcp, this.listenOrigin, url.pathname, req.method, () => readJson(req))
        if (result.status === 204) this.respond(res, 204, '')
        else this.json(res, result.status, result.body)
      } catch (error) {
        if (error instanceof McpSettingsError) this.json(res, error.statusCode, { error: error.message })
        else this.sessionError(res, error, '无法读取或更新 MCP 设置，请检查本机配置后重试。')
      }
      return
    }
    const scheduleRoute = /^\/api\/schedules\/([^/]+)(\/runs)?$/.exec(url.pathname)
    if ((url.pathname === '/api/schedules' && req.method === 'GET') ||
      (scheduleRoute && (scheduleRoute[2] ? req.method === 'GET' : req.method === 'PATCH' || req.method === 'DELETE'))) {
      try {
        const schedules = this.schedules
        if (!schedules) throw new InputError(503, '定时任务服务暂时不可用')
        if (!scheduleRoute) this.json(res, 200, { schedules: schedules.list().map(scheduleView) })
        else {
          const id = checkedPathId(scheduleRoute[1]!)
          if (scheduleRoute[2]) this.json(res, 200, { runs: schedules.runs(id).map(({ submission: _submission, ...run }) => run) })
          else if (req.method === 'PATCH') this.json(res, 200, { schedule: scheduleView(schedules.edit(id, await readJson(req))) })
          else { schedules.remove(id); this.respond(res, 204, '') }
        }
      } catch (error) { this.sessionError(res, error, '定时任务请求失败，请重试') }
      return
    }
    if (await this.handleModelSettings(url.pathname, req, res)) return
    if (url.pathname === '/api/model-selection' && req.method === 'PUT') {
      try {
        const value = await readJson(req)
        if (!value || typeof value !== 'object' || Array.isArray(value)
          || Object.keys(value).some(key => !['provider', 'modelId', 'reasoningEffort', 'sessionId', 'directoryVersion'].includes(key))
          || !('provider' in value) || !isModelProviderId(value.provider) || !('modelId' in value) || !isModelId(value.modelId)
          || ('sessionId' in value && !validId(value.sessionId))) {
          throw new InputError(400, '请提交有效的模型选择', 'model_selection_invalid')
        }
        const { models } = await this.modelDiscovery()
        const model = models.find(item => item.id === value.modelId && item.provider === value.provider)
        if (!model) throw new InputError(400, '当前模型不可用，请重新选择', 'model_reselection_required')
        const effort = 'reasoningEffort' in value ? value.reasoningEffort : undefined
        if (model.reasoningEfforts ? !model.reasoningEfforts.some(level => level === effort) : effort !== undefined) {
          throw new InputError(400, '所选模型不支持此推理强度', 'model_selection_invalid')
        }
        const selection: ModelSelection = { provider: model.provider, modelId: model.id, directoryVersion: 1,
          ...(effort !== undefined && { reasoningEffort: effort as ModelSelection['reasoningEffort'] }) }
        const id = 'sessionId' in value ? value.sessionId as string : undefined
        if (id) {
          const session = await this.target(id, res, onRelease)
          if (!session.selectModel) throw new SessionSubmitError('invalid', '当前会话不支持模型选择')
          await session.selectModel(selection)
        } else await this.sessions.selectModel(selection)
        this.json(res, 200, selection)
        this.notify('models_changed')
      } catch (error) { this.sessionError(res, error, '无法保存模型选择') }
      return
    }
    if (url.pathname === '/api/workspaces' && req.method === 'GET') {
      try { this.json(res, 200, await this.workspaces.view()) }
      catch { this.json(res, 500, { error: '无法读取工作区登记，请检查本机配置文件。' }) }
      return
    }
    const skillWorkspace = /^\/api\/workspaces\/([^/]+)\/skills$/.exec(url.pathname)?.[1]
    if (skillWorkspace && req.method === 'GET') {
      try {
        const id = decodeURIComponent(skillWorkspace)
        if (!validId(id)) throw new InputError(400, '工作区编号无效')
        const cwd = await this.workspaces.resolveDirectory(id)
        const snapshot = await this.plugins?.skillSnapshot()
        try {
          const { complete, skills } = await discoverSkills(cwd, { ...snapshot, applicationRoot: siRoot, home: this.options.skillHome })
          this.json(res, 200, {
            complete, skills: skills.map(({ path: _path, packageRoot: _root, ...skill }) => skill),
          } satisfies WorkspaceSkills)
        } finally { snapshot?.release() }
      } catch (error) { this.sessionError(res, error, '无法查询 Skill 目录，请重试。') }
      return
    }
    if (url.pathname === '/api/workspaces/pick' && req.method === 'POST') {
      await this.pick(req, res)
      return
    }
    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      try { this.json(res, 200, { sessions: this.sessions.list() }) }
      catch (error) { this.sessionError(res, error, '无法读取会话列表，请重试') }
      return
    }
    const exportSession = /^\/api\/sessions\/([^/]+)\/export$/.exec(url.pathname)?.[1]
    if (exportSession && req.method === 'GET') {
      try {
        const id = checkedPathId(exportSession)
        const [format, ...extraFormats] = url.searchParams.getAll('format')
        if (!isSessionExportFormat(format) || extraFormats.length) throw new InputError(400, '导出格式无效')
        if (!this.store) throw new InputError(503, '会话存储暂时不可用')
        const transcript = this.store.readSessionTranscript(id)
        if (!transcript) throw new InputError(404, '会话已不可用')
        const { content, headers } = formatSessionExport(transcript, format)
        this.respond(res, 200, content, headers)
      } catch (error) { this.sessionError(res, error, '无法导出对话，请重试') }
      return
    }
    if (url.pathname === '/api/sessions' && req.method === 'POST') {
      try {
        const input = await readJson(req)
        if (!isSettingsObject(input) || Object.keys(input).some(key => key !== 'workspaceId' && key !== 'permissionMode')
          || !validId(input.workspaceId)) throw new InputError(400, '请提交有效的工作区编号')
        const permissionMode = input.permissionMode
        if (permissionMode !== undefined && !isPermissionMode(permissionMode)) throw new InputError(400, '权限模式无效')
        const session = await this.sessions.create(input.workspaceId, permissionMode)
        this.json(res, 201, session)
        this.notify('sessions_changed')
      } catch (error) {
        this.sessionError(res, error, '暂时无法新建会话')
      }
      return
    }
    if ((url.pathname === '/api/attachments' && req.method === 'POST')
      || (url.pathname.startsWith('/api/attachments/') && req.method === 'GET')) {
      await this.handleAttachment(req, res, url)
      return
    }
    if (url.pathname === '/api/sessions/start' && req.method === 'POST') {
      try {
        const { targetId: workspaceId, message, permissionMode, draftSessionId } = await messageInput(req, 'workspaceId')
        const input: StartSessionRequest = { workspaceId, ...message, ...(draftSessionId && { draftSessionId }), ...(permissionMode !== undefined && { permissionMode }) }
        if (!uuid.test(input.clientMessageId)) {
          throw new InputError(400, '首次发送需要有效的 UUID 临时编号')
        }
        const result = await this.sessions.start(input, async target => {
          const accepted = await this.submit(target, { ...message, ...(permissionMode !== undefined && { permissionMode }) })
          if ('kind' in accepted && (accepted.kind === 'queued' || accepted.kind === 'steering')) throw new InputError(409, '首条消息未启动')
          return accepted
        })
        const response: StartSessionResult = 'session' in result
          ? { session: result.session, accepted: { ...result.accepted, sessionId: result.session.id } } : result
        this.json(res, 202, response)
      } catch (error) {
        this.sessionError(res, error, '暂时无法发送首条消息')
      }
      return
    }
    const jobsRoute = /^\/api\/sessions\/([^/]+)\/jobs(?:\/([^/]+)\/stop)?$/.exec(url.pathname)
    if (jobsRoute && req.method === (jobsRoute[2] ? 'POST' : 'GET')) {
      try {
        const sessionId = checkedPathId(jobsRoute[1]!)
        const jobId = jobsRoute[2] && checkedPathId(jobsRoute[2])
        await this.target(sessionId, res, onRelease)
        if (jobId) {
          const job = await this.runtime.stopJob(sessionId, jobId)
          if (!job) throw new InputError(404, '后台任务记录不可用')
          this.json(res, 200, { sessionId, job } satisfies StopBashJobResult)
        } else this.json(res, 200, { sessionId, jobs: this.runtime.listRunningJobs(sessionId) } satisfies BashJobsView)
      } catch (error) { this.sessionError(res, error, '后台任务请求失败，请重试') }
      return
    }
    const queueRoute = /^\/api\/sessions\/([^/]+)\/queue\/([^/]+)$/.exec(url.pathname)
    if (queueRoute && (req.method === 'PATCH' || req.method === 'DELETE')) {
      try {
        const id = checkedPathId(queueRoute[2]!)
        const sessionId = checkedPathId(queueRoute[1]!)
        const value = req.method === 'PATCH' ? await readJson(req) : { action: 'delete' }
        const target = await this.target(sessionId, res, onRelease)
        if (!target.updateQueue) throw new InputError(503, '当前会话不支持管理待发消息')
        if (!isSettingsObject(value)) throw new InputError(400, '待发条目操作无效')
        if (value.action === 'edit' && typeof value.text === 'string' && Object.keys(value).length === 2) {
          this.json(res, 200, target.updateQueue(id, { action: 'edit', text: value.text }))
        } else if ((value.action === 'steer' || req.method === 'DELETE' && value.action === 'delete') && Object.keys(value).length === 1) {
          this.json(res, 200, target.updateQueue(id, { action: value.action }))
        } else throw new InputError(400, '待发条目操作无效')
      } catch (error) { this.sessionError(res, error, '无法更新待发消息，请重试。') }
      return
    }
    const questionRoute = /^\/api\/sessions\/([^/]+)\/questions\/([^/]+)\/reply$/.exec(url.pathname)
    if (questionRoute && req.method === 'POST') {
      try {
        const sessionId = checkedPathId(questionRoute[1]!)
        const questionId = checkedPathId(questionRoute[2]!)
        const value = await readJson(req)
        if (!isSettingsObject(value) || Object.keys(value).length !== 2 || !validId(value.replyId) || !Array.isArray(value.answers)) {
          throw new InputError(400, '请提交有效的整组回答')
        }
        const target = await this.target(sessionId, res, onRelease)
        if (!target.replyToQuestion) throw new InputError(503, '当前会话不支持回答问题')
        this.json(res, 200, await target.replyToQuestion(questionId, value.replyId, value.answers))
      } catch (error) { this.sessionError(res, error, '无法提交回答，请重试。') }
      return
    }
    const goalRoute = /^\/api\/sessions\/([^/]+)\/goal\/control$/.exec(url.pathname)
    if (goalRoute && req.method === 'POST') {
      try {
        const sessionId = checkedPathId(goalRoute[1]!)
        const value = await readJson(req)
        if (!isSettingsObject(value) || Object.keys(value).length !== 3 || !validId(value.goalId)
          || (value.action !== 'pause' && value.action !== 'resume' && value.action !== 'clear' && value.action !== 'retry-judgement')
          || typeof value.expectedRevision !== 'number' || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 1) {
          throw new InputError(400, '请提交有效的目标编号、版本和操作。')
        }
        const target = await this.target(sessionId, res, onRelease)
        if (!target.controlGoal) throw new InputError(503, '当前会话不支持控制目标。')
        const input: GoalControlInput = { action: value.action, goalId: value.goalId, expectedRevision: value.expectedRevision }
        this.json(res, 200, { goal: target.controlGoal(input) })
      } catch (error) { this.sessionError(res, error, '无法更新目标，请重试。') }
      return
    }
    const permissionSession = /^\/api\/sessions\/([^/]+)\/permission$/.exec(url.pathname)?.[1]
    const reviewSession = /^\/api\/sessions\/([^/]+)\/plan\/review$/.exec(url.pathname)?.[1]
    if (reviewSession && req.method === 'POST') {
      try {
        const id = checkedPathId(reviewSession)
        const input = await readJson(req)
        if (!isSettingsObject(input) || Object.keys(input).length !== 2 || !validId(input.planId)
          || (input.action !== 'approve' && input.action !== 'discuss')) throw new InputError(400, '请提交有效的计划和评审动作')
        const target = await this.target(id, res, onRelease)
        if (!target.reviewPlan) throw new InputError(503, '当前会话不支持计划评审')
        const result = await target.reviewPlan(input.planId, input.action)
        if ('plan' in result) this.json(res, 200, result)
        else this.json(res, 202, { ...result, sessionId: id })
      } catch (error) { this.sessionError(res, error, '暂时无法提交计划评审') }
      return
    }
    if (permissionSession && req.method === 'PUT') {
      try {
        let id: string
        try { id = decodeURIComponent(permissionSession) }
        catch { throw new InputError(400, '会话编号无效') }
        if (!validId(id)) throw new InputError(400, '会话编号无效')
        const value = await readJson(req)
        if (!isSettingsObject(value) || Object.keys(value).length !== 1 || !isPermissionMode(value.permissionMode)) {
          throw new InputError(400, '权限模式无效')
        }
        const session = await this.target(id, res, onRelease)
        if (!session.selectPermissionMode) throw new InputError(503, '当前会话无法切换权限')
        session.selectPermissionMode(value.permissionMode)
        this.json(res, 200, { permissionMode: value.permissionMode } satisfies SessionPermission)
      } catch (error) { this.sessionError(res, error, '无法保存会话权限') }
      return
    }
    if (url.pathname === '/api/settings/permission' && (req.method === 'GET' || req.method === 'PUT')) {
      await this.handlePermissionSettings(req, res)
      return
    }
    if (url.pathname === '/api/settings/question-wait' && (req.method === 'GET' || req.method === 'PUT')) {
      await this.handleQuestionWaitSettings(req, res)
      return
    }
    if (url.pathname === '/api/settings/language' && (req.method === 'GET' || req.method === 'PUT')) {
      await this.handleLanguageSettings(req, res)
      return
    }
    const memoryEntry = /^\/api\/memory\/projects\/([^/]+)\/entries\/([^/]+)$/.exec(url.pathname)
    if (((url.pathname === '/api/settings/memory' || url.pathname === '/api/memory/user')
      && (req.method === 'GET' || req.method === 'PUT'))
      || (url.pathname === '/api/memory/projects' && req.method === 'GET')
      || (memoryEntry && req.method === 'DELETE')) {
      await this.handleMemory(req, res, url.pathname, memoryEntry)
      return
    }
    const webProvider = /^\/api\/web\/providers\/([a-z][a-z0-9-]*)$/.exec(url.pathname)?.[1]
    if ((url.pathname === '/api/web/settings' && (req.method === 'GET' || req.method === 'PUT'))
      || (webProvider && (req.method === 'PUT' || req.method === 'DELETE'))) {
      await this.handleWebSettings(req, res, webProvider)
      return
    }
    const stopTask = /^\/api\/sessions\/([^/]+)(?:\/subagents\/([^/]+))?\/stop$/.exec(url.pathname)
    if (stopTask && req.method === 'POST') {
      try {
        const sessionId = checkedPathId(stopTask[1]!)
        await this.target(sessionId, res, onRelease)
        const subagents = this.sessions.subagents
        if (!subagents) throw new InputError(503, '任务停止服务不可用')
        if (!stopTask[2]) {
          this.json(res, 200, await subagents.stopAll(sessionId))
        } else {
          const id = checkedPathId(stopTask[2])
          const input = await readJson(req)
          if (!isSettingsObject(input) || Object.keys(input).length !== 1 || !validId(input.runId)) {
            throw new InputError(400, '请提交有效的运行编号')
          }
          const result = await subagents.stopChild(sessionId, id, input.runId)
          if (!result) throw new InputError(404, '所选子任务已不可用')
          this.json(res, 200, result)
        }
      } catch (error) { this.sessionError(res, error, '停止暂时不可用，请重新同步会话后重试') }
      return
    }
    if (url.pathname === '/api/abort' && req.method === 'POST') {
      try {
        const input = await readJson(req)
        if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).length !== 2
          || !('sessionId' in input) || !validId(input.sessionId) || !('runId' in input) || !validId(input.runId)) {
          throw new InputError(400, '请提交有效的会话编号和运行编号')
        }
        const session = await this.target(input.sessionId, res, onRelease)
        if (!session.abort) throw new InputError(503, '当前中止服务不可用')
        const handled = await session.abort(input.runId)
        this.json(res, 200, { sessionId: input.sessionId, runId: input.runId, handled })
      } catch (error) {
        this.json(res, error instanceof InputError ? error.status : 500,
          { error: error instanceof InputError ? error.message : '中止暂时不可用，请重新同步对话后重试' })
      }
      return
    }
    if (url.pathname === '/api/messages' && req.method === 'POST') {
      try {
        const { targetId: sessionId, message } = await messageInput(req, 'sessionId')
        const accepted = await this.submit(await this.target(sessionId, res, onRelease), message)
        this.json(res, 202, { ...accepted, sessionId })
      } catch (error) {
        this.sessionError(res, error, '提交暂时不可用')
      }
      return
    }
    if (!['GET', 'HEAD'].includes(req.method ?? '') || url.pathname.startsWith('/api/')) { this.respond(res, 404, '未找到'); return }
    try {
      const root = await realpath(this.options.webRoot ?? fileURLToPath(new URL('../../../../web/dist/', import.meta.url)))
      const relative = decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname)
      const filename = await realpath(resolve(root, '.' + relative))
      if (!filename.startsWith(root + sep) || !(await stat(filename)).isFile()) { this.respond(res, 404, '未找到'); return }
      const content = await readFile(filename)
      res.writeHead(200, { 'content-type': mime[extname(filename)] ?? 'application/octet-stream', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' })
      res.end(req.method === 'HEAD' ? undefined : content)
    } catch { this.respond(res, 404, '未找到页面或资源，请先运行 npm run build。') }
  }
  private modelDiscovery() { return this.modelSettings.view() }

  private async handleFile(req: IncomingMessage, res: ServerResponse, url: URL, scope: string, segment: string, action: string) {
    const controller = new AbortController()
    const abort = () => controller.abort()
    res.once('close', abort)
    if (res.destroyed) abort()
    const csp = { 'content-security-policy': fileContentCsp }
    const json = (status: number, body: unknown) => this.respond(res, status, JSON.stringify(body), { ...csp, 'content-type': 'application/json; charset=utf-8' })
    try {
      const desktop = action === 'open' || action === 'reveal'
      if (req.method !== (desktop ? 'POST' : 'GET')) {
        req.resume()
        throw new SessionFileError(405, 'request_failed')
      }
      let path: string
      if (desktop) {
        if (req.headers.origin !== this.listenOrigin) {
          req.resume()
          throw new SessionFileError(403, 'invalid_origin')
        }
        const value = await readJson(req)
        if (!isSettingsObject(value) || typeof value.path !== 'string' || Object.keys(value).length !== 1) throw new SessionFileError(400, 'invalid_path')
        path = value.path
      } else {
        const paths = url.searchParams.getAll('path')
        if (paths.length !== 1) throw new SessionFileError(400, 'invalid_path')
        path = paths[0]!
      }
      const id = checkedPathId(segment)
      let workspaceId = id
      if (scope === 'sessions') {
        const session = this.store ? this.store.readSessionSummary(id) : this.sessions.list().find(item => item.id === id)
        if (!session || session.subagent) throw new SessionFileError(404, 'not_found')
        workspaceId = session.workspaceId
      }
      const cwd = await this.workspaces.resolveDirectory(workspaceId)
      const input = { cwd, path, protectedPaths: this.protectedFilePaths, desktop: this.options.fileDesktop, signal: controller.signal }
      if (desktop) json(200, await desktopSessionFile(input, action))
      else if (action === 'list') json(200, await listDirectory(input))
      else if (action === 'metadata') json(200, await sessionFileMetadata(input))
      else if (action === 'download') {
        await downloadSessionFile(input, async ({ headers, stream }) => {
          if (!stream) { this.respond(res, 200, '', { ...headers, ...csp }); return }
          res.writeHead(200, { ...responseSecurityHeaders, ...headers, ...csp })
          await pipeline(stream, res)
        })
      } else {
        const { body, headers } = await sessionFileContent(input, url.searchParams.get('image') === '1', url.searchParams.get('v') ?? undefined)
        this.respond(res, 200, body, { ...headers, ...csp })
      }
    } catch (error) {
      if (res.destroyed) return
      if (res.headersSent) { res.destroy(); return }
      if (error instanceof SessionFileError) json(error.status, { code: error.code })
      else if (error instanceof InputError) json(error.status, { code: error.status === 413 ? 'too_large' : 'invalid_path' })
      else if (error instanceof WorkspaceBindingError) json(409, { code: 'unreadable' })
      else json(500, { code: 'request_failed' })
    } finally { res.off('close', abort) }
  }

  private async handleModelSettings(path: string, req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const method = req.method
    const builtin = /^\/api\/providers\/([a-z][a-z0-9-]*)$/.exec(path)?.[1]
    const custom = /^\/api\/custom-providers\/([^/]+)$/.exec(path)?.[1]
    const start = /^\/api\/providers\/([a-z][a-z0-9-]*)\/oauth\/start$/.exec(path)?.[1]
    const login = /^\/api\/oauth\/([^/]+)(\/respond)?$/.exec(path)
    try {
      if (path === '/api/models' && method === 'GET') {
        this.json(res, 200, await this.modelDiscovery())
      } else if (start && method === 'POST') {
        this.json(res, 202, this.modelOAuth.start(start))
      } else if (login && (login[2] ? method === 'POST' : method === 'GET' || method === 'DELETE')) {
        const [, id] = login
        if (!uuid.test(id)) throw new ModelOAuthError('此登录已失效，请重新开始。', 'expired')
        if (method === 'POST') {
          const body = await readJson(req)
          if (!isSettingsObject(body) || Object.keys(body).length !== 2 || !validId(body.promptId) || typeof body.answer !== 'string') {
            throw new ModelOAuthError('请提交当前提示编号和答复。')
          }
          this.json(res, 200, this.modelOAuth.respond(id, body.promptId, body.answer))
        } else this.json(res, 200, method === 'DELETE' ? await this.modelOAuth.cancel(id) : this.modelOAuth.state(id))
      } else if (builtin && (method === 'PUT' || method === 'DELETE')) {
        const key = method === 'PUT' ? await this.readKey(req, true) : undefined
        this.modelOAuth.assertIdle(builtin)
        this.json(res, 200, await this.modelSettings.changeBuiltin(builtin, key))
      } else if (custom && (method === 'PUT' || method === 'DELETE')) {
        const body = await readJson(req)
        this.json(res, 200, method === 'PUT' ? await this.modelSettings.saveCustom(custom, body)
          : await this.modelSettings.deleteCustom(custom, body))
      } else if (path === '/api/providers/discover-models' && method === 'POST') {
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once('close', abort)
        if (res.destroyed) abort()
        try {
          const models = await this.modelSettings.probe(await readJson(req), controller.signal, this.options.modelDiscoveryFetch)
          this.json(res, 200, { models })
        } finally { res.off('close', abort) }
      } else return false
    } catch (error) {
      if (!res.destroyed) {
        if (error instanceof OAuthReplacementRequiredError) {
          this.json(res, 409, { error: error.message, errorCode: 'oauth_replace_required' })
        } else if (error instanceof ModelsConfigError) {
          const [status, errorCode] = ({
            conflict: [409, 'config_conflict'], invalid: [400, 'invalid_settings'], corrupted: [400, 'config_corrupted'],
            not_found: [404, 'provider_not_found'], reserved: [400, 'provider_reserved'],
          } as const)[error.code]
          this.json(res, status, { error: error.message, errorCode })
        } else if (error instanceof ModelOAuthError) {
          const status = { provider_busy: 409, closed: 503, unsupported: 404, expired: 404, invalid: 400 }[error.code]
          this.json(res, status, { error: error.message, errorCode: error.code })
        } else if (error instanceof EndpointDiscoveryError) {
          this.json(res, 422, { error: error.message, errorCode: error.code, upstreamStatus: error.upstreamStatus })
        }
        else if (error instanceof InputError) this.json(res, error.status, { error: error.message, errorCode: 'invalid_settings' })
        else this.json(res, 500, { error: '模型设置操作失败，请检查本机配置文件后重试。', errorCode: 'settings_failed' })
      }
    }
    return true
  }

  private async target(id: string, res: ServerResponse, onRelease: (release: () => void) => void): Promise<SessionTarget> {
    if (this.closing) throw new InputError(503, '服务正在关闭')
    const disconnected = new AbortController()
    const onClose = () => disconnected.abort()
    if (res.destroyed) onClose()
    res.once('close', onClose)
    const signal = AbortSignal.any([disconnected.signal, AbortSignal.timeout(10_000)])
    try {
      const lease = await this.sessions.acquirePublic(id, signal)
      if (!lease) throw new InputError(404, '会话已不可用')
      onRelease(lease.release)
      if (signal.aborted) throw signal.reason
      return lease.session
    } catch (error) {
      if (signal.aborted) throw new InputError(503, '会话仍在恢复，请稍后重试')
      throw error
    } finally { res.off('close', onClose) }
  }
  private async handleAttachment(req: IncomingMessage, res: ServerResponse, url: URL) {
    const controller = new AbortController()
    res.once('close', () => controller.abort())
    try {
      const store = this.store
      if (!store || this.closing) throw new InputError(503, '附件服务暂时不可用')
      if (req.method === 'GET') {
        const id = checkedPathId(url.pathname.slice('/api/attachments/'.length))
        const saved = uuid.test(id) ? store.sentAttachment(id) ?? store.queuedAttachment(id) : undefined
        if (!saved || !await this.workspaces.isRegistered(saved.workspaceId)) throw new InputError(404, '附件已不可用')
        const bytes = await this.attachments.read(saved.id, controller.signal)
        this.respond(res, 200, bytes, {
          'content-type': saved.mediaType === 'text/plain' ? 'text/plain; charset=utf-8' : saved.mediaType,
          'content-security-policy': "default-src 'none'; sandbox",
        })
        return
      }
      const sessionId = url.searchParams.get('sessionId')
      const workspaceId = url.searchParams.get('workspaceId')
      const draftSessionId = url.searchParams.get('draftSessionId')
      let scope: AttachmentScope
      if (validId(sessionId) && workspaceId === null && draftSessionId === null) {
        const owner = this.sessions.list().find(session => session.id === sessionId)
        if (!owner) throw new InputError(404, '会话已不可用')
        await this.workspaces.resolveDirectory(owner.workspaceId)
        scope = { sessionId }
      } else if (sessionId === null && validId(workspaceId) && draftSessionId && uuid.test(draftSessionId)) {
        await this.workspaces.resolveDirectory(workspaceId)
        scope = { workspaceId, draftSessionId }
      } else throw new InputError(400, '请指定附件所属的会话或工作区草稿')
      const header = req.headers['x-attachment-name']
      let name = ''
      try { if (typeof header === 'string') name = decodeURIComponent(header) }
      catch { throw new InputError(400, '文件名无效') }
      if (!name.trim()) throw new InputError(400, '文件名无效')
      const bytes = await readBody(req, MAX_ATTACHMENT_UPLOAD_BYTES, '单个附件最多 50 MiB。')
      const staged = await this.attachments.upload(scope, name, bytes, controller.signal)
      try {
        controller.signal.throwIfAborted()
        if (this.closing || this.store !== store) throw new InputError(503, '附件服务暂时不可用')
        store.registerAttachment(staged)
      } catch (error) {
        await this.attachments.remove(staged.id).catch(() => undefined)
        throw error
      }
      const { scope: _scope, uploadedAt: _uploadedAt, ...attachment } = staged
      this.json(res, 201, attachment)
    } catch (error) {
      req.resume()
      if (!res.destroyed) this.sessionError(res, error, '无法处理附件，请重试')
    }
  }
  private async pruneAttachments(store: SessionStore) {
    const cutoff = Date.now() - ATTACHMENT_TTL_MS
    for (const id of store.expiredAttachments(cutoff)) {
      if (this.store !== store || this.closing) break
      try {
        await this.attachments.remove(id)
        if (this.store === store && !this.closing) store.forgetExpiredAttachment(id, cutoff)
      } catch { /* Retry expired files during the next cleanup. */ }
    }
    await this.attachments.removeUnregistered(cutoff, id => this.store !== store || !!this.closing || store.hasAttachment(id))
  }
  private submit(session: SessionTarget, message: Parameters<AgentSession['submit']>[0]) {
    if (!session.submit) throw new InputError(503, '当前生成服务不可用')
    return session.submit(message)
  }
  private sessionError(res: ServerResponse, error: unknown, fallback: string) {
    if (error instanceof WorkspaceBindingError) {
      this.notify('workspaces_changed')
      this.json(res, 409, { error: error.message })
    } else if (error instanceof SessionSubmitError) {
      this.json(res, { invalid: 400, busy: 409, closed: 503, model_selection_changed: 409 }[error.code], {
        error: error.message, ...(error.code === 'model_selection_changed' && { code: error.code }), errorCode: error.errorCode,
      })
    } else if (error instanceof SessionWriteError) {
      this.json(res, error.reason === 'unconfirmed' ? 500 : 507, {
        error: error.message, code: error.reason === 'unconfirmed' ? 'save_unconfirmed' : 'save_rejected',
      })
    } else if (error instanceof SessionReadError) {
      this.json(res, 500, { error: error.message })
    } else if (error instanceof InputError || error instanceof ScheduleError) {
      this.json(res, error.status, { error: error.message, errorCode: error.errorCode })
    } else if (error instanceof AttachmentInputError) {
      this.json(res, 400, { error: error.message })
    } else this.json(res, 500, { error: fallback })
  }
  private json(res: ServerResponse, status: number, payload: unknown) {
    this.respond(res, status, JSON.stringify(payload), { 'content-type': 'application/json; charset=utf-8' })
  }

  private async readKey(req: IncomingMessage, allowOAuthReplacement = false) {
    const value = await readJson(req)
    if (!isSettingsObject(value) || typeof value.apiKey !== 'string'
      || Object.keys(value).some(key => key !== 'apiKey' && (!allowOAuthReplacement || key !== 'replaceOAuth'))
      || ('replaceOAuth' in value && typeof value.replaceOAuth !== 'boolean')) {
      throw new InputError(400, allowOAuthReplacement ? '请提交有效的 API Key 和可选的 OAuth 替换确认。' : '请仅提交 apiKey 字符串')
    }
    if (!value.apiKey.trim()) throw new InputError(400, 'API Key 须非空且可用于认证头')
    try { validateHeaderValue('Authorization', `Bearer ${value.apiKey}`) }
    catch { throw new InputError(400, 'API Key 须非空且可用于认证头') }
    return { apiKey: value.apiKey, replaceOAuth: value.replaceOAuth === true }
  }

  private async pick(req: IncomingMessage, res: ServerResponse) {
    if (req.headers['transfer-encoding'] || Number(req.headers['content-length'] ?? 0) !== 0) {
      req.resume()
      this.json(res, 400, { error: '请选择文件夹，无需提交路径或其他数据。' })
      return
    }
    if (this.selection || this.closing) {
      this.json(res, 409, { error: '文件夹选择当前不可用，请稍后重试。' })
      return
    }
    const controller = this.selection = new AbortController()
    const disconnect = () => controller.abort()
    res.once('close', disconnect)
    try {
      const path = await (this.options.directoryPicker ?? pickDirectory)(controller.signal)
      if (controller.signal.aborted) return
      if (path === null) this.json(res, 200, { cancelled: true })
      else {
        const picked = await this.workspaces.register(path)
        if (!res.destroyed) this.json(res, 200, { cancelled: false, ...picked })
        this.notify('workspaces_changed')
      }
    } catch (error) {
      if (!controller.signal.aborted) this.json(res, error instanceof WorkspaceBindingError ? 400 : 500,
        { error: error instanceof WorkspaceBindingError ? error.message : '无法选择或保存工作区，请检查本机选择框及工作区配置。' })
    } finally {
      res.off('close', disconnect)
      this.selection = undefined
    }
  }

  private async readDefaultPermissionMode(): Promise<PermissionMode> {
    const { defaultPermissionMode = 'normal' } = await readSettingsFile(this.options.webSettingsPath)
    if (!isPermissionMode(defaultPermissionMode)) throw new Error('默认权限设置无效')
    return defaultPermissionMode
  }

  private async handlePermissionSettings(req: IncomingMessage, res: ServerResponse) {
    try {
      if (req.method === 'GET') {
        this.json(res, 200, { defaultPermissionMode: await this.readDefaultPermissionMode() } satisfies PermissionSettings)
        return
      }
      const value = await readJson(req)
      if (!isSettingsObject(value) || Object.keys(value).length !== 1 || !isPermissionMode(value.defaultPermissionMode)) {
        throw new InputError(400, '默认权限模式无效')
      }
      const { defaultPermissionMode } = value
      await updateSettingsFile(this.options.webSettingsPath, file => { file.defaultPermissionMode = defaultPermissionMode })
      this.json(res, 200, { defaultPermissionMode } satisfies PermissionSettings)
      this.notify('permission_settings_changed')
    } catch (error) { this.sessionError(res, error, '无法读取或保存默认权限，请检查本机设置文件。') }
  }

  private async readQuestionWaitSettings(): Promise<QuestionWaitSettings> {
    const { questionWaitTimeout } = await readSettingsFile(this.options.webSettingsPath)
    return { timeout: questionWaitTimeout === -1 ? -1 : 120 }
  }

  private async handleQuestionWaitSettings(req: IncomingMessage, res: ServerResponse) {
    try {
      if (req.method === 'GET') {
        this.json(res, 200, await this.readQuestionWaitSettings())
        return
      }
      const value = await readJson(req)
      if (!isSettingsObject(value) || Object.keys(value).length !== 1 || value.timeout !== 120 && value.timeout !== -1) {
        throw new InputError(400, '请选择有效的答题等待方式')
      }
      const { timeout } = value
      await updateSettingsFile(this.options.webSettingsPath, file => { file.questionWaitTimeout = timeout })
      this.json(res, 200, { timeout } satisfies QuestionWaitSettings)
    } catch (error) { this.sessionError(res, error, '无法读取或保存答题等待设置，请重试。') }
  }

  private async handleLanguageSettings(req: IncomingMessage, res: ServerResponse) {
    try {
      if (req.method === 'GET') {
        const { locale } = await readSettingsFile(this.options.webSettingsPath)
        const language = isSettingsObject(locale) && locale.preference === 'zh-CN' ? 'zh-CN' : 'en'
        this.json(res, 200, { language } satisfies LanguageSettings)
        return
      }
      const value = await readJson(req)
      if (!isSettingsObject(value) || Object.keys(value).length !== 1 || (value.language !== 'en' && value.language !== 'zh-CN')) {
        throw new InputError(400, '请选择英文或简体中文。')
      }
      const { language } = value
      await updateSettingsFile(this.options.webSettingsPath, file => {
        file.locale = { ...(isSettingsObject(file.locale) ? file.locale : {}), preference: language }
      })
      this.json(res, 200, { language } satisfies LanguageSettings)
    } catch (error) {
      this.json(res, error instanceof InputError ? error.status : 500, {
        error: error instanceof InputError ? error.message : '无法读取或保存语言设置，请检查本机设置文件及权限。',
      })
    }
  }

  private async handleMemory(req: IncomingMessage, res: ServerResponse, pathname: string, entry: RegExpExecArray | null) {
    try {
      if (pathname === '/api/settings/memory') {
        if (req.method === 'GET') {
          const { enabled } = await this.memorySettings.read()
          this.json(res, 200, { memoryEnabled: enabled } satisfies MemorySettingsView)
        } else {
          const value = await readJson(req)
          if (!isSettingsObject(value) || Object.keys(value).length !== 1 || typeof value.memoryEnabled !== 'boolean') {
            throw new InputError(400, '请提交有效的记忆开关。')
          }
          const { enabled } = await this.memorySettings.save(value.memoryEnabled)
          this.json(res, 200, { memoryEnabled: enabled } satisfies MemorySettingsView)
        }
      } else if (pathname === '/api/memory/projects') {
        this.json(res, 200, { projects: await this.memoryStore.listProjects() } satisfies ProjectMemoriesView)
      } else if (req.method === 'GET') {
        const { markdown, revision } = await this.memoryStore.readUser()
        this.json(res, 200, { markdown, revision } satisfies UserMemoryView)
      } else {
        const value = await readJson(req)
        if (!isSettingsObject(value) || typeof value.expectedRevision !== 'number'
          || !Number.isSafeInteger(value.expectedRevision) || value.expectedRevision < 0) {
          throw new InputError(400, '请提交有效的记忆版本。')
        }
        if (entry) {
          if (Object.keys(value).length !== 1) throw new InputError(400, '请仅提交记忆版本。')
          const project = await this.memoryStore.deleteProjectEntry(checkedPathId(entry[1]!), checkedPathId(entry[2]!), value.expectedRevision)
          this.json(res, 200, { project } satisfies DeleteMemoryEntryView)
        } else {
          if (Object.keys(value).length !== 2 || typeof value.markdown !== 'string') {
            throw new InputError(400, '请提交 Markdown 正文和记忆版本。')
          }
          const { markdown, revision } = await this.memoryStore.saveUser(value.markdown, value.expectedRevision)
          this.json(res, 200, { markdown, revision } satisfies UserMemoryView)
        }
      }
    } catch (error) {
      if (error instanceof MemoryStoreError) {
        const status = memoryErrorStatus[error.code]
        if (status) { this.json(res, status, { code: error.code, error: error.message }); return }
      }
      this.sessionError(res, error, '无法读取或更新本机记忆。')
    }
  }

  private async handleWebSettings(req: IncomingMessage, res: ServerResponse, providerId?: string) {
    try {
      if (providerId) {
        if (!this.webSettings.hasProvider(providerId)) throw new InputError(404, '没有此网页服务商。')
        if (req.method === 'PUT') await this.credentials.saveApiKey(providerId, (await this.readKey(req)).apiKey)
        else await this.credentials.deleteApiKey(providerId)
      } else if (req.method === 'PUT') {
        const selection = await readJson(req)
        if (!this.webSettings.validSelection(selection)) throw new InputError(400, '请选择支持对应能力的网页服务商。')
        await this.webSettings.save(selection)
      }
      if (req.method !== 'GET') this.notify('web_settings_changed')
      this.json(res, 200, await this.webSettings.view())
    } catch (error) {
      this.json(res, error instanceof InputError ? error.status : 500, {
        error: error instanceof InputError ? error.message : '无法读取或更新网页工具设置，请检查本机配置文件及权限。',
      })
    }
  }

  private readonly missedPongs = new Map<WebSocket, number>()
  private readonly sends = new Map<WebSocket, Promise<void>>()
  private readonly notifications = new Map<WebSocket, Set<Notification>>()
  private send(client: WebSocket, frame: ServerFrame, signal?: AbortSignal): Promise<void> {
    const pending = (this.sends.get(client) ?? Promise.resolve()).then(() => new Promise<void>((done, reject) => {
      if (signal?.aborted) { done(); return }
      if (client.readyState !== WebSocket.OPEN || client.bufferedAmount > maxBufferedBytes) { reject(new Error('Connection unavailable')); return }
      if (frame.type !== 'pong' && !('subscriptionId' in frame) && !('loginId' in frame)) {
        const notifications = this.notifications.get(client)
        notifications?.delete(frame.type)
        if (!notifications?.size) this.notifications.delete(client)
      }
      client.send(JSON.stringify(frame), error => error ? reject(error) : done())
    }))
    this.sends.set(client, pending)
    return pending
  }
  private notify(type: Notification) {
    for (const client of this.ws?.clients ?? []) {
      const pending = this.notifications.get(client) ?? new Set()
      if (pending.has(type)) continue
      pending.add(type)
      this.notifications.set(client, pending)
      // Notifications only request a refresh; coalesce each kind while a frame is pending.
      void this.send(client, { type }).catch(() => { this.disposers.get(client)?.(); client.terminate() })
    }
  }
  private connect(client: WebSocket) {
    let current: { id: string; controller: AbortController } | undefined
    const cancel = () => { current?.controller.abort(); current = undefined }
    const logins = new Map<string, { controller: AbortController; stop(): void }>()
    const cancelLogin = (id: string) => {
      const item = logins.get(id)
      item?.controller.abort()
      item?.stop()
      logins.delete(id)
    }
    const cleanup = () => { cancel(); for (const id of logins.keys()) cancelLogin(id); this.disposers.delete(client); this.missedPongs.delete(client); this.sends.delete(client); this.notifications.delete(client) }
    this.disposers.set(client, cleanup)
    this.missedPongs.set(client, 0)
    client.on('pong', () => this.missedPongs.set(client, 0))
    client.on('close', cleanup)
    client.on('error', () => { cleanup(); client.terminate() })
    client.on('message', (data, binary) => {
      if (client.readyState !== WebSocket.OPEN) return
      let frame: unknown
      try {
        const text = Buffer.isBuffer(data)
          ? data.toString('utf8')
          : Array.isArray(data)
            ? Buffer.concat(data).toString('utf8')
            : Buffer.from(data).toString('utf8')
        frame = binary ? undefined : JSON.parse(text)
      } catch { frame = undefined }
      if (!validFrame(frame)) { cleanup(); client.close(1008, 'Invalid subscription frame'); return }
      if (frame.type === 'ping') {
        void this.send(client, { type: 'pong', probeId: frame.probeId }).catch(() => { cleanup(); client.terminate() })
        return
      }
      if (frame.type === 'unsubscribe') {
        if (current?.id === frame.subscriptionId) cancel()
        return
      }
      if (frame.type === 'unsubscribe_model_oauth') {
        cancelLogin(frame.loginId)
        return
      }
      if (frame.type === 'subscribe_model_oauth') {
        const { loginId } = frame
        cancelLogin(loginId)
        const controller = new AbortController()
        try {
          const stop = this.modelOAuth.subscribe(loginId, state => {
            void this.send(client, { type: 'model_oauth_state', loginId, state }, controller.signal)
              .catch(() => { cleanup(); client.terminate() })
          })
          logins.set(loginId, { controller, stop })
        } catch {
          void this.send(client, { type: 'model_oauth_expired', loginId }).catch(() => { cleanup(); client.terminate() })
        }
        return
      }
      cancel()
      const subscription = current = { id: frame.subscriptionId, controller: new AbortController() }
      const { sessionId } = frame
      const signal = subscription.controller.signal
      const send = async (event: BrowserEvent | { type: 'subscription_error'; error: string } | { type: 'subscription_restoring' }) => {
        try { await this.send(client, { ...event, sessionId, subscriptionId: subscription.id }, signal) }
        catch { cleanup(); client.terminate() }
      }
      void (async () => {
        let release: (() => void) | undefined
        let restoring = false
        try {
          await this.sends.get(client)
          if (signal.aborted) return
          const lease = await this.sessions.acquirePublic(sessionId, signal, () => {
            restoring = true
            void send({ type: 'subscription_restoring' })
          })
          if (!lease) { await send({ type: 'subscription_error', error: '会话已不可用' }); return }
          release = lease.release
          if (signal.aborted) return
          signal.addEventListener('abort', release, { once: true })
          for await (const event of lease.session.subscribe(signal)) {
            if (signal.aborted) break
            await send(browserEvent(event))
          }
        } catch (error) {
          if (!signal.aborted && error instanceof SessionReadError) await send({ type: 'subscription_error', error: error.message })
          else if (!signal.aborted && restoring && !release) await send({ type: 'subscription_error', error: '无法恢复会话，请重试。' })
          else if (!signal.aborted) { cleanup(); client.close(1011, 'Subscription unavailable') }
        } finally {
          if (release) {
            signal.removeEventListener('abort', release)
            release()
          }
        }
      })()
    })
  }
  close(): Promise<void> {
    if (this.closing) return this.closing
    this.sessions?.freezeQueues()
    this.closing = (async () => {
      const oauth = this.modelOAuth.close()
      await this.scheduleRunner?.stop()
      this.scheduleRunner = undefined
      this.schedules = undefined
      if (this.heartbeat) clearInterval(this.heartbeat)
      this.heartbeat = undefined
      if (this.attachmentCleanup) clearInterval(this.attachmentCleanup)
      this.attachmentCleanup = undefined
      this.selection?.abort()
      this.stopWatching?.()
      this.stopWatching = undefined
      this.stopWatchingMcp?.()
      this.stopWatchingMcp = undefined
      for (const cleanup of this.disposers.values()) cleanup()
      for (const client of this.ws?.clients ?? []) client.terminate()
      this.missedPongs.clear()
      const server = this.server
      const ws = this.ws
      this.server = undefined
      this.ws = undefined
      const appConnections = this.appConnections
      this.appConnections = undefined
      const mcp = this.mcp
      this.mcp = undefined
      const plugins = this.plugins
      this.plugins = undefined
      try {
        const results = await Promise.allSettled([this.sessions?.close(), plugins?.close(), appConnections?.close(), mcp?.close(), oauth, this.modelSettings.close()])
        const failure = results.find(result => result.status === 'rejected')
        if (failure) throw failure.reason
      }
      finally {
        cleanupSessionResources()
        this.store?.close()
        this.store = undefined
        if (ws) await new Promise<void>(done => ws.close(() => done()))
        this.listenOrigin = undefined
        if (server?.listening) await new Promise<void>((done, reject) => { server.close(error => error ? reject(error) : done()); server.closeAllConnections() })
      }
    })()
    return this.closing
  }
}
