import type { AssistantMessage, JsonObject, ModelContext, ModelEvent, ModelInfo, ModelMessage, ModelStreamOptions, ReasoningEffort, Tool, ToolCall, ToolResultMessage } from '@agent-learning/model'

export type ExecutableTool = Tool & {
  executionMode?: 'parallel' | 'sequential'
  /** The tool registers its work in call order, then executes it independently. */
  orderedRegistration?: true
  nestedExecution?: true
  /** Normalize supported input shapes before tool hooks, preserving the original call. */
  prepareArguments?(arguments_: JsonObject): JsonObject
  validateArguments?(arguments_: JsonObject): boolean
  execute(arguments_: JsonObject, context: ToolExecutionContext):
    Promise<string | ToolResultMessage['content'] | (Pick<ToolResultMessage, 'content' | 'isError'> & { errorCode?: string })>
}

export type ToolExecutionContext = {
  signal: AbortSignal
  toolCallId: string
  contentIndex: number
  nestedToolCallId?: string
  recordDetails(details: unknown): void
  registerExecution?<T>(submit: () => Promise<T>): Promise<T>
  /** Start a queued call under the current permissions and record its actual start. */
  startExecution?<T>(execute: () => Promise<T>): Promise<T>
  nestedTools?(): readonly ExecutableTool[]
  discoverNestedTools?(query: string, exact: boolean, signal: AbortSignal): Promise<readonly ExecutableTool[]>
  executeTool?(name: string, args: unknown, signal: AbortSignal): Promise<NestedToolOutcome>
}

export type NestedToolOutcome = {
  result: ToolResultMessage
  details: unknown[]
  executed: boolean
  errorCode?: string
  actualArguments?: JsonObject
  rewritten: boolean
}

export type NestedToolCheckpoint = {
  contentIndex: number
  id: string
  name: string
  arguments: JsonObject
} & (
  | { status: 'running' }
  | { status: 'succeeded' | 'failed' | 'not-executed' | 'stopped'; outcome: NestedToolOutcome }
)

export type AgentObservations = {
  agent_start: Record<never, never>
  agent_end: { messages: ModelMessage[] }
  turn_start: { turnIndex: number; timestamp: number }
  message_start: { message: ModelMessage }
  message_update: { message: AssistantMessage; assistantMessageEvent: ModelEvent }
  tool_execution_start: { toolCallId: string; toolName: string; args: JsonObject }
  tool_execution_end: { toolCallId: string; toolName: string; result: ToolResultMessage; isError: boolean }
}

export type AgentRunInput = Pick<ModelStreamOptions, 'sessionId' | 'cacheRetention'> & {
  model: ModelInfo
  reasoningEffort?: ReasoningEffort
  context: ModelContext
  tools?: ExecutableTool[]
  signal: AbortSignal
  saveToolCheckpoint?(checkpoint:
    | { type: 'assistant'; message: AssistantMessage }
    | (Extract<AgentEvent, { type: 'tool_result' }> & { executed: boolean })
  ): void | Promise<void>
  resolveNestedTools?(): readonly ExecutableTool[]
  discoverNestedTools?: ToolExecutionContext['discoverNestedTools']
  saveNestedToolCheckpoint?(checkpoint: NestedToolCheckpoint): void | Promise<void>
  afterStep?(reply: AssistantMessage, hasTools: boolean): boolean | Promise<boolean>
  beforeToolCall?(call: ToolCall, tool?: ExecutableTool, nested?: boolean): { code: string; message: string } | undefined
  prepareToolCall?(call: ToolCall, tool: ExecutableTool, nested?: boolean, signal?: AbortSignal): Promise<{ arguments: JsonObject; denial?: string }>
  rewriteToolResult?(call: ToolCall, result: ToolResultMessage, tool: ExecutableTool | undefined, signal: AbortSignal,
    details: readonly unknown[]): Promise<{ result: ToolResultMessage; sourceHandled?: boolean }>
  finalizeToolResult?(result: ToolResultMessage, details: readonly unknown[], sourceHandled: boolean, contentRewritten: boolean): Promise<ToolResultMessage>
  observe?<K extends keyof AgentObservations>(type: K, event: AgentObservations[K]): void | Promise<void>
  userMessage?: ModelMessage
  streamOptions?(): Pick<ModelStreamOptions, 'onProviderStreamEvent' | 'onProviderResponse' | 'onRequestProgress' | 'onRequestSettled' | 'snapshotPartials'> | undefined
  resolveTools?(): ExecutableTool[]
  finalizeContext?(context: ModelContext): FinalizedContext | Promise<FinalizedContext>
  prepareContext?(context: ModelContext): ModelContext | { error: string } | Promise<ModelContext | { error: string }>
}

type FinalizedContext = ModelContext | { error: string } | { reprepare: true } | { stop: AssistantMessage }

export type AgentEvent =
  | { type: 'model'; event: ModelEvent; context: ModelContext }
  | { type: 'tool_start'; contentIndex: number; actualArguments?: JsonObject }
  | { type: 'tool_result'; contentIndex: number; result: ToolResultMessage; details: unknown[]; errorCode?: string; actualArguments?: JsonObject }

export type AgentResult =
  | { type: 'response'; message: AssistantMessage }
  | { type: 'failure'; reason: 'error' | 'aborted'; message: string; afterReply: boolean }
