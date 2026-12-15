export { isFileChangeResult, NO_FINAL_NEWLINE } from '@agent-learning/coding-agent/file-change'
export type { FileChange } from '@agent-learning/coding-agent/file-change'
export { isPresentedFilesResult } from '@agent-learning/coding-agent/presented-files'
export type { PresentedFile } from '@agent-learning/coding-agent/presented-files'
import type { ModelSelection } from '@agent-learning/model'
import type {
  ConversationMessage as StoredMessage, ConversationSnapshot as StoredSnapshot, ConversationUpdate as StoredUpdate,
  PermissionMode, SessionSummary, SkillInvocation, SubmissionPending, SkillSummary, SubmissionAccepted, SubmissionHandled, SubmissionSources, FinishedBashJob, RunningBashJob,
} from '@agent-learning/coding-agent'
import type { WorkspaceRegistration } from '../workspaces.js'
import type { ScheduledPlan, ScheduledRunView as StoredScheduledRun } from '@agent-learning/scheduler'

export type {
  ExtensionNotice, NestedToolCallRecord, ActiveContent, CompactionRecord, ContextUsage, ModelFrame, ModelRetryState, PermissionMode, RunRecord, RunningState, SaveFailure,
  GoalCheck, GoalControlInput, GoalView, SessionSummary, SkillSource, SubmissionAccepted, MessageAttachment, PlanState, InteractionState, PendingMessage, QuestionAnswer, QuestionReply, QuestionWaitSettings, QueueAction, QueueResult, UserQuestion, UserQuestionBatch,
} from '@agent-learning/coding-agent'
export { isPermissionMode } from '@agent-learning/coding-agent/permissions'
export type { WorkspaceView } from '../workspaces.js'
export type { WebSettingsView } from '../web-settings.js'
export type { AppConnectionView, AppConnectionStart, AppConnectionCancel, ComposioSettingsView, McpOAuthResult, McpOAuthStartView, McpServerView, ManagedSkillView, PluginView } from '@agent-learning/coding-agent'

export type SaveMcpServerRequest = { name: string } & ({
  transport?: 'http'
  url: string
  authMode: 'token' | 'oauth'
  token?: string
  clientId?: string
  clientSecret?: string
} | { transport: 'stdio'; command: string; args: string[] })

export type WorkspaceSkills = { skills: Omit<SkillSummary, 'path' | 'packageRoot'>[]; complete: boolean }
export type SkillInvocationView = Pick<SkillInvocation, 'name' | 'source'> &
  ({ status: 'loaded' } | { status: 'failed'; reason: string })
export type ConversationMessage = Omit<StoredMessage, 'skillInvocation' | 'references' | 'toolDisplay' | 'agentSource'> & {
  skillInvocation?: SkillInvocationView
  references?: Pick<NonNullable<StoredMessage['references']>[number], 'sourceSessionId' | 'label'>[]
  agentSource?: Omit<NonNullable<StoredMessage['agentSource']>, 'modelText'>
}
export type ConversationSnapshot = Omit<StoredSnapshot, 'messages'> & { messages: ConversationMessage[] }
export type DirectoryListing = {
  path: string
  entries: { name: string; kind: 'directory' | 'file' }[]
  truncated: boolean
}
export type SessionFileMetadata = {
  path: string
  name: string
  kind: 'markdown' | 'text' | 'image' | 'external' | 'unsupported'
  size: number
  version: string
  desktopAvailable: boolean
  canOpen: boolean
}
export type SessionFileActionResult = { status: 'opened' | 'revealed' | 'download' }
export type SessionFileErrorCode = 'outside_workspace' | 'invalid_path' | 'not_found' | 'symlink' | 'not_file' | 'protected_path' | 'unreadable'
  | 'too_large' | 'unsupported_content' | 'open_blocked' | 'open_failed' | 'changed' | 'invalid_origin' | 'request_failed'
type Change = StoredUpdate['change']
type Accepted = Extract<Change, { type: 'accepted' }>
type GoalChange = Extract<Change, { type: 'goal' }>
export type ConversationUpdate = Omit<StoredUpdate, 'change'> & {
  change: Exclude<Change, { type: 'accepted' | 'task' | 'goal' }>
    | (Omit<GoalChange, 'conclusion'> & { conclusion?: ConversationMessage })
    | (Omit<Accepted, 'user' | 'steering'> & { user: ConversationMessage; steering?: ConversationMessage[] })
    | ({ type: 'task'; running: StoredSnapshot['running'] }
      & ({ message: ConversationMessage; messageIndex: number } | { message?: never; messageIndex?: never }))
}

export type WorkspacePick = { cancelled: true } | ({ cancelled: false } & WorkspaceRegistration)
export type CreateSessionRequest = { workspaceId: string; permissionMode?: PermissionMode }
export type SessionList = { sessions: SessionSummary[] }
export type ScheduleView = Omit<ScheduledPlan, 'creationRunId' | 'deleted'>
export type ScheduledRunView = Omit<StoredScheduledRun, 'submission'>
export type SchedulePatch = { action: 'pause' | 'resume' } | {
  action: 'update'; prompt?: string; schedule?: ScheduleView['schedule']; sessionMode?: ScheduleView['sessionMode']
}
export type SubmitMessageRequest = Pick<ModelSelection, 'modelId'> & Partial<ModelSelection> & SubmissionSources
  & { clientMessageId: string; text: string; sessionId: string; mode?: 'steer' }
export type SaveModelSelectionRequest = ModelSelection & { sessionId?: string }
export type SubmitMessageAccepted = SubmissionAccepted & { sessionId: string }
export type SubmitMessageResult = SubmitMessageAccepted | ((SubmissionHandled | SubmissionPending) & { sessionId: string })
export type StartSessionRequest = Omit<SubmitMessageRequest, 'sessionId' | 'mode'> & { workspaceId: string; permissionMode?: PermissionMode; draftSessionId?: string }
export type PermissionSettings = { defaultPermissionMode: PermissionMode }
export type SessionPermission = { permissionMode: PermissionMode }
export type StartSessionAccepted = { session: SessionSummary; accepted: SubmitMessageAccepted }
export type StartSessionResult = StartSessionAccepted | (SubmissionHandled & { draftSessionId: string })
export type AbortRequest = { sessionId: string; runId: string }
export type AbortResult = AbortRequest & { handled: boolean }
export type BashJobsView = { sessionId: string; jobs: RunningBashJob[] }
export type StopBashJobResult = { sessionId: string; job: FinishedBashJob }
export type InterfaceLanguage = 'en' | 'zh-CN'
export type LanguageSettings = { language: InterfaceLanguage }

export type MemorySettingsView = { memoryEnabled: boolean }
export type UserMemoryView = { markdown: string; revision: number }
export type ProjectMemoryEntryView = {
  entryId: string; revision: number; title: string; summary: string; path: string; line: string
}
export type ProjectMemoryView = {
  projectId: string; name: string; path: string; directoryPath: string; markdown: string
  count: number; bytes: number; entries: ProjectMemoryEntryView[]
}
export type ProjectMemoriesView = { projects: ProjectMemoryView[] }
export type DeleteMemoryEntryView = { project: ProjectMemoryView | null }

type SubscriptionTarget = { sessionId: string; subscriptionId: string }

export type ClientFrame =
  | ({ type: 'subscribe' } & SubscriptionTarget)
  | { type: 'unsubscribe'; subscriptionId: string }
  | { type: 'subscribe_model_oauth'; loginId: string }
  | { type: 'unsubscribe_model_oauth'; loginId: string }
  | { type: 'ping'; probeId: string }

export type ServerFrame =
  | ({ type: 'snapshot'; snapshot: ConversationSnapshot } & SubscriptionTarget)
  | ({ type: 'update'; update: ConversationUpdate } & SubscriptionTarget)
  | ({ type: 'subscription_restoring' } & SubscriptionTarget)
  | ({ type: 'subscription_error'; error: string } & SubscriptionTarget)
  | { type: 'model_oauth_state'; loginId: string; state: ModelLoginState }
  | { type: 'model_oauth_expired'; loginId: string }
  | { type: 'pong'; probeId: string }
  | { type: 'models_changed' | 'workspaces_changed' | 'sessions_changed' | 'session_activity_changed' | 'web_settings_changed' | 'permission_settings_changed' | 'mcp_settings_changed' }

export type BrowserCookiePayload = {
  version: 1
  authority: string
  issuedAt: number
  expiresAt: number
}

export type CustomProviderSaveRequest = {
  mode: 'create' | 'edit'
  configVersion: string
  definition: import('@agent-learning/model').CustomProviderDefinition
  key: { action: 'keep' | 'clear' } | { action: 'replace'; apiKey: string }
}

export type DiscoverProviderModelsRequest = {
  baseUrl: string
  api: import('@agent-learning/model').EndpointApi
  apiKey?: string
  reuseCredentialFor?: string
}

export type ModelLoginNotice = {
  type: 'auth_url' | 'device_code' | 'info' | 'progress'
  message: string
  url?: string
  code?: string
}

export type ModelLoginPrompt = {
  promptId: string
  type: 'text' | 'secret' | 'select' | 'manual_code'
  message: string
  placeholder?: string
  allowEmpty?: boolean
  options?: { id: string; label: string; description?: string }[]
}

const modelOAuthErrorCodes = ['port_busy', 'provider_busy', 'expired', 'cancelled', 'write_failed',
  'unsupported', 'closed', 'invalid', 'failed'] as const
export type ModelOAuthErrorCode = typeof modelOAuthErrorCodes[number]
export function isModelOAuthErrorCode(value: unknown): value is ModelOAuthErrorCode {
  return modelOAuthErrorCodes.some(code => code === value)
}

const settingsErrorCodes = ['config_conflict', 'config_corrupted', 'provider_reserved', 'provider_not_found',
  'invalid_settings', 'settings_failed', 'discovery_failed', 'oauth_replace_required'] as const
export type SettingsErrorCode = typeof settingsErrorCodes[number]
export function isSettingsErrorCode(value: unknown): value is SettingsErrorCode {
  return settingsErrorCodes.some(code => code === value)
}

export type ModelLoginState = {
  loginId: string
  providerId: string
  status: 'waiting' | 'done' | 'cancelled' | 'failed'
  version: number
  notice?: ModelLoginNotice
  prompt?: ModelLoginPrompt
  noticeCode?: 'port_busy_manual'
  errorCode?: ModelOAuthErrorCode
}
