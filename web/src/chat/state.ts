import { isModelId, isModelInteractionErrorCode, isModelProviderId } from '@agent-learning/model/selection'
import { isFileChangeResult, isPermissionMode, isPresentedFilesResult } from '@agent-learning/server/protocol'
import type { ActiveContent, CompactionRecord, ConversationMessage, ConversationSnapshot, ExtensionNotice, GoalView, InteractionState, ModelLoginState, NestedToolCallRecord, PlanState, RunRecord, SaveFailure, ServerFrame, SkillSource } from '@agent-learning/server/protocol'
import type { AssistantMessage, ModelFailureKind, ModelMessage, ModelSelection, ReasoningEffort } from '@agent-learning/model'
import type { LocalSubmission } from '../types'
import { retryReasons, terminalOnly } from './model-retry'
import type { CopyKey } from '../i18n/en'

export type ConnectionState = 'connecting' | 'awaitingSnapshot' | 'ready' | 'disconnected'
export type ChatState = {
  sessionId: string | null
  connection: ConnectionState
  snapshot: ConversationSnapshot | null
  slow: boolean
  error: string | null
  connectionNotice?: CopyKey
}
export type SubscribeModelOAuth = (loginId: string, onState: (state: ModelLoginState) => void, onExpired: () => void, onConnected?: () => void) => () => void
export type Subscription = (() => void) & { reconnect?: () => void; requestSnapshot?: () => void; subscribeModelOAuth?: SubscribeModelOAuth; setSession: (sessionId: string | null) => void }
export type Subscribe = (onState: (state: ChatState) => void, onModelsChanged?: () => void, onWorkspacesChanged?: () => void, onWebSettingsChanged?: () => void, onSessionsChanged?: () => void, onPermissionSettingsChanged?: () => void, onExtensionNotice?: (notice: ExtensionNotice, sessionId: string) => void, onMcpSettingsChanged?: () => void, onSessionActivityChanged?: () => void) => Subscription
export const initialState: ChatState = { sessionId: null, connection: 'connecting', snapshot: null, slow: false, error: null }

const record = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
export const extensionNotice = (value: unknown): value is ExtensionNotice =>
  record(value) && typeof value.message === 'string' && typeof value.level === 'string' && ['info', 'warning', 'error'].includes(value.level)
export const reasoningEffort = (value: unknown): value is ReasoningEffort =>
  typeof value === 'string' && ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(value)

export function modelSelection(value: unknown): value is ModelSelection {
  return record(value) && isModelProviderId(value.provider)
    && isModelId(value.modelId)
    && (value.directoryVersion === undefined || value.directoryVersion === 1)
    && (value.reasoningEffort === undefined || reasoningEffort(value.reasoningEffort))
}

const sequence = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value)
const textContent = (value: unknown) => record(value) && value.type === 'text' && typeof value.text === 'string'
const toolPosition = (value: unknown) => record(value) && typeof value.assistantMessageId === 'string' && sequence(value.contentIndex)
  && (value.actualArguments === undefined || record(value.actualArguments))
const retryTime = (value: unknown) => sequence(value) && value <= 8.64e15
const failureKind = (value: unknown): value is ModelFailureKind => typeof value === 'string' && Object.hasOwn(retryReasons, value)
const failureStatus = (kind: ModelFailureKind, status: unknown) =>
  kind === 'http-error' ? sequence(status) && status >= 400 && status <= 599 : status === undefined
function modelFailure(value: unknown) {
  return record(value) && failureKind(value.kind) && failureStatus(value.kind, value.status)
    && (value.attempts === undefined || value.attempts === 5 && value.kind !== 'connection' && !terminalOnly.has(value.kind))
    && (value.retryAt === undefined || retryTime(value.retryAt) && value.kind !== 'connection' && !terminalOnly.has(value.kind))
}
function retryState(value: unknown) {
  if (!record(value) || (value.incomplete !== undefined && value.incomplete !== true)
    || !(value.phase === 'waiting' ? retryTime(value.retryAt) : value.phase === 'retrying' && value.retryAt === undefined)) return false
  if (value.mode === 'connection') {
    return value.reason === 'connection' && value.status === undefined && value.attempt === undefined && value.maxAttempts === undefined
  }
  return value.mode === 'limited' && failureKind(value.reason) && value.reason !== 'connection' && !terminalOnly.has(value.reason)
    && sequence(value.attempt) && value.attempt >= 1 && value.attempt <= 5 && value.maxAttempts === 5
    && failureStatus(value.reason, value.status)
}
function activeBlock(value: unknown): value is ActiveContent {
  return record(value) && typeof value.messageId === 'string' && sequence(value.contentIndex)
    && (value.type === 'text' || value.type === 'thinking' || value.type === 'toolCall' && typeof value.argumentsText === 'string')
}
const runningState = (value: unknown) => record(value) && typeof value.runId === 'string' && value.runId.length > 0 && (
  value.kind === 'compaction' ? value.phase === 'compaction' && value.retry === undefined
  : value.kind === 'task' && typeof value.assistantMessageId === 'string'
    && ['model', 'tools', 'compaction'].includes(value.phase as string)
    && Array.isArray(value.activeTools) && value.activeTools.every(toolPosition)
    && (value.phase === 'tools' || value.activeTools.length === 0)
    && (value.retry === undefined || value.phase === 'model' && retryState(value.retry))
)
const nonnegative = (value: unknown): value is number => finite(value) && value >= 0
const usage = (value: unknown) => record(value) && ['input', 'output', 'total'].every(key => value[key] === undefined || nonnegative(value[key]))
const cacheCoverage = (value: unknown) => record(value) && sequence(value.requests) && sequence(value.inputTokens)
function sessionModelUsage(value: unknown): value is NonNullable<ConversationSnapshot['modelUsage']> {
  return record(value)
    && ['turns', 'steps', 'requests'].every(key => sequence(value[key]))
    && ['llmMs', 'averageFirstOutputMs', 'outputTokensPerSecond', 'inputTokens', 'outputTokens',
      'cacheReadTokens', 'cacheWriteTokens', 'cacheHitRate'].every(key => value[key] === null || nonnegative(value[key]))
    && cacheCoverage(value.cacheCoverage) && (value.cacheWriteCoverage === undefined || cacheCoverage(value.cacheWriteCoverage))
}
const contextUsage = (value: unknown) => value === null || record(value)
  && (value.tokens === undefined || nonnegative(value.tokens))
  && (value.contextWindow === undefined || nonnegative(value.contextWindow) && value.contextWindow > 0)
  && (value.compactionTriggerTokens === undefined || nonnegative(value.compactionTriggerTokens) && value.compactionTriggerTokens > 0)
  && record(value.breakdown) && nonnegative(value.breakdown.messageTokens)
  && (value.breakdown.systemTokens === undefined || nonnegative(value.breakdown.systemTokens))
  && (value.breakdown.toolsTokens === undefined || nonnegative(value.breakdown.toolsTokens))
const filePath = (value: unknown) => typeof value === 'string' && value.length > 0 && !value.includes('\0')
const fileOperations = (value: unknown) => record(value)
  && Array.isArray(value.readFiles) && value.readFiles.every(filePath)
  && Array.isArray(value.modifiedFiles) && value.modifiedFiles.every(filePath)
function fileOperation(value: unknown, message: ModelMessage): boolean {
  if (value === undefined) return true
  if (message.role !== 'toolResult' || !record(value) || !filePath(value.path)) return false
  return value.kind === 'read' ? message.toolName === 'read'
    : value.kind === 'modified' && (message.toolName === 'write' || message.toolName === 'edit')
}
function compactionRecord(value: unknown): value is CompactionRecord {
  if (!record(value) || typeof value.id !== 'string' || !value.id || !['manual', 'auto', 'overflow'].includes(value.trigger as string)
    || !finite(value.startedAt) || (value.clientMessageId !== undefined && typeof value.clientMessageId !== 'string')
    || (value.summaryUsage !== undefined && !usage(value.summaryUsage))
    || (value.fileOperations !== undefined && (value.status !== 'success' || !fileOperations(value.fileOperations)))) return false
  if (value.status === 'running') return true
  if (!finite(value.finishedAt)) return false
  if (['failed', 'aborted', 'skipped', 'interrupted'].includes(value.status as string)) return typeof value.reason === 'string'
  return value.status === 'success' && typeof value.summary === 'string' && !!value.summary.trim()
    && typeof value.firstKeptMessageId === 'string' && typeof value.contextLastMessageId === 'string'
    && nonnegative(value.estimatedBefore) && nonnegative(value.estimatedAfter) && value.estimatedAfter < value.estimatedBefore
    && (value.followupMessageId === undefined || typeof value.followupMessageId === 'string')
}

function modelMessage(value: unknown): value is ModelMessage {
  if (!record(value) || !finite(value.timestamp)) return false
  if (value.role === 'user') {
    return typeof value.content === 'string' || (Array.isArray(value.content) && value.content.every(textContent))
  }
  if (value.role === 'toolResult') {
    return typeof value.toolCallId === 'string' && typeof value.toolName === 'string' && typeof value.isError === 'boolean'
      && Array.isArray(value.content) && value.content.every(textContent)
  }
  return value.role === 'assistant' && typeof value.api === 'string' && typeof value.provider === 'string'
    && typeof value.model === 'string' && (value.errorMessage === undefined || typeof value.errorMessage === 'string') && ['pending', 'stop', 'length', 'toolUse', 'error', 'aborted'].includes(value.stopReason as string)
    && (value.failure === undefined || value.stopReason === 'error' && modelFailure(value.failure))
    && (value.usage === undefined || usage(value.usage))
    && (value.errorCode === undefined || value.errorCode === 'context_overflow' || isModelInteractionErrorCode(value.errorCode))
    && Array.isArray(value.content) && value.content.every(block => record(block) && (
      textContent(block) || (block.type === 'thinking' && typeof block.thinking === 'string')
      || (block.type === 'toolCall' && typeof block.id === 'string' && typeof block.name === 'string' && record(block.arguments) && (block.argumentsError === undefined || typeof block.argumentsError === 'string'))
    ))
}

export const isSkillSource = (value: unknown): value is SkillSource =>
  value === 'project-si' || value === 'project-agents' || value === 'user-si' || value === 'user-agents' || value === 'bundled' || value === 'plugin'

function skillInvocation(value: unknown, message: ModelMessage): boolean {
  return value === undefined || (message.role === 'user' && record(value) && typeof value.name === 'string'
    && isSkillSource(value.source) && (value.status === 'loaded' || (value.status === 'failed' && typeof value.reason === 'string')))
}

export function messageAttachment(value: unknown): value is NonNullable<ConversationMessage['attachments']>[number] {
  return record(value) && typeof value.id === 'string' && !!value.id
    && typeof value.name === 'string' && !!value.name
    && ['image/png', 'image/jpeg', 'image/webp', 'text/plain'].includes(value.mediaType as string)
    && sequence(value.size)
}

function pendingMessage(value: unknown) {
  return record(value) && typeof value.clientMessageId === 'string' && typeof value.text === 'string'
    && (value.attachments === undefined || Array.isArray(value.attachments) && value.attachments.every(messageAttachment))
}

function questionAnswer(value: unknown) {
  return record(value) && typeof value.id === 'string' && Array.isArray(value.selected)
    && value.selected.every(label => typeof label === 'string') && (value.custom === undefined || typeof value.custom === 'string')
}

function question(value: unknown) {
  return record(value) && typeof value.id === 'string' && typeof value.question === 'string'
    && (value.header === undefined || typeof value.header === 'string')
    && (value.multi_select === undefined || typeof value.multi_select === 'boolean')
    && (value.options === undefined || Array.isArray(value.options) && value.options.every(option =>
      record(option) && typeof option.label === 'string' && (option.description === undefined || typeof option.description === 'string')))
}

function questionBatch(value: unknown) {
  return record(value) && ['id', 'runId', 'assistantMessageId', 'toolCallId'].every(key => typeof value[key] === 'string')
    && ['waiting', 'answered', 'timed-out', 'closed', 'aborted'].includes(value.status as string)
    && Array.isArray(value.questions) && value.questions.length > 0 && value.questions.every(question)
    && (value.deadlineAt === undefined || retryTime(value.deadlineAt))
    && (value.answers === undefined || Array.isArray(value.answers) && value.answers.every(questionAnswer))
    && (value.replyId === undefined || typeof value.replyId === 'string')
    && (value.replyKind === undefined || ['answered', 'late', 'closed'].includes(value.replyKind as string))
}

function interactionState(value: unknown): value is InteractionState {
  return record(value) && record(value.queue) && Array.isArray(value.queue.items) && value.queue.items.every(pendingMessage)
    && (value.queue.paused === null || typeof value.queue.paused === 'string')
    && Array.isArray(value.steering) && value.steering.every(pendingMessage)
    && Array.isArray(value.questions) && value.questions.every(questionBatch)
}

function steeringMessage(value: unknown, runId: string): value is ConversationMessage {
  return conversationMessage(value) && value.message.role === 'user' && value.steering === true && value.runId === runId
}

function sessionReference(value: unknown) {
  return record(value) && typeof value.sourceSessionId === 'string' && !!value.sourceSessionId
    && typeof value.label === 'string' && !!value.label
}

function planState(value: unknown): value is PlanState | null {
  return value === null || record(value) && (value.state === 'planning' || value.state === 'review'
    && typeof value.assistantMessageId === 'string' && !!value.assistantMessageId
    && Array.isArray(value.steps) && value.steps.length > 0 && value.steps.every(step => typeof step === 'string' && !!step.trim()))
}

export function goalView(value: unknown): value is GoalView | null {
  return value === null || record(value) && typeof value.id === 'string' && !!value.id
    && sequence(value.revision) && typeof value.objective === 'string' && !!value.objective.trim()
    && (value.status === 'active' || value.status === 'paused' || value.status === 'done')
    && (value.phase === 'waiting' || value.phase === 'working' || value.phase === 'judging')
    && (value.judgeSaveFailure === undefined || value.judgeSaveFailure === 'storage-full'
      || value.judgeSaveFailure === 'write-failed' || value.judgeSaveFailure === 'unconfirmed')
    && sequence(value.turnsUsed)
    && (value.reason === undefined || typeof value.reason === 'string')
    && (value.evidence === undefined || Array.isArray(value.evidence) && value.evidence.every(id => typeof id === 'string'))
}

function conversationMessage(value: unknown): value is ConversationMessage {
  return record(value) && typeof value.id === 'string' && (value.clientMessageId === undefined || typeof value.clientMessageId === 'string') && modelMessage(value.message)
    && (value.message.role === 'toolResult' ? toolPosition(value.toolCall) : value.toolCall === undefined)
    && (value.toolErrorCode === undefined || (typeof value.toolErrorCode === 'string' && value.message.role === 'toolResult' && value.message.isError))
    && (value.attachments === undefined || value.message.role === 'user' && Array.isArray(value.attachments) && value.attachments.every(messageAttachment))
    && (value.references === undefined || value.message.role === 'user' && Array.isArray(value.references) && value.references.every(sessionReference))
    && (value.runId === undefined || typeof value.runId === 'string')
    && (value.steering === undefined || value.steering === true && value.message.role === 'user' && typeof value.runId === 'string')
    && (value.goalContinuation === undefined || value.goalContinuation === true && value.message.role === 'user')
    && fileOperation(value.fileOperation, value.message) && skillInvocation(value.skillInvocation, value.message)
}

function cleanFileDetails(entry: ConversationMessage): ConversationMessage {
  const { fileChange, presentedFiles, ...rest } = entry
  const validChange = fileChange === undefined || isFileChangeResult(fileChange, entry.message, entry.toolErrorCode)
  const validPresentation = presentedFiles === undefined || isPresentedFilesResult(presentedFiles, entry.message, entry.toolErrorCode)
  if (validChange && validPresentation) return entry
  return { ...rest, ...(validChange && fileChange && { fileChange }), ...(validPresentation && presentedFiles && { presentedFiles }) }
}

function removeDelivered(interaction: InteractionState | undefined, ...messages: ConversationMessage[]) {
  if (!interaction) return {}
  const ids = new Set(messages.map(message => message.clientMessageId))
  return { interaction: {
    ...interaction,
    queue: { ...interaction.queue, items: interaction.queue.items.filter(item => !ids.has(item.clientMessageId)) },
    steering: interaction.steering.filter(item => !ids.has(item.clientMessageId)),
  } }
}

function validRelations(messages: ConversationMessage[], running: ConversationSnapshot['running']): boolean {
  if (new Set(messages.map(entry => entry.id)).size !== messages.length) return false
  const results = new Set<string>()
  for (const [index, entry] of messages.entries()) {
    if (entry.message.role !== 'toolResult' || !entry.toolCall) continue
    const { assistantMessageId, contentIndex } = entry.toolCall
    const assistantIndex = messages.findIndex(item => item.id === assistantMessageId)
    const assistant = messages[assistantIndex]?.message
    const call = assistant?.role === 'assistant' ? assistant.content[contentIndex] : undefined
    const key = `${assistantMessageId}:${contentIndex}`
    if (assistantIndex >= index || call?.type !== 'toolCall' || call.id !== entry.message.toolCallId || call.name !== entry.message.toolName || results.has(key)) return false
    const previous = messages[index - 1]?.toolCall
    if (index > assistantIndex + 1 && (!previous || previous.assistantMessageId !== assistantMessageId || previous.contentIndex >= contentIndex)) return false
    results.add(key)
  }
  if (running?.kind === 'task') {
    const userIndex = messages.findIndex(entry => entry.id === running.runId)
    const assistantIndex = messages.findIndex(entry => entry.id === running.assistantMessageId)
    if (userIndex < 0 || messages[userIndex]?.message.role !== 'user' || messages.slice(userIndex + 1).some(entry => entry.message.role === 'user' && !steeringMessage(entry, running.runId))) return false
    if (assistantIndex < 0) {
      if (running.phase !== 'model' && running.phase !== 'compaction') return false
    } else if (assistantIndex <= userIndex || messages[assistantIndex]?.message.role !== 'assistant') return false
    if (running.retry) {
      const current = messages[assistantIndex]?.message
      if (current && (current.role !== 'assistant' || current.stopReason !== 'pending' || assistantIndex !== messages.length - 1)) return false
      if (running.retry.incomplete && (current?.role !== 'assistant' || !current.content.some(block => block.type === 'text' && block.text.trim()))) return false
    }
  }
  const active = new Set<string>()
  for (const location of running?.kind === 'task' ? running.activeTools : []) {
    const assistant = messages.find(item => item.id === location.assistantMessageId)?.message
    const key = `${location.assistantMessageId}:${location.contentIndex}`
    if ((running?.kind !== 'task' || location.assistantMessageId !== running.assistantMessageId) || assistant?.role !== 'assistant' || assistant.content[location.contentIndex]?.type !== 'toolCall' || results.has(key) || active.has(key)) return false
    active.add(key)
  }
  return true
}

function runRecord(value: unknown): value is RunRecord {
  return record(value) && ['id', 'sessionId', 'clientMessageId', 'modelId'].every(key => typeof value[key] === 'string' && value[key] !== '')
    && (value.kind === 'task' || value.kind === 'compaction')
    && ['running', 'completed', 'failed', 'aborted', 'interrupted'].includes(value.status as string)
    && finite(value.startedAt) && (value.finishedAt === undefined || finite(value.finishedAt))
    && (value.restored === undefined || value.restored === true)
    && (value.goalCheck === undefined || value.kind === 'task' && value.status === 'completed' && goalCheck(value.goalCheck))
}

function goalCheck(value: unknown) {
  return record(value) && ['continue', 'paused', 'done'].includes(value.outcome as string)
    && typeof value.reason === 'string' && !!value.reason.trim()
    && Array.isArray(value.evidence) && value.evidence.every(id => typeof id === 'string' && !!id.trim())
    && (value.pauseReason === undefined || value.outcome === 'paused' && typeof value.pauseReason === 'string' && !!value.pauseReason.trim())
}

function saveFailure(value: unknown): value is SaveFailure {
  return record(value) && typeof value.runId === 'string' && value.runId.length > 0
    && ['tool-call', 'tool-result', 'answer', 'compaction', 'finish'].includes(value.stage as string)
    && ['storage-full', 'write-failed', 'unconfirmed'].includes(value.reason as string)
    && (value.toolCall === undefined || value.stage === 'tool-result' && toolPosition(value.toolCall))
}

function subagents(value: unknown): value is NonNullable<ConversationSnapshot['subagents']> {
  return Array.isArray(value) && value.every(child => record(child)
    && typeof child.sessionId === 'string' && child.sessionId !== '' && typeof child.runId === 'string' && child.runId !== ''
    && typeof child.name === 'string' && child.name !== ''
    && ['running', 'completed', 'failed', 'aborted', 'interrupted'].includes(child.status as string))
    && new Set(value.map(child => child.sessionId)).size === value.length
}

function delegationOutputs(value: unknown): value is NonNullable<ConversationSnapshot['delegationOutputs']> {
  return Array.isArray(value) && value.every(output => record(output)
    && typeof output.assistantMessageId === 'string' && output.assistantMessageId !== ''
    && sequence(output.contentIndex) && typeof output.output === 'string')
}

function nestedToolCall(value: unknown, messages: readonly ConversationMessage[]): value is NestedToolCallRecord {
  if (!record(value) || typeof value.id !== 'string' || !value.id || typeof value.name !== 'string' || !value.name
    || typeof value.runId !== 'string' || !value.runId || !record(value.parent)
    || typeof value.parent.assistantMessageId !== 'string' || !sequence(value.parent.contentIndex)
    || !record(value.argumentsPreview)
    || !['running', 'succeeded', 'failed', 'not-executed', 'stopped', 'unknown'].includes(value.status as string)
    || value.resultPreview !== undefined && typeof value.resultPreview !== 'string') return false
  const owner = value.parent.assistantMessageId
  const message = messages.find(entry => entry.id === owner)?.message
  const parent = message?.role === 'assistant' && message.content[value.parent.contentIndex]
  return !!parent && parent.type === 'toolCall' && parent.name === 'codemode' && value.id.startsWith(parent.id + '/')
}

function validSnapshot(value: unknown): value is ConversationSnapshot {
  return record(value) && sequence(value.seq) && isPermissionMode(value.permissionMode) && Array.isArray(value.messages) && value.messages.every(conversationMessage)
    && (value.modelSelection === undefined || modelSelection(value.modelSelection))
    && (value.plan === undefined || planState(value.plan))
    && (value.goal === undefined || goalView(value.goal))
    && (value.interaction === undefined || interactionState(value.interaction))
    && (value.nestedToolCalls === undefined || Array.isArray(value.nestedToolCalls)
      && value.nestedToolCalls.every(item => nestedToolCall(item, value.messages as ConversationMessage[])))
    && (value.subagents === undefined || subagents(value.subagents))
    && (value.delegationOutputs === undefined || delegationOutputs(value.delegationOutputs))
    && (value.running === null || runningState(value.running)) && Array.isArray(value.activeContent)
    && value.activeContent.every(activeBlock)
    && Array.isArray(value.compactions) && value.compactions.every(compactionRecord)
    && new Set(value.compactions.map(item => item.id)).size === value.compactions.length
    && (value.runs === undefined || Array.isArray(value.runs) && value.runs.every(runRecord))
    && (value.saveFailures === undefined || Array.isArray(value.saveFailures) && value.saveFailures.every(saveFailure))
    && contextUsage(value.contextUsage)
    && (value.modelUsage === undefined || sessionModelUsage(value.modelUsage))
    && (value.running === null || !record(value.running) || value.running.kind !== 'compaction' || value.compactions.some(item => item.id === (value.running as Record<string, unknown>).runId))
    && validRelations(value.messages as ConversationMessage[], value.running as ConversationSnapshot['running'])
}

export function applyFrame(state: ChatState, frame: unknown, subscriptionId: string): { state: ChatState; resubscribe: boolean; notice?: ExtensionNotice } {
  const unchanged = { state, resubscribe: false }
  if (!state.sessionId || !record(frame) || frame.sessionId !== state.sessionId || frame.subscriptionId !== subscriptionId) return unchanged
  if (frame.type === 'subscription_restoring') {
    return { state: { ...state, connection: 'awaitingSnapshot', slow: false, error: null, connectionNotice: 'chat.restoring' }, resubscribe: false }
  }
  if (frame.type === 'subscription_error' && typeof frame.error === 'string') {
    return { state: { ...state, connection: 'ready', snapshot: null, slow: false, error: frame.error, connectionNotice: undefined }, resubscribe: false }
  }
  if (frame.type === 'snapshot') {
    const received = frame.snapshot
    const snapshot = record(received) && Array.isArray(received.messages) ? {
      ...received, messages: received.messages.filter(entry => !(record(entry) && record(entry.message) && entry.message.role === 'system')),
    } : received
    if (!validSnapshot(snapshot) || snapshot.runs?.some(run => run.sessionId !== state.sessionId)) return unchanged
    if (state.connection === 'ready' && state.snapshot && snapshot.seq <= state.snapshot.seq) return unchanged
    return { state: { ...state, connection: 'ready', snapshot: { ...snapshot, messages: snapshot.messages.map(cleanFileDetails) }, slow: false, error: null, connectionNotice: undefined }, resubscribe: false }
  }
  if (frame.type !== 'update' || state.connection !== 'ready' || !state.snapshot || !record(frame.update) || !sequence(frame.update.seq)) return unchanged
  if (frame.update.seq <= state.snapshot.seq) return unchanged
  if (frame.update.seq !== state.snapshot.seq + 1) return { state, resubscribe: true }
  if (frame.update.contextUsage !== undefined && !contextUsage(frame.update.contextUsage)) return { state, resubscribe: true }
  const modelUsage = frame.update.modelUsage
  if (modelUsage !== undefined && !sessionModelUsage(modelUsage)) return { state, resubscribe: true }
  const baseline = modelUsage === undefined ? state.snapshot : { ...state.snapshot, modelUsage }
  const { run, saveFailure: failure, modelSelection: selection } = frame.update
  if (selection !== undefined && !modelSelection(selection)) return { state, resubscribe: true }
  if (run !== undefined && (!runRecord(run) || run.sessionId !== state.sessionId)
    || failure !== undefined && (!saveFailure(failure) || failure.runId !== state.snapshot.running?.runId)) return { state, resubscribe: true }
  const metadata = {
    ...(selection && { modelSelection: selection }),
    ...(run && { runs: [...(state.snapshot.runs ?? []).filter(item => item.id !== run.id), run] }),
    ...(failure && { saveFailures: [...state.snapshot.saveFailures ?? [], failure] }),
  }
  const capacity = frame.update.contextUsage === undefined ? state.snapshot.contextUsage : frame.update.contextUsage as ConversationSnapshot['contextUsage']
  const change = frame.update.change
  if (!record(change)) return { state, resubscribe: true }
  if (change.type === 'nested-tool') {
    const item = change.record
    if (!nestedToolCall(item, state.snapshot.messages) || item.runId !== state.snapshot.running?.runId) return { state, resubscribe: true }
    const records = [...state.snapshot.nestedToolCalls ?? []]
    const index = records.findIndex(current => current.id === item.id
      && current.parent.assistantMessageId === item.parent.assistantMessageId && current.parent.contentIndex === item.parent.contentIndex)
    if (index < 0) records.push(item)
    else records[index] = item
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, seq: frame.update.seq, contextUsage: capacity, nestedToolCalls: records,
    } }, resubscribe: false }
  }
  if (change.type === 'notice') {
    if (!extensionNotice(change.notice)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: { ...baseline, seq: frame.update.seq } }, resubscribe: false, notice: change.notice }
  }
  if (change.type === 'permission') {
    if (!isPermissionMode(change.permissionMode)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, seq: frame.update.seq, permissionMode: change.permissionMode, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (change.type === 'selection') {
    if (!modelSelection(change.selection)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, seq: frame.update.seq, modelSelection: change.selection, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (change.type === 'plan') {
    if (!planState(change.plan)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, seq: frame.update.seq, plan: change.plan, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (change.type === 'goal') {
    const { goal, conclusion, conclusionBeforeId } = change
    if (!goalView(goal) || conclusion !== undefined && (!conversationMessage(conclusion) || conclusion.message.role !== 'assistant')) {
      return { state, resubscribe: true }
    }
    const existing = state.snapshot.messages
    const index = conclusionBeforeId === undefined ? existing.length : existing.findIndex(message => message.id === conclusionBeforeId)
    if (index < 0 || conclusionBeforeId !== undefined && !conclusion) return { state, resubscribe: true }
    const messages = conclusion && !existing.some(message => message.id === conclusion.id)
      ? [...existing.slice(0, index), cleanFileDetails(conclusion), ...existing.slice(index)] : existing
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, seq: frame.update.seq, goal, messages, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (change.type === 'interaction') {
    if (!interactionState(change.interaction)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, seq: frame.update.seq, interaction: change.interaction, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (change.type === 'subagents') {
    if (!subagents(change.subagents) || !delegationOutputs(change.delegationOutputs)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, seq: frame.update.seq, contextUsage: capacity,
      subagents: change.subagents, delegationOutputs: change.delegationOutputs,
    } }, resubscribe: false }
  }
  if (change.type === 'model') {
    const snapshot = applyModel(baseline, change.messageId, change.event)
    return snapshot ? { state: { ...state, snapshot: { ...snapshot, ...metadata, seq: frame.update.seq, contextUsage: capacity } }, resubscribe: false } : { state, resubscribe: true }
  }
  const valid = frame as Extract<ServerFrame, { type: 'update' }>
  const update = valid.update.change
  if (update.type === 'accepted') {
    if (!conversationMessage(change.user) || change.user.message.role !== 'user' || !runningState(change.running) || !record(change.running) || change.running.kind !== 'task') return { state, resubscribe: true }
    const steering = change.steering
    if (steering !== undefined && (!Array.isArray(steering) || !steering.every(entry => steeringMessage(entry, update.running.runId)))) return { state, resubscribe: true }
    const messages = [...state.snapshot.messages, ...(steering ?? []).map(cleanFileDetails), cleanFileDetails(update.user)]
    if (!validRelations(messages, update.running)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, ...removeDelivered(state.snapshot.interaction, ...(steering ?? []), update.user),
      seq: valid.update.seq, messages, running: update.running, contextUsage: capacity,
    } }, resubscribe: false }
  }
  if (update.type === 'compaction') {
    if (!compactionRecord(change.record) || !(change.running === null || runningState(change.running))) return { state, resubscribe: true }
    const compactions = state.snapshot.compactions.some(item => item.id === update.record.id)
      ? state.snapshot.compactions.map(item => item.id === update.record.id ? update.record : item)
      : [...state.snapshot.compactions, update.record]
    const snapshot = { ...baseline, ...metadata, seq: valid.update.seq, compactions, running: update.running, contextUsage: capacity }
    if (!validSnapshot(snapshot)) return { state, resubscribe: true }
    return { state: { ...state, snapshot }, resubscribe: false }
  }
  if (update.type === 'task') {
    if (!(change.running === null || runningState(change.running))) return { state, resubscribe: true }
    const messages = [...state.snapshot.messages]
    if (change.message !== undefined || change.messageIndex !== undefined) {
      if (!conversationMessage(change.message) || change.message.message.role !== 'toolResult'
        && !(update.running?.kind === 'task' && steeringMessage(change.message, update.running.runId))
        || !sequence(change.messageIndex) || change.messageIndex > messages.length) return { state, resubscribe: true }
      messages.splice(change.messageIndex, 0, cleanFileDetails(change.message))
    }
    if (update.running?.kind === 'task' && update.running.retry) {
      const previous = state.snapshot.running
      if (previous?.kind !== 'task' || previous.phase !== 'model' || previous.runId !== update.running.runId
        || previous.assistantMessageId !== update.running.assistantMessageId || change.message !== undefined) return { state, resubscribe: true }
    }
    if (!validRelations(messages, update.running)) return { state, resubscribe: true }
    return { state: { ...state, snapshot: {
      ...baseline, ...metadata, ...(update.message?.steering && removeDelivered(state.snapshot.interaction, update.message)),
      seq: valid.update.seq, running: update.running, messages, contextUsage: capacity,
    } }, resubscribe: false }
  }
  return unchanged
}

function applyModel(snapshot: ConversationSnapshot, messageId: unknown, event: unknown): ConversationSnapshot | null {
  if (typeof messageId !== 'string' || !record(event)) return null
  const existing = snapshot.messages.find(item => item.id === messageId)
  let message: AssistantMessage
  let activeContent = snapshot.activeContent
  if (event.type === 'replace') {
    const running = snapshot.running
    const message = event.message
    const active = event.activeContent
    if (running?.kind !== 'task' || !running.retry || running.phase !== 'model'
      || running.runId !== event.runId || running.assistantMessageId !== messageId
      || !modelMessage(message) || message.role !== 'assistant'
      || message.stopReason === 'pending' && running.retry.phase !== 'retrying'
      || (existing && (existing.message.role !== 'assistant' || existing.message.stopReason !== 'pending' || existing !== snapshot.messages.at(-1)))
      || !Array.isArray(active) || !active.every(activeBlock)
      || new Set(active.map(block => block.contentIndex)).size !== active.length
      || active.length > 0 && message.stopReason !== 'pending'
      || active.some(block => block.messageId !== messageId || message.content[block.contentIndex]?.type !== block.type)) return null
    const entry = { id: messageId, message }
    return { ...snapshot, running: { ...running, retry: undefined }, activeContent: active,
      messages: existing ? [...snapshot.messages.slice(0, -1), entry] : [...snapshot.messages, entry] }
  }
  if (event.type === 'done' || event.type === 'error') {
    const final = event.type === 'done' ? event.message : event.error
    const reasons = event.type === 'done' ? ['stop', 'length', 'toolUse'] : ['error', 'aborted']
    if (!modelMessage(final) || final.role !== 'assistant' || !reasons.includes(event.reason as string) || final.stopReason !== event.reason) return null
    message = final
    activeContent = activeContent.filter(item => item.messageId !== messageId)
  } else if (event.type === 'start') {
    const initial = event.initial
    if (existing || !record(initial) || initial.role !== 'assistant' || !['api', 'provider', 'model'].every(key => typeof initial[key] === 'string') || !finite(initial.timestamp)) return null
    message = { ...(initial as AssistantMessage), content: [], stopReason: 'pending' }
  } else {
    if (!existing || existing.message.role !== 'assistant' || existing.message.stopReason !== 'pending' || !sequence(event.contentIndex)) return null
    const index = event.contentIndex
    message = { ...existing.message, content: [...existing.message.content] }
    const active = activeContent.find(item => item.messageId === messageId && item.contentIndex === index)
    if (['text_start', 'thinking_start', 'toolcall_start'].includes(event.type as string)) {
      if (index !== message.content.length || active) return null
      const type = event.type === 'text_start' ? 'text' : event.type === 'thinking_start' ? 'thinking' : 'toolCall'
      message.content.push(type === 'text' ? { type, text: '' } : type === 'thinking' ? { type, thinking: '' } : { type, id: '', name: '', arguments: {} })
      activeContent = [...activeContent, type === 'toolCall' ? { messageId, contentIndex: index, type, argumentsText: '' } : { messageId, contentIndex: index, type }]
    } else {
      const block = message.content[index]
      if (!block || !active) return null
      if (event.type === 'text_delta' && block.type === 'text' && typeof event.delta === 'string') message.content[index] = { ...block, text: block.text + event.delta }
      else if (event.type === 'thinking_delta' && block.type === 'thinking' && typeof event.delta === 'string') message.content[index] = { ...block, thinking: block.thinking + event.delta }
      else if (event.type === 'toolcall_delta' && active.type === 'toolCall' && typeof event.delta === 'string') activeContent = activeContent.map(item => item === active ? { ...active, argumentsText: active.argumentsText + event.delta } : item)
      else if (event.type === 'text_end' && block.type === 'text' && typeof event.content === 'string') message.content[index] = { ...block, text: event.content }
      else if (event.type === 'thinking_end' && block.type === 'thinking' && typeof event.content === 'string') message.content[index] = { ...block, thinking: event.content }
      else if (event.type === 'toolcall_end' && block.type === 'toolCall' && record(event.toolCall) && event.toolCall.type === 'toolCall' && typeof event.toolCall.id === 'string' && typeof event.toolCall.name === 'string' && record(event.toolCall.arguments) && (event.toolCall.argumentsError === undefined || typeof event.toolCall.argumentsError === 'string')) message.content[index] = event.toolCall as AssistantMessage['content'][number]
      else return null
      if (['text_end', 'thinking_end', 'toolcall_end'].includes(event.type as string)) activeContent = activeContent.filter(item => item !== active)
    }
  }
  const entry: ConversationMessage = { id: messageId, message }
  return { ...snapshot, messages: existing ? snapshot.messages.map(item => item.id === messageId ? entry : item) : [...snapshot.messages, entry], activeContent }
}

export function mergeSubmissions(messages: readonly ConversationMessage[], submissions: readonly LocalSubmission[], compactions: readonly CompactionRecord[] = [], interaction?: InteractionState, seq = -1): (ConversationMessage | LocalSubmission)[] {
  const pendingIds = new Set([...interaction?.queue.items ?? [], ...interaction?.steering ?? []].map(item => item.clientMessageId))
  const unresolved = submissions.filter(local => {
    if (pendingIds.has(local.clientMessageId)) return false
    if ((local.accepted?.kind === 'queued' || local.accepted?.kind === 'steering') && local.accepted.acceptedSeq <= seq) return false
    return local.kind === 'compaction'
      ? !compactions.some(item => item.clientMessageId === local.clientMessageId || local.accepted?.kind === 'compaction' && item.id === local.accepted.compactionId)
      : !messages.some(item => item.message.role === 'user' && (item.clientMessageId === local.clientMessageId || local.accepted?.kind === 'message' && item.id === local.accepted.userMessageId))
  })
  const formalIds = new Set(messages.map(item => item.id))
  const anchored = new Map<string | undefined, LocalSubmission[]>()
  for (const local of unresolved) {
    const anchor = local.afterMessageId && formalIds.has(local.afterMessageId) ? local.afterMessageId : undefined
    const group = anchored.get(anchor) ?? []
    group.push(local)
    anchored.set(anchor, group)
  }
  return [...(anchored.get(undefined) ?? []), ...messages.flatMap(item => [item, ...(anchored.get(item.id) ?? [])])]

}

export function settleSubmission(submissions: readonly LocalSubmission[], clientMessageId: string, patch: Partial<LocalSubmission>): LocalSubmission[] {
  return submissions.map(item => item.clientMessageId !== clientMessageId || (item.accepted && !patch.accepted) ? item : { ...item, ...patch })
}
