import type { CacheRetention, ModelThinkingLevel } from '@earendil-works/pi-ai'
export type { CacheRetention } from '@earendil-works/pi-ai'
import type { CredentialStatus } from '@agent-learning/credentials'
import type { TSchema } from 'typebox'
import type { CustomProviderDefinition } from './models-config.js'

export type ModelMessage = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage

export type SystemMessage = {
  role: 'system'
  content: string | TextContent[]
  /** A complete prompt and tool set. The latest snapshot replaces earlier system state. */
  snapshot?: true
  sections?: Record<string, string | null>
  toolsAdded?: Tool[]
  toolsRemoved?: { name: string }[]
  timestamp: number
}

export type UserMessage = {
  role: 'user'
  content: string | (TextContent | ImageContent)[]
  uploadMessageId?: string
  timestamp: number
}

export type AssistantMessage = {
  role: 'assistant'
  content: (TextContent | ThinkingContent | ToolCall)[]
  api: string
  provider: string
  model: string
  responseId?: string
  responseModel?: string
  providerThinkingLevel?: string
  stopReason: 'pending' | ModelStopReason
  errorMessage?: string
  errorCode?: 'context_overflow' | import('./selection.js').ModelInteractionErrorCode
  failure?: ModelFailureInfo & { attempts?: 5 }
  usage?: ModelUsage
  timestamp: number
  durationMs?: number
}

export type ToolResultMessage = {
  role: 'toolResult'
  toolCallId: string
  toolName: string
  imageResultId?: string
  content: (TextContent | ImageContent)[]
  isError: boolean
  timestamp: number
}

export type TextContent = {
  type: 'text'
  text: string
  textSignature?: string
}

export type ImageContent = {
  type: 'image'
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp'
  data: string
}

export type ThinkingContent = {
  type: 'thinking'
  thinking: string
  thinkingSignature?: string
  redacted?: boolean
}

export type ToolCall = {
  type: 'toolCall'
  id: string
  name: string
  arguments: JsonObject
  argumentsError?: string
  thoughtSignature?: string
  namespace?: string
}

export type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject

export type JsonObject = {
  [key: string]: JsonValue
}

export type ModelUsage = {
  /** Total input, including reported cache reads and writes. */
  input?: number
  output?: number
  /** Provider-reported total, when available. */
  total?: number
  cacheRead?: number
  cacheWrite?: number
}

export type ModelFailureKind =
  | 'connection' | 'connection-reset' | 'stream-read' | 'stream-ended' | 'timeout'
  | 'temporary-rate-limit' | 'rate-limit' | 'internal' | 'bad-gateway' | 'unavailable' | 'gateway-timeout'
  | 'overloaded' | 'capacity' | 'balance' | 'quota' | 'authentication' | 'permission'
  | 'invalid-request' | 'configuration' | 'context-capacity' | 'unknown' | 'request-error' | 'response-error' | 'http-error'

export type ModelFailureInfo = { kind: ModelFailureKind; status?: number; retryAt?: number }

export type ModelStopReason = 'stop' | 'length' | 'toolUse' | 'error' | 'aborted'


export type ModelInfo = {
  id: string
  name: string
  provider: string
  api: string
  contextWindow: number
  maxTokens: number
  supportsImages?: boolean
  reasoningEfforts?: ReasoningEffort[]
  defaultReasoningEffort?: ReasoningEffort
}

export type ReasoningEffort = ModelThinkingLevel

export type ModelSelection = {
  directoryVersion?: 1
  provider: string
  modelId: string
  reasoningEffort?: ReasoningEffort
}

export type ModelStreamOptions = {
  signal?: AbortSignal
  reasoningEffort?: ReasoningEffort
  sessionId?: string
  cacheRetention?: CacheRetention
  snapshotPartials?: boolean
  /** Checkpoints dispatch, first output and changes to reported usage. */
  onRequestProgress?(request: ModelRequestProgress): void
  /** Called before the terminal stream event, once per dispatched request. */
  onRequestSettled?(request: ModelRequest): void
  onProviderStreamEvent?(data: unknown): void | Promise<void>
  onProviderResponse?(response: { status: number; headers: Record<string, string> }): void | Promise<void>
}

/** One dispatched request, including attempts that failed before returning content. */
export type ModelRequest = Pick<AssistantMessage, 'model' | 'api' | 'provider' | 'usage'> & {
  id: string
  sessionId?: string
  startedAt: number
  firstOutputAt?: number
  endedAt: number
  durationMs: number
  stopReason: ModelStopReason
}

export type ModelRequestProgress = Omit<ModelRequest, 'stopReason'> & { stopReason: 'pending' }

export type ModelDiscovery = {
  models: ModelInfo[]
  providers: ModelProviderInfo[]
  defaultSelection?: ModelSelection
  configVersion: string
  configError?: string
  credentialFileError?: 'unreadable'
  reservedProviderIds?: string[]
}

export type ModelProviderInfo = {
  id: string
  name: string
  kind: 'builtin' | 'custom'
  authMethods: ('api_key' | 'oauth')[]
  authSource?: 'file' | 'environment' | 'local'
  authType?: 'api_key' | 'oauth'
  status: CredentialStatus
  definition?: CustomProviderDefinition
}

export type ContextEstimate = {
  systemTokens: number
  toolsTokens: number
  messageTokens: number
}

export type ModelContext = {
  /** Legacy opening prompt and declarations. A system snapshot takes precedence on the wire. */
  systemPrompt?: string
  messages: ModelMessage[]
  tools?: Tool[]
  omittedToolImageResults?: ReadonlySet<string>
  currentUserMessageId?: string
  currentTurnUserMessageIds?: readonly string[]
}

export type Tool<TParameters extends TSchema = TSchema> = {
  name: string
  description: string
  parameters: TParameters
}

export type ModelEvent =
  | { type: 'start'; partial: AssistantMessage }
  | { type: 'text_start'; contentIndex: number; partial: AssistantMessage }
  | { type: 'text_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
  | { type: 'text_end'; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: 'thinking_start'; contentIndex: number; partial: AssistantMessage }
  | { type: 'thinking_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
  | { type: 'thinking_end'; contentIndex: number; content: string; partial: AssistantMessage }
  | { type: 'toolcall_start'; contentIndex: number; partial: AssistantMessage }
  | { type: 'toolcall_delta'; contentIndex: number; delta: string; partial: AssistantMessage }
  | { type: 'toolcall_end'; contentIndex: number; toolCall: ToolCall; partial: AssistantMessage }
  | { type: 'done'; reason: 'stop' | 'length' | 'toolUse'; message: AssistantMessage }
  | { type: 'error'; reason: 'error' | 'aborted'; error: AssistantMessage }

export interface ModelEventStream extends AsyncIterable<ModelEvent> {
  result(): Promise<AssistantMessage>
}
