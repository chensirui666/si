import { isFileChangeResult, type FileChange } from './file-change.js'
import { isPresentedFilesResult, PRESENT_TOOL, type PresentedFile } from './presented-files.js'
import type { ModelInteractionErrorCode } from '@agent-learning/model/selection'
import { applyGoalVerdict, goalArgument, goalCheck, goalConclusionText, goalView, judgeGoal, type GoalControlInput, type GoalRecord, type GoalRun, type GoalWork } from './goals.js'
import { Check } from 'typebox/value'
import { CODEMODE_TOOL, createCodeModeTool } from './codemode.js'
import { summarizeNestedTool } from './nested-tool-record.js'
import { createHash, randomUUID } from 'node:crypto'
import { resolve } from 'node:path'
import { Agent } from '@agent-learning/agent'
import type { AgentEvent, AgentRunInput } from '@agent-learning/agent'
import { IMAGE_BUDGET_BYTES, cleanupSessionResources, createModelStream, defaultSelection, discoverModels, estimateContextTokens as estimateModelContextTokens, findModel, isAvailableModelSelection, isLegacyModelSelection, omittedToolImageIndexes, sameSelection, stream, type ModelRegistry } from '@agent-learning/model'
import type { AssistantMessage, ContextEstimate, JsonObject, ModelContext, ModelDiscovery, ModelEvent, ModelInfo, ModelSelection, ModelStreamOptions, ReasoningEffort, ToolResultMessage } from '@agent-learning/model'
import { ToolResultRetention } from './tool-result-retention.js'
import { getBashCapture } from './tool-runtime.js'
import { getFetchPresentation } from './web-tools.js'
import { buildModelHistory, createSummaryContext, omitMemory, prepareCompaction, replayableCompaction } from './compaction.js'
import { loadProjectContextFiles, ProjectContextOverflow, type ProjectContextFile } from './project-context.js'
import { SessionWriteError, runSelection, submissionReceipt, type ContextMeterState, type SessionPersistence, type StoredRun } from './session-store.js'
import type { SessionSummary } from './sessions.js'
import { discoverSkills, loadSkill, skillCommand, type SkillSummary } from './skills.js'
import type { PluginManager } from './plugins/manager.js'
import { withModelRetry } from './model-retry.js'
import { approvedPlanInstruction, extractPlan, planCommandArgument, planExecutionEnded, planGitArgs, planInstruction, planReadTools } from './plan-mode.js'
import { buildSystemSections, escapePromptAttribute } from './system-prompt.js'
import { foldSystemHistory, normalPermissionInstruction, projectSystemHistory, readOnlyInstruction, systemChange } from './system-history.js'
import { defaultTools, protectMemoryRead, type CodingTool } from './tools.js'
import type { FileVersions } from './local-tools.js'
import { createMemoryTool, MEMORY_TOOL_NAME } from './memory-tool.js'
import { createMemorySourceTool, MEMORY_SOURCE_TOOL_NAME } from './memory-source-tool.js'
import { formatMemoryInstructions, formatProjectMemory, formatUserMemory, formatUserMemoryTargets } from './memory-prompt.js'
import { projectMemoryLines, type MemoryProject, type MemoryStore, type ProjectMemory, type UserMemory } from './memory-store.js'
import { beforeStart, requestMessages, toolHooks } from './extensions/dispatch.js'
import { ExtensionRuntime, extensionMessage, object, type ExtensionContext, type ExtensionEntry, type ExtensionEvents, type ExtensionMessage } from './extensions/runtime.js'
import { isPermissionMode, type PermissionMode } from './permissions.js'
import { access, rm } from 'node:fs/promises'
import { ATTACHMENT_TTL_MS, type AttachmentScope, type SessionAttachments } from './session-attachments.js'
import { ReferenceInputError, prepareSessionReferences, removeReferenceSnapshots } from './session-references.js'
import { generateSessionTitle, temporarySessionTitle } from './session-title.js'
import type { ModelRequestPurpose } from './model-usage.js'
import type { McpToolIdentity } from './mcp/manager.js'
import { createMcpToolSearch, discoverMcpCandidates, isMcpToolSearchDetails, MCP_TOOL_SEARCH_NAME } from './mcp/tool-search.js'
import { createMcpTools, mcpToolIdentity, mcpToolKey, type McpToolSource } from './mcp/tools.js'
import { createCronjobTool, CRONJOB_TOOL_NAME, type ManageSchedule } from './cronjob-tool.js'
import type { AgentInputSource, InteractionState, PendingSubmission, QuestionAnswer, QuestionReply, QuestionWaitSettings, QueueAction, QueueResult, SubmissionPending, UserQuestion, UserQuestionBatch } from './collaboration.js'
import { ASK_USER_QUESTION_TOOL_NAME, createUserQuestionTool, validateQuestionAnswers } from './user-question-tool.js'
import { createTodoWriteTool, todoCheckPrompt, todoDetails, TODO_WRITE_TOOL_NAME } from './todo-write.js'
import { sameSubmissionSources, type SubmissionInput } from './types.js'
import type { CompactionRecord, ExtensionNotice, SubmissionAccepted, SubmissionHandled, SessionSubscriptionEvent, ConversationMessage, ConversationSnapshot, ConversationUpdate, ModelFrame, PlanState, RunRecord, RunningState, SaveFailure } from './types.js'

import type { Subagents } from './subagents.js'
import type { DelegatedItemWrite, DelegationItem } from './subagent-types.js'
import type { SubagentRoleSummary } from './subagent-roles.js'
import { createSubagentTool, getDelegationDisplay, SUBAGENT_TOOL, TEAM_TOOL } from './subagent-tools.js'
import { subagentFailureText } from './subagent-errors.js'
import type { NestedToolCallRecord, SubagentView } from './types.js'

type DelegatedInput = Pick<DelegatedItemWrite, 'id' | 'index'> & {
  source: AgentInputSource
  planning?: boolean
  readOnly?: boolean
}

function assistantOutcome(entry: ConversationMessage | undefined) {
  const message = entry?.message
  if (message?.role !== 'assistant') return {}
  const output = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
  return { ...(output && { output }), ...(message.errorMessage && { error: message.errorMessage }) }
}

function delegatedOutcome(entry: ConversationMessage | undefined) {
  const outcome = assistantOutcome(entry)
  const message = entry?.message
  return message?.role === 'assistant' && outcome.error
    ? { ...outcome, modelError: subagentFailureText(message) } : outcome
}

type SubmissionResult = SubmissionAccepted | SubmissionHandled
type AvailableTools = { local: CodingTool[]; remote?: CodingTool[]; servers?: ReturnType<McpToolSource['listDiscoveryServers']> }
type MemorySettings = { enabled: boolean; generation: number }
type UsageAnchor = NonNullable<ContextMeterState['anchor']>
type UsageSample = UsageAnchor & { key: string; estimated?: true }

function estimateTotal({ systemTokens, toolsTokens, messageTokens }: ContextEstimate) {
  return systemTokens + toolsTokens + messageTokens
}

function visibleConversationMessage(entry: ConversationMessage) {
  return !entry.extension && entry.message.role !== 'system'
}

function estimateContextTokens(context: ModelContext, model?: ModelInfo) {
  return estimateModelContextTokens(context, model)
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

type QuestionWaiter = {
  batch: UserQuestionBatch
  outcome?: UserQuestionBatch
  settle(status: 'answered' | 'timed-out' | 'aborted', answers?: QuestionAnswer[], replyId?: string): void
  persisted: Promise<boolean>
  confirm(saved: boolean): void
}

const readOnlyTools = new Set(['read', 'grep', 'find', 'ls', PRESENT_TOOL])

const capacityError = '当前模型容量不足，无法继续这轮，请切换模型重新压缩。'
const staleSelection = '模型设置已更新，请确认后再发送。'

export class SessionSubmitError extends Error {
  constructor(readonly code: 'invalid' | 'busy' | 'closed' | 'model_selection_changed', message: string, readonly errorCode?: ModelInteractionErrorCode) { super(message) }
}

function isFileOperation(detail: unknown): detail is NonNullable<ConversationMessage['fileOperation']> {
  return detail !== null && typeof detail === 'object' && 'kind' in detail && 'path' in detail
    && (detail.kind === 'read' || detail.kind === 'modified') && typeof detail.path === 'string'
}

export class AgentSession {
  private submitting?: { input: SubmissionInput; scheduled: boolean; settled: Promise<SubmissionResult> }
  private preparing?: AbortController
  private readonly pending = new Map<string, PendingSubmission>()
  private readonly questions = new Map<string, UserQuestionBatch>()
  private readonly questionWaiters = new Map<string, QuestionWaiter>()
  private goal?: GoalRecord
  private goalWork?: GoalWork
  private goalJudging?: { controller: AbortController; task: Promise<void> }
  private goalJudgeSaveFailure?: { workId: string; reason: SaveFailure['reason'] }
  private queueFrozen = false
  private groupStopping = false
  private roleCatalog: readonly SubagentRoleSummary[] = []
  private queuePaused: string | null = null
  private startingPendingId?: string
  private resumeAfterAbort = false
  private steeringBoundaryClosed = false
  private initialization?: Promise<void>
  private initializing?: AbortController
  private closing?: Promise<void>
  private readonly runtime?: ExtensionRuntime
  private readonly sessionId: string
  private readonly toolResultRetention: ToolResultRetention
  private readonly fileVersions: FileVersions = new Map()
  private cwd?: string
  private readonly handled = new Map<string, { input: SubmissionInput; result: SubmissionHandled }>()
  private readonly approvedPlans = new Map<string, SubmissionAccepted>()
  private readonly selectionNotifications = new Set<Promise<void>>()
  private readonly modelStream: typeof stream
  private titleRequest?: { controller: AbortController; pending: Promise<void> }
  private readonly omittedToolImageResults = new Set<string>()
  private readonly state: ConversationSnapshot = { seq: 0, permissionMode: 'normal', messages: [], running: null, activeContent: [], compactions: [], contextUsage: null }
  private lastPublishedActivity?: SessionSummary['activity']
  private readonly listeners = new Set<(update: ConversationUpdate) => void>()
  private readonly subscriptions = new AbortController()
  private controller?: AbortController
  private task?: Promise<void>
  private settling = false
  private closed = false
  private model?: ModelInfo
  private configuration: Omit<ModelContext, 'messages'> = {}
  private configurationKeyBeforeMemory?: string
  private projectContext?: { cwd: string; files: ProjectContextFile[] }
  private memoryEnabled = false
  private modelUsageChanged = false
  private planningStep = false
  private delegatedReadOnly = false
  private sample?: UsageSample
  private gateSample?: UsageSample
  private meterHeader?: Pick<ContextEstimate, 'systemTokens' | 'toolsTokens'> & { key: string }
  private readonly storedRuns = new Map<string, StoredRun>()
  private readonly savedMessages = new Set<string>()
  private readonly loadedMcpTools = new Map<string, McpToolIdentity>()
  private readonly unsubscribeMcpCatalog?: () => void
  private failure?: SaveFailure
  private permissionUnconfirmed = false

  constructor(private readonly options: {
    persistence?: SessionPersistence
    subagents?: () => Subagents | undefined
    sessionId?: string
    extensions?: readonly ExtensionEntry[]
    reportExtensionError?: (message: string, error: unknown) => void
    permissionMode?: PermissionMode
    modelRegistry?: ModelRegistry
    stream?: typeof stream
    titleStream?: typeof stream
    onTitleChanged?: () => void
    onScheduledRunFinished?: (id: string) => void
    onActivityChanged?: () => void
    onSessionActivityChanged?: () => void
    manageSchedule?: ManageSchedule
    questionWait?: () => Promise<QuestionWaitSettings>
    attachments?: SessionAttachments
    referenceDirectory?: string
    toolResultsRoot?: string
    isWorkspaceRegistered?: (id: string) => Promise<boolean>
    resolveWorkspaceDirectory?: (id: string) => Promise<string>
    tools?: (cwd: string, fileVersions: FileVersions) => CodingTool[]
    mcp?: McpToolSource
    documentationRoot?: string
    skillHome?: string
    pluginSkills?(): ReturnType<PluginManager['skillSnapshot']> | undefined
    globalContextDirectory?: string
    resolveDirectory: () => Promise<string>
    discoverModels?: () => Promise<ModelDiscovery>
    compaction?: { triggerTokens: number; keepRecentTokens: number }
    memory?: { store: MemoryStore; settings: () => Promise<MemorySettings> }
  }) {
    this.modelStream = options.stream ?? (options.modelRegistry ? createModelStream(options.modelRegistry) : stream)
    this.sessionId = options.persistence?.summary.id ?? options.sessionId ?? randomUUID()
    this.toolResultRetention = new ToolResultRetention(options.toolResultsRoot)
    if (options.extensions?.length) this.runtime = new ExtensionRuntime(options.extensions, options.reportExtensionError)
    const history = options.persistence?.history
    this.refreshModelUsage()
    this.state.permissionMode = history?.permissionMode ?? options.permissionMode ?? 'normal'
    if (history) {
      this.goal = history.goal
      this.goalWork = history.goalWork
      if (this.goal) this.state.goal = goalView(this.goal, this.goalWork?.kind === 'running' ? undefined : this.goalWork)
      const last = history.runs.at(-1)
      if (history.plan) this.state.plan = history.plan
      this.state.modelSelection = history.modelSelection ?? (last && runSelection(last))
      this.state.messages = history.messages
      if (history.nestedToolCalls?.length) this.state.nestedToolCalls = history.nestedToolCalls
      this.state.compactions = history.compactions.map(record => record.status === 'running'
        ? { ...record, status: 'interrupted', finishedAt: Date.now(), reason: '服务中断，压缩未完成。' } : record)
      for (const entry of history.messages) this.savedMessages.add(entry.id)
      this.restoreContextUsage(history.contextMeterState)
      for (const input of history.planCommands ?? []) {
        this.handled.set(input.clientMessageId, { input, result: { kind: 'handled', clientMessageId: input.clientMessageId, notices: [] } })
      }
      for (const run of history.runs) {
        this.storedRuns.set(run.clientMessageId, run)
        if (run.approvedPlanId) this.approvedPlans.set(run.approvedPlanId, submissionReceipt(run))
      }
      this.state.seq = history.runs.at(-1)?.acceptedSeq ?? 0
      for (const item of history.pending ?? []) {
        const restored = item.status !== 'steering' ? item
          : item.agentSource?.kind === 'steer' ? { ...item, status: 'undelivered' as const }
            : item.agentSource?.kind === 'report' ? { ...item, waitForUser: true as const } : item
        this.pending.set(item.input.clientMessageId, restored)
        this.state.seq = Math.max(this.state.seq, item.acceptedSeq, item.steeringSeq ?? 0, item.receipt && 'acceptedSeq' in item.receipt ? item.receipt.acceptedSeq : 0)
      }
      for (const batch of history.questions ?? []) this.questions.set(batch.id, batch.status === 'waiting' ? { ...batch, status: 'aborted' } : batch)
      if (this.queued().length || this.pendingSteering().length) this.queuePaused = '服务已恢复。发送新消息后继续待发消息。'
      if (this.pending.size || this.questions.size) this.state.interaction = this.interactionView()
      if (history.runs.length) this.state.runs = history.runs.map(run => ({
        ...this.publicRun(run), restored: true, status: run.status === 'running' ? 'interrupted' : run.status,
      }))
    }
    const budget = options.compaction
    if (budget && (!Number.isSafeInteger(budget.triggerTokens) || !Number.isSafeInteger(budget.keepRecentTokens)
      || budget.keepRecentTokens <= 0 || budget.triggerTokens <= budget.keepRecentTokens)) {
      throw new Error('压缩预算必须为正整数，近期预算必须小于触发预算')
    }
    if (!options.persistence) this.unsubscribeMcpCatalog = options.mcp?.subscribeToolCatalog(({ serverId, credentialRef, remoteToolNames }) => {
      const available = new Set(remoteToolNames)
      for (const [key, tool] of this.loadedMcpTools) {
        if (tool.serverId === serverId && (tool.credentialRef !== credentialRef || !available.has(tool.remoteToolName))) {
          this.loadedMcpTools.delete(key)
        }
      }
    })
  }

  private extensionContext(cwd: string, model?: ModelInfo, signal?: AbortSignal, notices?: ExtensionNotice[]): ExtensionContext {
    return {
      cwd, model, sessionId: this.sessionId, signal, thinkingLevel: model?.defaultReasoningEffort,
      hasUI: notices !== undefined || this.listeners.size > 0,
      ui: { notify: (message, level = 'info') => {
        if (typeof message !== 'string' || !['info', 'warning', 'error'].includes(level)) throw new Error('无效的扩展提示')
        const notice = { message, level }
        if (notices) notices.push(notice)
        else this.publishNotice(notice)
      } },
    }
  }

  private publishNotice(notice: ExtensionNotice) {
    if (this.listeners.size) this.publish({ type: 'notice', notice })
  }

  initialize(cwd?: string, model?: ModelInfo): Promise<void> | undefined {
    if (!this.runtime || this.closed) return this.initialization
    return this.initialization ??= Promise.resolve().then(async () => {
      const signal = (this.initializing = new AbortController()).signal
      if (this.closed) this.initializing.abort()
      const path = cwd ?? await this.options.resolveDirectory()
      this.cwd = path
      const selection = this.state.modelSelection
      const selected = model ?? (selection && this.findSelection(selection))
      if (selected && selection && !model) selected.defaultReasoningEffort = selection.reasoningEffort
      const ctx = this.extensionContext(path, selected, signal)
      const reserved = [...defaultTools, ...this.options.tools?.(path, this.fileVersions) ?? []].map(tool => tool.name)
      reserved.push(CODEMODE_TOOL, TODO_WRITE_TOOL_NAME)
      if (this.options.subagents) reserved.push(SUBAGENT_TOOL, TEAM_TOOL)
      if (this.options.mcp) reserved.push(MCP_TOOL_SEARCH_NAME)
      if (this.options.manageSchedule) reserved.push(CRONJOB_TOOL_NAME)
      if (this.options.memory) reserved.push(MEMORY_TOOL_NAME, MEMORY_SOURCE_TOOL_NAME)
      await this.runtime!.initialize(ctx, reserved)
      await this.runtime!.emit('session_start', { reason: this.options.persistence?.history ? 'resume' : 'new' }, ctx)
    }).catch(error => {
      this.initialization = undefined
      throw error
    }).finally(() => { this.initializing = undefined; this.options.onActivityChanged?.() })
  }

  selectModel(selection: ModelSelection): void | Promise<void> {
    if (!this.options.modelRegistry) return this.saveSelection(selection)
    const selected = { ...selection, directoryVersion: 1 as const }
    return this.modelDirectory()!.then(directory => {
      if (!isAvailableModelSelection(selected, directory.models)) {
        throw new SessionSubmitError('invalid', '当前模型或推理强度不可用，请重新选择', 'model_reselection_required')
      }
      return this.saveSelection(selected)
    })
  }

  private saveSelection(selection: ModelSelection) {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    const previous = this.state.modelSelection
    const storage = this.options.persistence
    storage?.store.saveModelSelection(selection, storage.summary.id)
    this.state.modelSelection = selection
    if (!this.model) this.restoreContextUsage(storage?.history?.contextMeterState)
    this.publish({ type: 'selection', selection })
    const initializing = this.initialize()
    if (initializing && !sameSelection(previous, selection)) {
      const model = this.findSelection(selection)
      if (!model) return
      model.defaultReasoningEffort = selection.reasoningEffort
      const previousNotifications = [...this.selectionNotifications]
      const notification = initializing.then(async () => {
        await Promise.allSettled(previousNotifications)
        if (!this.cwd || this.closed) return
        const ctx = this.extensionContext(this.cwd, model)
        if (previous?.modelId !== selection.modelId || previous?.provider !== selection.provider) {
          const previousModel = previous && this.findSelection(previous)
          if (previousModel) previousModel.defaultReasoningEffort = previous?.reasoningEffort
          await this.runtime!.emit('model_select', { model, previousModel, source: 'set' }, ctx)
        }
        if (previous?.reasoningEffort !== selection.reasoningEffort) {
          await this.runtime!.emit('thinking_level_select', { level: selection.reasoningEffort, previousLevel: previous?.reasoningEffort }, ctx)
        }
      })
      this.selectionNotifications.add(notification)
      return notification.finally(() => this.selectionNotifications.delete(notification))
    }
  }

  selectPermissionMode(permissionMode: PermissionMode) {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    if (!isPermissionMode(permissionMode)) throw new SessionSubmitError('invalid', '权限模式无效')
    try {
      if (this.permissionUnconfirmed) throw new SessionWriteError('unconfirmed')
      this.save({ permissionMode })
    } catch (error) {
      if (error instanceof SessionWriteError && error.reason === 'unconfirmed') this.permissionUnconfirmed = true
      throw error
    }
    this.state.permissionMode = permissionMode
    this.publish({ type: 'permission', permissionMode })
  }

  get toolPolicy() {
    return { permission: this.delegatedReadOnly ? 'read-only' as const : this.state.permissionMode,
      planning: this.planningStep || Boolean(this.state.plan), unconfirmed: this.permissionUnconfirmed }
  }

  private effectiveToolPolicy(planning: boolean) {
    const { permission, unconfirmed } = this.toolPolicy
    const parentId = this.options.persistence?.summary.subagent?.parentSessionId
    const parent = parentId && this.options.subagents?.()?.toolPolicy(parentId)
    return {
      readOnly: permission === 'read-only' || Boolean(parentId && (!parent || parent.permission === 'read-only')),
      planning: planning || Boolean(parent && parent.planning),
      unconfirmed: unconfirmed || Boolean(parent && parent.unconfirmed),
    }
  }

  private availableTools(tools: CodingTool[], planning: boolean, scheduled: boolean): AvailableTools {
    const effective = this.effectiveToolPolicy(planning)
    const child = this.options.persistence?.summary.subagent
    const collaboration = (name: string) => name === SUBAGENT_TOOL || name === TEAM_TOOL
    const local = [...tools, ...(this.runtime?.tools() ?? []).filter(tool => tool.name !== ASK_USER_QUESTION_TOOL_NAME)].filter(tool =>
      (!scheduled || tool.name !== CRONJOB_TOOL_NAME) && (!effective.planning || tool.name !== TODO_WRITE_TOOL_NAME)
      && (!child || tool.name === TEAM_TOOL || tool.name !== PRESENT_TOOL && child.allowedTools.includes(tool.name)))
    if (effective.readOnly) return { local: local.filter(tool => tool.name === CODEMODE_TOOL || collaboration(tool.name) || readOnlyTools.has(tool.name) || tool.name === ASK_USER_QUESTION_TOOL_NAME || this.isMemorySourceTool(tool.name)) }
    const mcp = this.options.mcp
    if (child) {
      const allowed = new Set(child.mcpToolKeys)
      const bindings = mcp?.listToolsForAgent(this).filter(binding => binding.name !== PRESENT_TOOL && child.allowedTools.includes(binding.name)
        && allowed.has(mcpToolKey(mcpToolIdentity(binding))))
      const remote = mcp && bindings?.length ? createMcpTools(local, bindings, mcp, (name, args) => {
        const denial = this.toolDenial(name, args, Boolean(this.state.plan), false)
        if (denial) throw Object.assign(new Error(denial.message), { code: denial.code })
      }) : undefined
      return { local, remote }
    }
    const servers = mcp?.listDiscoveryServers()
    if (!mcp || !servers?.length || local.some(tool => tool.name === MCP_TOOL_SEARCH_NAME)) return { local }

    const saved = this.options.persistence?.store.listMcpToolLoads(this.sessionId)
    const loaded = new Set(saved ? saved.map(mcpToolKey) : this.loadedMcpTools.keys())
    const bindings = loaded.size ? mcp.listToolsForAgent(this).filter(binding => loaded.has(mcpToolKey(mcpToolIdentity(binding)))) : []
    const checkPermission = (name: string, args: JsonObject) => {
      const denial = this.toolDenial(name, args, Boolean(this.state.plan), false)
      if (denial) throw Object.assign(new Error(denial.message), { code: denial.code })
    }
    const remote = createMcpTools(local, bindings, mcp, checkPermission).filter(tool => !scheduled || tool.name !== CRONJOB_TOOL_NAME)
    const declared = new Set([...local, ...remote].map(tool => tool.name))
    const search = createMcpToolSearch((signal, query) => discoverMcpCandidates(query, false, signal, {
      servers: mcp.listDiscoveryServers(),
      candidates: () => {
        checkPermission(MCP_TOOL_SEARCH_NAME, {})
        const namespaces = new Map(mcp.listDiscoveryServers().map(server => [server.id, server]))
        return mcp.listToolsForAgent(this).filter(binding => !declared.has(binding.name))
          .map(binding => ({ binding, namespace: namespaces.get(binding.serverId) }))
      },
      wait: (signal, targets) => mcp.waitForToolDiscovery(signal, targets),
    }))
    return { local: [...local, search], remote, servers }
  }

  private isMemorySourceTool(name: string) {
    return this.memoryEnabled && name === MEMORY_SOURCE_TOOL_NAME
  }

  private toolDenial(name: string, args: JsonObject, planning: boolean, planBash: boolean) {
    const effective = this.effectiveToolPolicy(planning)
    if (effective.unconfirmed) return { code: 'permission_denied', message: 'Permissions could not be confirmed. The tool did not run. Restart the server and verify permissions.' }
    if (name === PRESENT_TOOL && this.options.persistence?.summary.subagent) {
      return { code: 'permission_denied', message: 'Only the main conversation can present files.' }
    }
    if (name === CODEMODE_TOOL || name === SUBAGENT_TOOL || name === TEAM_TOOL || name === ASK_USER_QUESTION_TOOL_NAME || this.isMemorySourceTool(name)) return
    if (effective.readOnly && !readOnlyTools.has(name)) {
      return { code: 'permission_denied', message: 'This tool is unavailable in read-only mode.' }
    }
    if (effective.planning && !planReadTools.has(name) && (name !== 'bash' || !planBash || !planGitArgs(args.command))) {
      return { code: 'permission_denied', message: 'Plan mode permits only read-only investigation tools and allowed Git commands.' }
    }
  }

  private agentPrompt(tools: readonly CodingTool[]) {
    const summary = this.options.persistence?.summary
    const child = summary?.subagent
    if (child) return [
      `You are subagent ${escapePromptAttribute(summary!.name)}. Complete the assigned task and report concisely to the requester. Use team to contact your parent or peers.`,
      child.role?.systemPrompt,
    ].filter(Boolean).join('\n\n')
    if (!tools.some(tool => tool.name === SUBAGENT_TOOL) || !this.roleCatalog.length) return ''
    return ['<subagent_roles>', ...this.roleCatalog.map(({ name, description }) =>
      `- ${escapePromptAttribute(name)}: ${escapePromptAttribute(description.slice(0, 500))}`), '</subagent_roles>'].join('\n')
  }

  private configure(cwd: string, { local, remote, servers }: AvailableTools, files: ProjectContextFile[], skills: readonly SkillSummary[],
    sections = buildSystemSections(cwd, local, this.options.documentationRoot, files, skills, this.options.skillHome, servers)) {
    const tools = remote ? [...local, ...remote] : local
    const declarations = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
    this.configurationKeyBeforeMemory = undefined
    this.configuration = {
      systemPrompt: [...Object.values(sections), this.agentPrompt(local)].filter(Boolean).join('\n\n'),
      ...(declarations.length ? { tools: declarations } : {}),
    }
    return tools
  }

  private changePlan(plan: PlanState | null, planCommand?: SubmissionInput) {
    const changed = plan !== (this.state.plan ?? null)
    this.save({ plan: changed ? plan : undefined, planCommand })
    if (!changed) return
    this.state.plan = plan
    this.publish({ type: 'plan', plan })
  }

  async reviewPlan(planId: string, action: 'approve' | 'discuss'): Promise<SubmissionAccepted | { plan: PlanState }> {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    if (action !== 'approve' && action !== 'discuss') throw new SessionSubmitError('invalid', '评审动作无效')
    const previous = action === 'approve' && this.approvedPlans.get(planId)
    if (previous) return { ...previous }
    const plan = this.state.plan
    if (plan?.state !== 'review' || plan.assistantMessageId !== planId) {
      throw new SessionSubmitError('invalid', '此方案已不是当前待审方案，请重新同步会话。')
    }
    if (action === 'discuss') {
      if (this.runAdmissionBusy) throw new SessionSubmitError('busy', '正在接收或生成，请等待本次回答结束')
      const planning = { state: 'planning' } as const
      this.changePlan(planning)
      return { plan: planning }
    }
    const selection = this.state.modelSelection
    if (!selection) throw new SessionSubmitError('invalid', '请先选择执行方案使用的模型。')
    const text = ['Execute the approved plan.', '', 'Plan:', ...plan.steps.map((step, index) => `${index + 1}. ${step}`)].join('\n')
    const result = await this.submitMessage({ ...selection, clientMessageId: `plan:${planId}`, text }, planId)
    if (result.kind !== 'message') throw new Error('未接收计划执行轮')
    return result
  }

  async submit(input: SubmissionInput): Promise<SubmissionResult | SubmissionPending> {
    if (this.closed || this.queueFrozen) throw new SessionSubmitError('closed', '服务正在关闭')
    if (this.groupStopping) throw new SessionSubmitError('busy', '会话正在停止')
    if (typeof input?.clientMessageId === 'string' && (input.clientMessageId.startsWith('plan:') || input.clientMessageId.startsWith('question:') || input.clientMessageId.startsWith('agent:') || input.clientMessageId.startsWith('goal:'))) {
      throw new SessionSubmitError('invalid', '提交编号无效')
    }
    return this.submitUserInput(input)
  }

  private async submitUserInput(input: SubmissionInput, question?: UserQuestionBatch): Promise<SubmissionResult | SubmissionPending> {
    const id = input?.clientMessageId
    const previous = this.pending.get(id)
    if (previous) {
      this.checkReplay(previous.input, input, runSelection(input))
      return Promise.resolve(this.pendingReceipt(previous))
    }
    const command = typeof input?.text === 'string' && (planCommandArgument(input.text) !== undefined || input.text.trim() === '/compact' || goalArgument(input.text) !== undefined)
    if (input?.mode === 'steer' && command) throw new SessionSubmitError('invalid', '控制命令不能作为插话发送')
    if (!this.options.persistence || this.options.persistence.first && !this.storedRuns.size || command
      || this.submitting && this.submitting.input.clientMessageId === id) return this.submitMessage(input)
    const duplicate = this.replay(input, runSelection(input), false)
    if (duplicate) return Promise.resolve(duplicate)
    if (!question && !this.runAdmissionBusy && !this.queued().length && this.state.plan?.state !== 'review') {
      return this.submitMessage(input)
    }
    const targetRunId = input.mode === 'steer' ? this.state.running?.runId : undefined
    const stillSteering = () => targetRunId !== undefined && this.state.running?.runId === targetRunId && this.canSteer()
    let queuedSelection = runSelection(input)
    if (this.options.modelRegistry) {
      const directory = await this.modelDirectory()
      if (this.closed || this.queueFrozen) throw new SessionSubmitError('closed', '服务正在关闭')
      if (this.groupStopping) throw new SessionSubmitError('busy', '会话正在停止')
      const queuedAgain = this.pending.get(id)
      if (queuedAgain) {
        this.checkReplay(queuedAgain.input, input, runSelection(input))
        return this.pendingReceipt(queuedAgain)
      }
      if (this.submitting?.input.clientMessageId === id) return this.submitMessage(input)
      const replay = this.replay(input, runSelection(input), false)
      if (replay) return replay
      if (!stillSteering()) {
        if (targetRunId !== undefined) queuedSelection = this.state.modelSelection ?? queuedSelection
        this.checkModelSelection(input, queuedSelection, directory)
      }
    }
    const steer = input.mode === 'steer' && (stillSteering() || targetRunId === undefined
      && (!this.state.running && this.queued().length > 0 || question && this.state.plan?.state === 'review'))
    const item = this.enqueue(input, steer ? 'steering' : 'queued', question, { queuedSelection })
    if (!steer && input.mode === 'steer' && this.controller?.signal.aborted) this.resumeAfterAbort = true
    if (!this.runAdmissionBusy) void this.drainQueue(true)
    return Promise.resolve(this.pendingReceipt(item))
  }

  private enqueue(input: SubmissionInput, status: 'queued' | 'steering', question?: UserQuestionBatch,
    { agentSource, targetRunId, queuedSelection = runSelection(input) }: {
      agentSource?: AgentInputSource; targetRunId?: string; queuedSelection?: ModelSelection
    } = {}) {
    if (!input || typeof input.clientMessageId !== 'string' || !input.clientMessageId.trim() || input.clientMessageId.length > 128
      || typeof input.text !== 'string' || !input.text.trim() && !input.attachmentIds?.length
      || typeof input.modelId !== 'string' || !input.provider && input.modelId !== 'deepseek-flash') {
      throw new SessionSubmitError('invalid', '请提交有效原文、支持的模型和临时编号')
    }
    const model = status === 'steering' && this.canSteer() ? this.model : this.submissionModel(queuedSelection)
    const attachments = [...new Set(input.attachmentIds)].map(id => {
      const attachment = this.options.persistence!.store.pendingAttachment(id, { sessionId: this.sessionId }, Date.now() - ATTACHMENT_TTL_MS)
      if (!attachment) throw new SessionSubmitError('invalid', '附件不可用或已经用于另一条消息。')
      return attachment
    })
    if (this.options.modelRegistry && !model?.supportsImages && attachments.some(attachment => attachment.mediaType !== 'text/plain')) {
      throw new SessionSubmitError('invalid', '当前模型不支持图片。请更换模型或移除图片。', 'model_image_unsupported')
    }
    if (status === 'steering' && this.canSteer()) this.checkSteeringAttachments(attachments)
    const item: PendingSubmission = {
      input: structuredClone(this.options.modelRegistry ? { ...input, directoryVersion: 1 } : input), text: input.text, status, acceptedSeq: this.state.seq + 1,
      ...(attachments.length && { attachments }),
      ...(agentSource && { agentSource }), ...(targetRunId && { targetRunId }),
    }
    this.save({ pending: [item], ...(question && { questions: [question] }) })
    this.pending.set(input.clientMessageId, item)
    if (question) this.questions.set(question.id, question)
    if (!agentSource && !this.controller?.signal.aborted) this.queuePaused = null
    this.publishInteraction()
    return item
  }

  private pendingReceipt(item: PendingSubmission): SubmissionResult | SubmissionPending {
    return item.receipt ?? {
      kind: item.input.mode === 'steer' && item.status === 'steering' ? 'steering' : 'queued',
      clientMessageId: item.input.clientMessageId, acceptedSeq: item.acceptedSeq,
    }
  }

  private queued() {
    return [...this.pending.values()].filter(item => item.status === 'queued')
  }

  private pendingSteering() {
    return [...this.pending.values()].filter(item => item.status === 'steering')
      .sort((a, b) => (a.steeringSeq ?? a.acceptedSeq) - (b.steeringSeq ?? b.acceptedSeq))
  }

  private steeringForRun(runId: string, userStart = false) {
    return this.pendingSteering().filter(item => (userStart || !item.waitForUser)
      && (item.agentSource?.kind !== 'steer' || item.targetRunId === runId))
  }

  private interactionView(): InteractionState {
    const visible = ({ input, text, attachments }: PendingSubmission) => ({
      clientMessageId: input.clientMessageId, text, ...(attachments && { attachments }),
    })
    return {
      queue: { items: this.queued().map(visible), paused: this.queuePaused },
      steering: this.pendingSteering().map(visible), questions: [...this.questions.values()],
    }
  }

  private publishInteraction() {
    const interaction = this.state.interaction = this.interactionView()
    this.publish({ type: 'interaction', interaction })
  }

  private canSteer() {
    return this.state.running?.kind === 'task' && !this.state.runs?.at(-1)?.scheduledRunId && !this.steeringBoundaryClosed && !this.settling && !this.controller?.signal.aborted
  }

  private checkSteeringAttachments(attachments?: PendingSubmission['attachments']) {
    const running = this.model
    const model = running && (this.options.modelRegistry?.findModel(running.provider, running.id) ?? running)
    if (!model?.supportsImages && attachments?.some(attachment => attachment.mediaType !== 'text/plain')) {
      throw new SessionSubmitError('invalid', '当前任务使用的模型不支持图片。请移除图片，或更换模型后在下一轮发送。', 'model_image_unsupported')
    }
  }

  updateQueue(id: string, change: QueueAction): QueueResult {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    const item = this.pending.get(id)
    if (!item) return { status: this.storedRuns.has(id) ? 'started' : 'missing' }
    if (item.status !== 'queued' || item.agentSource) return { status: item.status }
    if (this.startingPendingId === id) return { status: 'unavailable' }
    let updated: PendingSubmission
    if (change.action === 'edit') {
      if (item.attachments?.length) throw new SessionSubmitError('invalid', '带附件的待发消息不能编辑')
      if (typeof change.text !== 'string' || !change.text.trim() || planCommandArgument(change.text) !== undefined || change.text.trim() === '/compact') {
        throw new SessionSubmitError('invalid', '请填写待发消息正文')
      }
      updated = { ...item, text: change.text }
    } else if (change.action === 'steer') {
      if (!this.canSteer()) return { status: 'queued' }
      this.checkSteeringAttachments(item.attachments)
      updated = { ...item, status: 'steering', steeringSeq: this.state.seq + 1 }
    } else updated = { ...item, status: 'deleted' }
    this.save({ pending: [updated] })
    this.pending.set(id, updated)
    if (!this.queued().length && !this.pendingSteering().length) this.queuePaused = null
    this.publishInteraction()
    return { status: updated.status }
  }

  controlGoal(input: GoalControlInput) {
    if (this.closed || this.queueFrozen) throw new SessionSubmitError('closed', '服务正在关闭')
    const goal = this.goal
    if (!goal || input.goalId !== goal.id || input.expectedRevision !== goal.revision
      || !['active', 'paused'].includes(goal.status)
      || (input.action === 'resume' ? goal.status !== 'paused' : input.action === 'pause' && goal.status !== 'active')) {
      throw new SessionSubmitError('busy', '目标状态已更新，请同步后再操作。')
    }
    if (input.action === 'retry-judgement') {
      const failure = this.goalJudgeSaveFailure
      if (!failure || failure.workId !== this.pendingGoalJudgement?.id || this.goalJudging) {
        throw new SessionSubmitError('busy', '当前验收状态已更新，请同步后再操作。')
      }
      if (failure.reason === 'unconfirmed') throw new SessionWriteError('unconfirmed')
      this.goalJudgeSaveFailure = undefined
      this.publishGoal()
      void this.drainQueue()
      return this.state.goal ?? null
    }
    const status = { pause: 'paused', resume: 'active', clear: 'cleared' } as const
    const updated: GoalRecord = { ...goal, status: status[input.action], revision: goal.revision + 1,
      ...(input.action === 'pause' && { reason: '用户已暂停。' }),
      ...(input.action === 'resume' && { turnsUsed: 0, parseFailures: 0, requestFailures: 0, reason: undefined }) }
    const work: GoalWork | undefined = input.action === 'resume' ? {
      id: randomUUID(), goalId: goal.id, goalRevision: updated.revision, kind: 'resume',
    } : undefined
    this.save({ goal: updated, goalWork: work ?? null })
    this.goal = updated
    this.goalWork = work
    this.goalJudgeSaveFailure = undefined
    this.cancelGoalJudge()
    this.publishGoal()
    void this.drainQueue()
    return this.state.goal ?? null
  }

  recoverGoalWork() {
    const work = this.goalWork
    if (this.closed || this.queueFrozen || !work || !this.matchesGoalWork(work)) return
    if (work.kind === 'running') {
      if (this.state.running?.runId === work.sourceRunId) return
      const run = this.goalRun(work.sourceRunId)
      if (!run || run.status !== 'running') return
      const recovered = this.goalRecovery(work, run)
      const interrupted = this.endedRun(run, 'interrupted')
      this.save({ run: interrupted, goalWork: recovered })
      this.goalWork = recovered
    }
    this.publishGoal()
    void this.drainQueue()
  }

  private goalRecovery(work: GoalWork, run: StoredRun): GoalWork {
    return { id: randomUUID(), goalId: work.goalId, goalRevision: work.goalRevision,
      kind: 'recover', sourceRunId: run.id }
  }

  private matchesGoalWork(work: GoalWork): boolean {
    return this.goal?.status === 'active' && this.goal.id === work.goalId && this.goal.revision === work.goalRevision
      && this.goalWork?.id === work.id
  }

  private get pendingGoalJudgement() {
    const work = this.goalWork
    return work?.kind === 'judge' && this.matchesGoalWork(work) ? work : undefined
  }

  private get runAdmissionBusy() {
    return Boolean(this.submitting || this.state.running || this.goalJudging || this.pendingGoalJudgement)
  }

  private goalRun(id?: string) {
    return [...this.storedRuns.values()].find(run => run.id === id)
  }

  private cancelGoalJudge() {
    const judge = this.goalJudging
    this.goalJudging = undefined
    judge?.controller.abort()
  }

  private publishGoal(conclusion?: ConversationMessage, run?: RunRecord, conclusionBeforeId?: string) {
    const work = this.goalWork
    const failure = work?.id === this.goalJudgeSaveFailure?.workId ? this.goalJudgeSaveFailure?.reason : undefined
    const unavailable = failure
      || work?.kind === 'running' && work.sourceRunId !== this.state.running?.runId
    const goal = goalView(this.goal, unavailable ? undefined : work)
    this.state.goal = goal && failure ? { ...goal, judgeSaveFailure: failure } : goal
    this.publish({ type: 'goal', goal: this.state.goal,
      ...(conclusion && { conclusion, ...(conclusionBeforeId && { conclusionBeforeId }) }),
    }, run)
  }

  private async startGoalWork() {
    const work = this.goalWork
    if (!work || work.kind === 'running' || work.kind === 'judge' || !this.matchesGoalWork(work)) return
    const selection = this.state.modelSelection
    if (!selection) return
    const recovery = 'The server was interrupted. Check disk state, run records, and actual tool results. Verify unknown outcomes before repeating writes or external actions. If a critical outcome cannot be verified, ask the user and wait.'
    this.startingPendingId = work.id
    try {
      const memory = this.options.memory
      const settings = memory && work.reason && work.memoryExcluded !== true && work.kind !== 'recover'
        ? await memory.settings().catch(() => undefined) : undefined
      const reason = work.kind !== 'recover' && (!memory || work.memoryExcluded === true || settings?.enabled)
        ? work.reason : undefined
      const text = work.kind === 'recover' ? recovery : reason
        ? 'Continue the goal using the saved verdict: ' + reason
        : 'Resume the goal from the current session and workspace. Verify existing progress first.'
      const submissionWork: GoalWork = memory && !reason ? { ...work, memoryExcluded: true } : work
      if (!this.closed && !this.queueFrozen && !this.groupStopping && !this.runAdmissionBusy
        && this.state.plan?.state !== 'review' && !this.queuePaused && this.matchesGoalWork(work) && !this.queued().length) {
        await this.submitMessage({ ...selection, clientMessageId: 'goal:' + work.id, text },
          undefined, false, undefined, undefined, undefined, submissionWork)
      }
    } catch (error) {
      if (!this.closed && !this.queueFrozen && this.matchesGoalWork(work) && !this.queued().length) {
        const reason = error instanceof Error ? error.message : '未能启动目标工作。'
        const goal = { ...this.goal!, reason }
        try {
          this.save({ goal, goalWork: null })
          this.goal = goal
          this.goalWork = undefined
          this.publishGoal()
        } catch (saveError) { console.error('未能保存目标接续状态', saveError) }
      }
    } finally {
      this.startingPendingId = undefined
    }
    if (!this.matchesGoalWork(work) || this.queued().length) void this.drainQueue()
  }

  private evaluateGoalWork(work: GoalWork) {
    if (this.goalJudging || !this.matchesGoalWork(work)) return
    const goal = this.goal!
    const run = this.goalRun(work.sourceRunId)
    if (!run || run.status !== 'completed') return
    const controller = new AbortController()
    const task = Promise.resolve().then(async () => {
      if (controller.signal.aborted) return
      const selection = runSelection(run)
      const directory = await this.modelDirectory()
      if (this.options.modelRegistry && directory && !isAvailableModelSelection(selection, directory.models)) {
        throw new SessionSubmitError('invalid', '当前模型或推理强度不可用，请重新选择', 'model_reselection_required')
      }
      if (controller.signal.aborted) return
      const model = this.submissionModel(selection)
      const runs = new Map([...this.storedRuns.values()].map(item => [item.id, item]))
      const history: ConversationMessage[] = []
      let owner: StoredRun | undefined
      let boundary: string | undefined
      let summaryMessageId: string | undefined
      for (const entry of this.historyMessages()) {
        const userRun = entry.message.role === 'user' && !entry.extension && runs.get(entry.runId ?? entry.id)
        if (userRun) {
          if (owner === run && userRun !== run) {
            boundary = entry.id
            break
          }
          owner = userRun
        }
        if (owner?.goal?.id === goal.id) history.push(entry)
        if (owner?.id === run.id && entry.message.role === 'assistant' && ['stop', 'length'].includes(entry.message.stopReason)
          && assistantOutcome(entry).output) summaryMessageId = entry.id
      }
      const settings = this.options.memory && await this.options.memory.settings().catch(() => undefined)
      if (controller.signal.aborted || this.closed || this.queueFrozen || !this.matchesGoalWork(work)) return
      const hiddenPath = this.hiddenMemoryPath(settings?.enabled ?? false)
      const visibleHistory = omitMemory(history, hiddenPath, this.state.nestedToolCalls)
      const summary = assistantOutcome(visibleHistory.find(({ id }) => id === summaryMessageId)).output ?? ''
      const verdict = await judgeGoal(this.auxiliaryStream('goal-judge', run.id), model, goal, summary, visibleHistory, controller.signal, Boolean(hiddenPath))
      if (controller.signal.aborted || this.closed || this.queueFrozen || !this.matchesGoalWork(work)) return
      const current = applyGoalVerdict(this.goal!, verdict)
      const next: GoalWork | undefined = current.status === 'active' ? {
        id: randomUUID(), goalId: current.id, goalRevision: current.revision, kind: 'continue',
        sourceRunId: run.id, reason: current.reason, ...(hiddenPath && { memoryExcluded: true }),
      } : undefined
      let conclusion: ConversationMessage | undefined
      if (current.status === 'done') {
        const text = goalConclusionText(current.reason, current.evidence ?? [], visibleHistory)
        conclusion = { id: randomUUID(), runId: run.id, ...(hiddenPath && { memoryExcluded: true }), message: {
          role: 'assistant', api: model.api, provider: model.provider, model: model.id,
          content: [{ type: 'text', text }], stopReason: 'stop', timestamp: Date.now(),
        } }
      }
      const checkedRun = { ...run, goalCheck: goalCheck(current, verdict) }
      this.save({ run: checkedRun, goal: current, goalWork: next ?? null, ...(conclusion && { messages: [conclusion] }) }, boundary)
      this.goal = current
      this.goalWork = next
      if (conclusion) {
        const index = boundary ? this.state.messages.findIndex(entry => entry.id === boundary) : -1
        this.state.messages.splice(index < 0 ? this.state.messages.length : index, 0, conclusion)
        if (!this.model) this.restoreContextUsage()
      }
      this.publishGoal(conclusion, this.publicRun(checkedRun), boundary)
    }).catch(error => {
      if (!this.matchesGoalWork(work) || controller.signal.aborted) return
      this.goalJudgeSaveFailure = { workId: work.id, reason: error instanceof SessionWriteError ? error.reason : 'write-failed' }
      this.publishGoal()
      console.error('未能保存目标判定', error)
    }).finally(() => {
      if (this.goalJudging?.controller !== controller) return
      this.goalJudging = undefined
      void this.drainQueue()
    })
    this.goalJudging = { controller, task }
  }

  private async drainQueue(resume = false) {
    if (this.closed || this.queueFrozen || this.groupStopping || this.startingPendingId || this.submitting || this.goalJudging
      || this.state.running) return
    const judgement = this.pendingGoalJudgement
    if (judgement) {
      if (judgement.id !== this.goalJudgeSaveFailure?.workId) this.evaluateGoalWork(judgement)
      return
    }
    if (this.state.plan?.state === 'review') return
    const item = this.queued()[0]
    if (this.queuePaused && (!resume || !item)) return
    if (!item) {
      await this.startGoalWork()
      return
    }
    this.startingPendingId = item.input.clientMessageId
    if (this.queuePaused) {
      this.queuePaused = null
      this.publishInteraction()
    }
    try {
      const selection = this.state.modelSelection ?? runSelection(item.input)
      const result = await this.submitMessage({
        ...item.input, ...selection, reasoningEffort: selection.reasoningEffort,
        directoryVersion: selection.directoryVersion, text: item.text,
      }, undefined, false, undefined, item)
      if (result.kind === 'handled') {
        const handled = { ...item, status: 'deleted' as const, receipt: result }
        this.save({ pending: [handled] })
        this.pending.set(item.input.clientMessageId, handled)
        this.publishInteraction()
      }
    } catch (error) {
      if (!this.closed) {
        this.queuePaused = error instanceof Error ? error.message : '待发消息启动失败。'
        this.publishInteraction()
      }
    } finally {
      this.startingPendingId = undefined
    }
    if (!this.queuePaused && !this.state.running) void this.drainQueue()
  }

  private async waitForQuestion(
    { questions, timeout }: { questions: UserQuestion[]; timeout?: number },
    runId: string, assistantMessageId: string, toolCallId: string, signal: AbortSignal,
  ) {
    const seconds = timeout ?? (await this.options.questionWait?.())?.timeout ?? 120
    signal.throwIfAborted()
    const deadlineAt = seconds === -1 ? undefined : Date.now() + seconds * 1000
    const batch: UserQuestionBatch = {
      id: randomUUID(), runId, assistantMessageId, toolCallId, questions, status: 'waiting',
      ...(deadlineAt !== undefined && { deadlineAt }),
    }
    this.save({ questions: [batch] })
    return new Promise<string>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      let confirm!: QuestionWaiter['confirm']
      const persisted = new Promise<boolean>(resolve => { confirm = resolve })
      const abort = () => waiter.settle('aborted')
      const waiter: QuestionWaiter = { batch, persisted, confirm, settle: (status, answers, replyId) => {
        if (waiter.outcome) return
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        waiter.outcome = { ...batch, status, ...(answers && { answers }), ...(replyId && { replyId, replyKind: 'answered' }) }
        if (status === 'aborted') reject(Object.assign(new Error('Task cancelled. The question is closed.'), { code: 'interrupted' }))
        else if (status === 'timed-out') resolve(JSON.stringify({
          pending: true, callId: toolCallId, message: 'The wait timed out. The user may still reply. Continue work that does not depend on the answer.',
        }))
        else resolve(JSON.stringify({
          answers, ...(answers?.every(answer => !answer.selected.length && !answer.custom)
            && { message: 'The user skipped the question. Continue work that does not depend on the answer.' }),
        }))
      } }
      this.questionWaiters.set(batch.id, waiter)
      this.questions.set(batch.id, batch)
      signal.addEventListener('abort', abort, { once: true })
      if (deadlineAt !== undefined) timer = setTimeout(() => waiter.settle('timed-out'), Math.max(0, deadlineAt - Date.now()))
      this.publishInteraction()
    })
  }

  async replyToQuestion(id: string, replyId: string, rawAnswers: unknown): Promise<QuestionReply> {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    if (typeof replyId !== 'string' || !replyId.trim() || replyId.length > 128) throw new SessionSubmitError('invalid', '回答编号无效')
    let batch = this.questions.get(id)
    if (!batch) throw new SessionSubmitError('invalid', '找不到问题组')
    let answers: QuestionAnswer[]
    try { answers = validateQuestionAnswers(batch.questions, rawAnswers) }
    catch (error) { throw new SessionSubmitError('invalid', error instanceof Error ? error.message : '回答无效') }
    if (batch.status === 'waiting') {
      const waiter = this.questionWaiters.get(id)
      if (!waiter) throw new SessionSubmitError('busy', '问题已关闭')
      if (!waiter.outcome) {
        if (batch.deadlineAt !== undefined && Date.now() >= batch.deadlineAt) waiter.settle('timed-out')
        else waiter.settle('answered', answers, replyId)
      }
      if (!await waiter.persisted) throw new SessionSubmitError('busy', '未能确认回答，请重新同步会话')
      batch = this.questions.get(id)!
    }
    if (batch.replyId === replyId && batch.replyKind) {
      if (JSON.stringify(batch.answers) !== JSON.stringify(answers)) throw new SessionSubmitError('busy', '此回答编号已提交其他答案')
      return { kind: batch.replyKind, replyId }
    }
    if (batch.status !== 'timed-out' || batch.replyId) throw new SessionSubmitError('busy', '问题已关闭')
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    if (answers.every(answer => !answer.selected.length && !answer.custom)) {
      const closed = { ...batch, status: 'closed' as const, answers, replyId, replyKind: 'closed' as const }
      this.save({ questions: [closed] })
      this.questions.set(id, closed)
      this.publishInteraction()
      return { kind: 'closed', replyId }
    }
    const selection = this.state.modelSelection
    if (!selection) throw new SessionSubmitError('invalid', '当前模型不可用，请重新选择', 'model_reselection_required')
    const late = { ...batch, status: 'answered' as const, answers, replyId, replyKind: 'late' as const }
    await this.submitUserInput({
      ...selection, clientMessageId: 'question:' + id, mode: 'steer',
      text: JSON.stringify({ kind: 'answer_to_pending_question', tool: ASK_USER_QUESTION_TOOL_NAME,
        callId: batch.toolCallId, questions: batch.questions, answers }),
    }, late)
    return { kind: 'late', replyId }
  }

  getScheduledSettings() {
    const selection = this.state.modelSelection
    return { modelSelection: selection && { ...selection }, permissionMode: this.state.permissionMode }
  }

  async submitScheduled(input: SubmissionInput, signal?: AbortSignal): Promise<SubmissionResult> {
    if (!this.options.persistence) throw new SessionSubmitError('invalid', '当前会话不支持定时任务')
    return this.submitMessage(input, undefined, true, signal)
  }

  private async submitMessage(input: SubmissionInput, approvedPlanId?: string, scheduled = false, admissionSignal?: AbortSignal, queued?: PendingSubmission, delegated?: DelegatedInput, goalWork?: GoalWork): Promise<SubmissionResult> {
    if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    if (this.groupStopping) throw new SessionSubmitError('busy', '会话正在停止')
    if (typeof input?.modelId !== 'string' || !input.provider && input.modelId !== 'deepseek-flash'
      || typeof input.text !== 'string' || (!input.text.trim() && !input.attachmentIds?.length)
      || typeof input.clientMessageId !== 'string' || !input.clientMessageId.trim() || input.clientMessageId.length > 128) {
      throw new SessionSubmitError('invalid', '请提交有效原文、支持的模型和临时编号')
    }
    const internal = Boolean(delegated || queued?.agentSource || goalWork)
    const objective = !scheduled && !internal ? goalArgument(input.text) : undefined
    const planArgument = scheduled || internal ? undefined : planCommandArgument(input.text)
    const manualCompaction = !scheduled && !internal && input.text.trim() === '/compact'
    const planControl = planArgument === '' || planArgument === 'off'
    if ((planControl || manualCompaction) && (input.attachmentIds?.length || input.referenceSessionIds?.length)) {
      throw new SessionSubmitError('invalid', '控制命令不能同时发送附件或会话引用')
    }
    const selection = runSelection(input)
    if (planArgument === 'off' && this.submitting) {
      if (this.submitting.input.clientMessageId === input.clientMessageId) this.checkReplay(this.submitting.input, input, selection)
      await this.submitting.settled.catch(() => undefined)
      if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
    }
    const previous = !queued && this.replay(input, selection, scheduled)
    if (previous) return previous
    if (planControl) {
      if (this.options.persistence?.first && !this.storedRuns.size) {
        throw new SessionSubmitError('invalid', '请先创建会话，再开启计划模式。')
      }
      if (planArgument !== 'off' && this.runAdmissionBusy) {
        throw new SessionSubmitError('busy', '正在接收或生成，请等待本次回答结束')
      }
      this.changePlan(planArgument === 'off' ? null : this.state.plan ?? { state: 'planning' }, input)
      const result: SubmissionHandled = { kind: 'handled', clientMessageId: input.clientMessageId, notices: [] }
      this.handled.set(input.clientMessageId, { input, result })
      return structuredClone(result)
    }
    while (this.submitting?.input.clientMessageId === input.clientMessageId) {
      if (this.submitting.scheduled !== scheduled) throw new SessionSubmitError('busy', '此提交编号已用于另一条消息')
      this.checkReplay(this.submitting.input, input, selection)
      await this.submitting.settled.catch(() => undefined)
      if (this.closed) throw new SessionSubmitError('closed', '服务正在关闭')
      const approved = approvedPlanId && this.approvedPlans.get(approvedPlanId)
      if (approved) return { ...approved }
      const accepted = this.replay(input, selection, scheduled)
      if (accepted) return accepted
    }
    if (objective !== undefined) {
      if (!objective || !this.options.persistence || this.options.persistence.summary.subagent) {
        throw new SessionSubmitError('invalid', '请在公开会话用 /goal 填写目标和完成条件。')
      }
      if (this.goal?.status === 'active' || this.goal?.status === 'paused') {
        throw new SessionSubmitError('busy', '请先完成或删除当前目标。')
      }
      if (this.queued().length || this.pendingSteering().length || this.state.plan) {
        throw new SessionSubmitError('busy', '请先处理当前计划或待发消息。')
      }
    }
    if (this.runAdmissionBusy) throw new SessionSubmitError('busy', '正在接收或生成，请等待本次回答结束')
    if (this.state.plan?.state === 'review' && !approvedPlanId && !manualCompaction) {
      throw new SessionSubmitError('busy', '请先确认当前方案，或选择去聊天里说。')
    }
    const model = this.submissionModel(selection)
    if (admissionSignal) this.checkPreparing(admissionSignal)
    const controller = this.preparing = new AbortController()
    const stopPreparing = () => {
      if (this.controller === controller) return
      controller.abort()
      this.initializing?.abort()
    }
    admissionSignal?.addEventListener('abort', stopPreparing, { once: true })
    const skillLease: { release?: () => void } = {}
    const promise = this.accept(input, selection, model, controller, skillLease, { approvedPlanId, planArgument, scheduled, manualCompaction, queued, delegated, objective, goalWork })
    this.submitting = { input, scheduled, settled: promise }
    try {
      return await promise
    } finally {
      admissionSignal?.removeEventListener('abort', stopPreparing)
      this.submitting = undefined
      this.preparing = undefined
      skillLease.release?.()
      if (!this.state.running) void this.drainQueue()
    }
  }

  private async accept(input: SubmissionInput, selection: ModelSelection, model: ModelInfo, controller: AbortController, skillLease: { release?: () => void },
    { approvedPlanId, planArgument, scheduled, manualCompaction: manual, queued, delegated, objective, goalWork }:
      { approvedPlanId?: string; planArgument?: string; scheduled: boolean; manualCompaction: boolean; queued?: PendingSubmission; delegated?: DelegatedInput; objective?: string; goalWork?: GoalWork },
  ): Promise<SubmissionResult> {
    const { signal } = controller
    const agentSource = delegated?.source ?? queued?.agentSource
    const cwd = await this.options.resolveDirectory()
    const directory = await this.modelDirectory()
    this.checkPreparing(signal)
    this.checkModelSelection(input, selection, directory, Boolean(agentSource), scheduled)
    if (this.options.modelRegistry) {
      model = this.submissionModel(selection)
      selection = { ...selection, directoryVersion: 1 }
    }
    if (!this.model && this.sample && this.options.memory) {
      await this.loadMemorySettings()
      this.checkPreparing(signal)
    }
    model.defaultReasoningEffort = selection.reasoningEffort
    this.model = model
    if (this.options.persistence?.first && !this.storedRuns.size && input.permissionMode !== undefined) {
      if (!isPermissionMode(input.permissionMode)) throw new SessionSubmitError('invalid', '权限模式无效')
      this.state.permissionMode = input.permissionMode
    }
    const initializing = this.initialize(cwd, model)
    if (initializing) await initializing
    this.checkPreparing(signal)
    const submittedText = planArgument ?? input.text
    let text = submittedText
    if (!manual && !scheduled && !approvedPlanId && !agentSource && objective === undefined && !goalWork && this.runtime?.has('input')) {
      const notices: ExtensionNotice[] = []
      const result = await this.runtime.input(text, this.extensionContext(cwd, model, signal, notices))
      this.checkPreparing(signal)
      if (result.handled) {
        const result: SubmissionHandled = { kind: 'handled', clientMessageId: input.clientMessageId, notices: [...notices] }
        this.handled.set(input.clientMessageId, { input, result })
        return structuredClone(result)
      }
      text = result.text
      for (const notice of notices) this.publishNotice(notice)
    }
    const snapshot = !manual ? await this.options.pluginSkills?.() : undefined
    skillLease.release = snapshot?.release
    const skills = manual ? [] : (await discoverSkills(cwd, {
      ...snapshot, home: this.options.skillHome, applicationRoot: this.options.documentationRoot,
    })).skills
    const namedSkill = agentSource ? undefined : skillCommand.exec(text)?.[1]
    const selectedSkill = namedSkill ? skills.find(skill => skill.name === namedSkill) : undefined
    const skillInvocation = selectedSkill ? await loadSkill(selectedSkill) : undefined
    const userId = goalWork?.id ?? randomUUID()
    const tools = (this.options.tools?.(cwd, this.fileVersions) ?? []).filter(tool =>
      tool.name !== ASK_USER_QUESTION_TOOL_NAME && tool.name !== CODEMODE_TOOL && tool.name !== TODO_WRITE_TOOL_NAME)
    const storage = this.options.persistence
    const subagents = storage && this.options.subagents?.()
    if (!manual && subagents && storage) {
      const name = storage.summary.subagent ? TEAM_TOOL : SUBAGENT_TOOL
      tools.push(createSubagentTool(name, (args, context, display) => {
        const running = this.state.running
        if (running?.kind !== 'task' || running.runId !== userId) throw new Error('The original tool call has ended.')
        return subagents.execute(this, args, {
          assistantMessageId: running.assistantMessageId, runId: running.runId,
          contentIndex: context.contentIndex, toolCallId: context.toolCallId,
        }, context.signal, display)
      }))
      if (!storage.summary.subagent) this.roleCatalog = await subagents.roleCatalog(storage.summary.workspaceId)
    }
    if (!manual && !scheduled && storage && !storage.summary.subagent) tools.push(createTodoWriteTool())
    const manageSchedule = this.options.manageSchedule
    if (!manual && !scheduled && storage && !storage.summary.subagent && manageSchedule) {
      const { id: sessionId, workspaceId } = storage.summary
      tools.push(createCronjobTool(args => manageSchedule({ sessionId, workspaceId, runId: userId }, args)))
    }
    let files = this.projectContext?.cwd === cwd ? this.projectContext.files : []
    if (!manual && this.runtime?.has('before_agent_start')) {
      try { files = await this.loadContextFiles(cwd, model, signal) }
      catch (error) {
        // The normal task path reports oversized project instructions after accepting the message.
        if (!(error instanceof ProjectContextOverflow)) throw error
      }
    }
    this.checkPreparing(signal)
    this.configure(cwd, this.availableTools(tools, !approvedPlanId && (planArgument !== undefined || Boolean(this.state.plan)), scheduled), files, skills)
    if (manual) {
      this.checkModelSelection(input, selection, this.options.modelRegistry ? await this.modelDirectory() : directory)
      this.checkPreparing(signal)
      const record = this.newCompaction('manual', input.clientMessageId)
      const running = { kind: 'compaction' as const, runId: record.id, phase: 'compaction' as const }
      const run = this.saveStart(input, selection, record.id, 'compaction', { compaction: record })
      const initialSelection = this.confirmInitialSelection(selection)
      this.controller = controller
      this.state.compactions.push(record)
      this.state.running = running
      this.publish({ type: 'compaction', record, running }, run && this.publicRun(run), undefined, initialSelection)
      const acceptedSeq = this.state.seq
      this.task = Promise.resolve().then(async () => {
        let status: RunRecord['status'] = 'failed'
        try {
          await this.loadMemorySettings()
          await this.compact(model, selection.reasoningEffort, 'manual', running, controller.signal, record)
          status = this.storedRuns.get(input.clientMessageId)?.status ?? 'completed'
        } catch (error) {
          if (!(error instanceof SessionWriteError)) throw error
        } finally { await this.finish(controller.signal, status) }
      })
      return { kind: 'compaction', clientMessageId: input.clientMessageId, compactionId: record.id, acceptedSeq }
    }
    const prepared = await this.prepareSources(input, model, queued?.input.clientMessageId)
    const user: ConversationMessage = {
      id: userId, clientMessageId: input.clientMessageId,
      ...(agentSource && { agentSource }),
      ...(goalWork && { goalContinuation: true as const, ...(goalWork.memoryExcluded === true && { memoryExcluded: true as const }) }),
      message: { role: 'user', content: text, timestamp: Date.now() },
      ...(skillInvocation && { skillInvocation }),
      ...(prepared.attachments.length && { attachments: prepared.attachments }),
      ...(prepared.references.length && { references: prepared.references }),
    }
    const running = { kind: 'task' as const, runId: user.id, assistantMessageId: randomUUID(), phase: 'model' as const, activeTools: [] }
    let systemPrompt: string | undefined
    let extra: ConversationMessage[] = []
    const first = !this.state.messages.some(entry => entry.message.role === 'user' && !entry.extension)
    const title = first && !storage?.summary.subagent ? temporarySessionTitle(submittedText.trim() ? submittedText : prepared.attachments[0]?.name ?? '') : ''
    const planChange = approvedPlanId ? null : planArgument !== undefined && !this.state.plan ? { state: 'planning' } as const : undefined
    let run: StoredRun | undefined
    let workingGoal: GoalRecord | undefined
    let carried: Awaited<ReturnType<AgentSession['prepareSteering']>> = []
    try {
      if (this.runtime?.has('before_agent_start')) {
        const settings = user.references?.length && this.options.memory
          ? await this.options.memory.settings().catch(() => undefined) : undefined
        this.checkPreparing(signal)
        const hiddenPath = user.references?.length ? this.hiddenMemoryPath(settings?.enabled ?? false) : undefined
        const prompt = buildModelHistory([user], undefined, false,
          this.options.attachments && { path: id => this.options.attachments!.path(id) }, hiddenPath)[0]?.content
        const start = await beforeStart(this.runtime, this.extensionContext(cwd, model, signal), this.configuration.systemPrompt ?? '',
          typeof prompt === 'string' ? prompt : text, user.id)
        if (start.overridden) systemPrompt = start.systemPrompt
        extra = start.extra.map(message => this.extensionEntry(message))
      }
      if (!scheduled) carried = await this.prepareSteering(model, user.id, signal,
        !agentSource || Boolean(delegated && storage?.summary.subagent))
      if (storage?.summary.subagent) await subagents?.authorizeRole(storage.summary)
      this.checkPreparing(signal)
      this.checkModelSelection(input, selection, this.options.modelRegistry ? await this.modelDirectory() : directory, Boolean(agentSource), scheduled)
      this.checkPreparing(signal)
      if (goalWork && (!this.matchesGoalWork(goalWork) || this.queued().length)) {
        throw new SessionSubmitError('busy', '当前目标工作已变更，或有用户消息优先处理。')
      }
      const createdGoal: GoalRecord | undefined = objective === undefined ? undefined : {
        id: randomUUID(), sessionId: this.sessionId, revision: 1, objective, status: 'active',
        turnsUsed: 0, parseFailures: 0, requestFailures: 0,
      }
      workingGoal = createdGoal ?? (!scheduled && !agentSource && this.goal?.status === 'active' ? this.goal : undefined)
      const goalRun: GoalRun | undefined = workingGoal && {
        id: workingGoal.id, revision: workingGoal.revision,
        source: createdGoal ? 'create' : goalWork?.kind === 'recover' || goalWork?.kind === 'resume' ? goalWork.kind : goalWork ? 'continue' : 'message',
        ...(goalWork?.sourceRunId && { sourceRunId: goalWork.sourceRunId }),
      }
      const runningGoal: GoalWork | undefined = goalRun && {
        id: randomUUID(), goalId: goalRun.id, goalRevision: goalRun.revision, kind: 'running', sourceRunId: userId,
      }
      const acceptedSeq = this.state.seq + 1
      const claimed = [
        ...carried.map(({ item, entry }) => this.delivered(item, entry, acceptedSeq)),
        ...(queued ? [{ ...queued, status: 'started' as const,
          receipt: { kind: 'message' as const, clientMessageId: input.clientMessageId, userMessageId: user.id, acceptedSeq } }] : []),
      ]
      const attachments = carried.flatMap(({ binding }) => binding ? [binding] : [])
      if (prepared.scope) attachments.push({
        ids: prepared.attachments.map(attachment => attachment.id), scope: prepared.scope,
        cutoff: Date.now() - ATTACHMENT_TTL_MS, messageId: user.id, pendingId: queued?.input.clientMessageId,
      })
      run = this.saveStart(input, selection, user.id, 'task', {
        messages: [...carried.map(({ entry }) => entry), user, ...extra], plan: planChange,
        ...(delegated && { delegatedItem: { id: delegated.id, index: delegated.index,
          item: { status: 'running', sessionId: this.sessionId, runId: user.id, name: storage?.summary.name } } }),
        ...(attachments.length && { attachments }), ...(claimed.length && { pending: claimed }),
        ...(createdGoal && { goal: createdGoal }), ...(runningGoal && { goalWork: runningGoal }),
      }, text, approvedPlanId, title, scheduled, goalRun)
      if (createdGoal) this.goal = createdGoal
      if (runningGoal) this.goalWork = runningGoal
      for (const item of claimed) this.pending.set(item.input.clientMessageId, item)
    } catch (error) {
      if (!(error instanceof SessionWriteError && error.reason === 'unconfirmed')) {
        await removeReferenceSnapshots([...prepared.references, ...carried.flatMap(({ entry }) => entry.references ?? [])])
      }
      throw error
    }
    const initialSelection = this.confirmInitialSelection(selection)
    this.steeringBoundaryClosed = false
    this.controller = controller
    const steering = carried.map(({ entry }) => entry)
    this.state.messages.push(...steering, user, ...extra)
    this.state.running = running
    if (planChange !== undefined) this.state.plan = planChange
    this.publish({ type: 'accepted', user, running, ...(steering.length && { steering }) }, run && this.publicRun(run), undefined, initialSelection)
    const receipt: SubmissionAccepted = { kind: 'message', clientMessageId: input.clientMessageId, userMessageId: user.id, acceptedSeq: this.state.seq }
    if (carried.length || queued || !scheduled && this.queuePaused) {
      this.queuePaused = null
      this.publishInteraction()
    }
    if (approvedPlanId) this.approvedPlans.set(approvedPlanId, { ...receipt })
    if (planChange !== undefined) this.publish({ type: 'plan', plan: planChange })
    if (workingGoal) this.publishGoal()
    const releaseSkills = skillLease.release
    skillLease.release = undefined
    this.task = Promise.resolve()
      .then(() => this.runTask(model, selection.reasoningEffort, running, cwd, tools, skills, controller.signal, user, systemPrompt, scheduled, delegated, workingGoal))
      .finally(releaseSkills)
    if (run && title) this.startTitle(model, submittedText, title)
    return receipt
  }

  private delivered(item: PendingSubmission, entry: ConversationMessage, acceptedSeq: number): PendingSubmission {
    const clientMessageId = item.input.clientMessageId
    return { ...item, status: 'delivered', receipt: { kind: 'message', clientMessageId, userMessageId: entry.id, acceptedSeq } }
  }

  private async prepareSteering(model: ModelInfo, runId: string, signal: AbortSignal, userStart = false) {
    const entries: Array<{ item: PendingSubmission; entry: ConversationMessage; binding?: {
      ids: string[]; scope: AttachmentScope; cutoff: number; messageId: string; pendingId?: string
    } }> = []
    try {
      const preparedIds = new Set<string>()
      for (;;) {
        const remaining = this.steeringForRun(runId, userStart).filter(item => !preparedIds.has(item.input.clientMessageId))
        if (!remaining.length) return entries
        for (const item of remaining) {
          const clientMessageId = item.input.clientMessageId
          preparedIds.add(clientMessageId)
          const { attachments, references, scope } = await this.prepareSources(item.input, model, clientMessageId)
          const id = randomUUID()
          const entry: ConversationMessage = {
            id, clientMessageId, steering: true, runId,
            ...(item.agentSource && { agentSource: item.agentSource }),
            message: { role: 'user', content: item.text, timestamp: Date.now() },
            ...(attachments.length && { attachments }), ...(references.length && { references }),
          }
          entries.push({ item, entry, ...(scope && { binding: {
            ids: attachments.map(attachment => attachment.id), scope, cutoff: Date.now() - ATTACHMENT_TTL_MS,
            messageId: id, pendingId: clientMessageId,
          } }) })
          signal.throwIfAborted()
        }
      }
    } catch (error) {
      await removeReferenceSnapshots(entries.flatMap(({ entry }) => entry.references ?? []))
      throw error
    }
  }

  private async prepareSources(input: SubmissionInput, model: ModelInfo, pendingId?: string) {
    const storage = this.options.persistence
    const files = this.options.attachments
    const attachments: NonNullable<ConversationMessage['attachments']> = []
    let scope: AttachmentScope | undefined
    if (input.attachmentIds?.length) {
      if (!storage || !files) throw new SessionSubmitError('invalid', '当前会话不支持附件')
      scope = storage.first && !this.storedRuns.size
        ? { workspaceId: storage.summary.workspaceId, draftSessionId: this.sessionId } : { sessionId: this.sessionId }
      let bytes = 0
      for (const id of new Set(input.attachmentIds)) {
        const attachment = storage.store.pendingAttachment(id, scope, Date.now() - ATTACHMENT_TTL_MS, pendingId)
        if (!attachment) throw new SessionSubmitError('invalid', '附件不存在、已过期，或不属于此会话草稿。请重新上传。')
        try { await access(files.path(id)) }
        catch { throw new SessionSubmitError('invalid', '附件文件不可读取，请重新上传。') }
        if (attachment.mediaType !== 'text/plain') {
          if (!model.supportsImages) throw new SessionSubmitError('invalid', '当前模型不支持图片。请更换模型或移除图片。', 'model_image_unsupported')
          try { bytes += files.image(attachment.id).data.length }
          catch { throw new SessionSubmitError('invalid', '附件图片不可读取，请重新上传。') }
          if (bytes > IMAGE_BUDGET_BYTES) throw new SessionSubmitError('invalid', '本轮图片总量超过模型请求上限，请减少图片。')
        }
        attachments.push(attachment)
      }
    }
    let references: NonNullable<ConversationMessage['references']> = []
    if (input.referenceSessionIds?.length) {
      if (!storage) throw new SessionSubmitError('invalid', '当前会话不支持引用')
      try {
        ({ references } = await prepareSessionReferences({
          sessionId: this.sessionId, sourceIds: input.referenceSessionIds, contextWindow: model.contextWindow,
          directory: this.options.referenceDirectory, read: id => storage.store.readReferenceSource(id),
          canReference: this.options.isWorkspaceRegistered,
        }))
      } catch (error) {
        if (error instanceof ReferenceInputError) throw new SessionSubmitError('invalid', error.message)
        throw error
      }
    }
    return { attachments, scope, references }
  }

  private startTitle(model: ModelInfo, text: string, fallback: string) {
    const storage = this.options.persistence!
    if (!storage.first) this.options.onTitleChanged?.()
    const titleStream = this.options.titleStream ?? (this.options.modelRegistry && this.modelStream)
    if (!titleStream || !text.trim()) return
    const controller = new AbortController()
    const pending = generateSessionTitle(this.auxiliaryStream('title', undefined, titleStream), model, text, controller.signal).then(title => {
      if (!title || title === fallback || controller.signal.aborted) return
      if (storage.store.save(storage.summary.id, { name: { value: title, expected: fallback } })) {
        this.options.onTitleChanged?.()
      }
    }).catch(() => undefined).finally(() => {
      if (this.titleRequest?.controller === controller) this.titleRequest = undefined
      this.options.onActivityChanged?.()
    })
    this.titleRequest = { controller, pending }
    this.options.onActivityChanged?.()
  }

  private findSelection(selection: ModelSelection): ModelInfo | undefined {
    if (this.options.modelRegistry) {
      if (isLegacyModelSelection(selection)) return undefined
      return this.options.modelRegistry.findModel(selection.provider, selection.modelId)
    }
    return findModel(selection.modelId, selection.provider)
  }

  private modelDirectory() {
    return this.options.discoverModels?.() ?? (this.options.modelRegistry && discoverModels(this.options.modelRegistry))
  }

  private submissionModel(selection: ModelSelection): ModelInfo {
    const model = this.options.modelRegistry
      ? this.options.modelRegistry.findModel(selection.provider, selection.modelId) : this.findSelection(selection)
    if (!model) throw new SessionSubmitError('invalid', '当前模型不可用，请重新选择', 'model_reselection_required')
    if (model.reasoningEfforts
      ? !selection.reasoningEffort || !model.reasoningEfforts.includes(selection.reasoningEffort) : selection.reasoningEffort !== undefined) {
      throw new SessionSubmitError('invalid', '所选模型的推理强度已不可用，请重新选择', 'model_reselection_required')
    }
    return model
  }

  private auxiliaryStream(purpose: Exclude<ModelRequestPurpose, 'main'>, runId?: string, upstream = this.modelStream): typeof stream {
    const save: NonNullable<ModelStreamOptions['onRequestProgress']> = request =>
      { this.options.persistence?.store.saveModelRequest(this.sessionId, { ...request, purpose, runId }) }
    return (model, context, options) => {
      const reusePrefixCache = purpose === 'compaction'
      const sessionId = reusePrefixCache ? this.sessionId : purpose + ':' + randomUUID()
      const events = upstream(model, context, {
        ...options, sessionId, ...(!reusePrefixCache && { cacheRetention: 'none' as const }),
        onRequestProgress: save,
        onRequestSettled: request => {
          try { this.options.persistence?.store.saveModelRequest(this.sessionId, { ...request, purpose, runId }) }
          catch { console.error('无法保存辅助模型调用明细') }
        },
      })
      if (!reusePrefixCache) void events.result().finally(() => cleanupSessionResources(sessionId)).catch(() => undefined)
      return events
    }
  }

  private mainRequestObservers(runId: string, stepId: string): Pick<ModelStreamOptions, 'onRequestProgress' | 'onRequestSettled'> {
    const store = this.options.persistence?.store
    if (!store) return {}
    const onRequestProgress: NonNullable<ModelStreamOptions['onRequestProgress']> = request => {
      try { store.saveModelRequest(this.sessionId, { ...request, purpose: 'main', runId, stepId }) }
      catch (error) { this.noteFailure(error, 'finish'); throw error }
    }
    return { onRequestProgress, onRequestSettled: request => {
      try {
        store.saveModelRequest(this.sessionId, { ...request, purpose: 'main', runId, stepId })
        this.modelUsageChanged = true
      } catch (error) {
        if (error instanceof SessionWriteError && this.state.running?.runId === runId) this.noteFailure(error, 'finish')
        else console.error('无法保存主模型调用明细')
      }
    } }
  }

  private settleModelStep(runId: string, stepId: string) {
    const store = this.options.persistence?.store
    if (!store) return
    try {
      if (store.settleModelStep(this.sessionId, runId, stepId)) this.modelUsageChanged = true
    } catch (error) {
      if (error instanceof SessionWriteError && this.state.running?.runId === runId) this.noteFailure(error, 'finish')
      else console.error('无法结算模型步用量')
    }
  }

  private checkModelSelection(input: SubmissionInput, selection: ModelSelection, directory?: ModelDiscovery, delegated = false, scheduled = false) {
    const storedDefault = this.options.persistence?.store.getDefaultSelection()
    const fallback = directory?.defaultSelection
    if (this.options.modelRegistry && directory) {
      const current = this.state.modelSelection ?? (delegated || scheduled ? selection
        : storedDefault && isAvailableModelSelection(storedDefault, directory.models) ? storedDefault : fallback)
      if (!current || !isAvailableModelSelection(current, directory.models)) {
        throw new SessionSubmitError('invalid', '当前模型或推理强度不可用，请重新选择', 'model_reselection_required')
      }
      if (!sameSelection(selection, current)) throw new SessionSubmitError('model_selection_changed', staleSelection)
      return
    }
    const current = this.state.modelSelection ?? (delegated ? selection : storedDefault ?? fallback)
    const legacyUnconfigured = !input.provider && !current && !directory?.models.length
    if (!legacyUnconfigured && (directory || current) && !sameSelection(selection, current)) {
      throw new SessionSubmitError('model_selection_changed', staleSelection)
    }
    if (!legacyUnconfigured && directory && !directory.models.some(item => item.provider === selection.provider && item.id === selection.modelId)) {
      throw new SessionSubmitError('invalid', '当前模型不可用，请重新选择', 'model_reselection_required')
    }
  }

  private checkPreparing(signal: AbortSignal) {
    if (this.closed || signal.aborted) throw new SessionSubmitError('closed', '服务正在关闭')
  }

  private loadContextFiles(cwd: string, model: ModelInfo, signal: AbortSignal) {
    return loadProjectContextFiles({
      cwd, globalDirectory: this.options.globalContextDirectory, signal,
      // The estimator allows four UTF-16 units per token, each using at most three UTF-8 bytes.
      maxBytes: (model.contextWindow - model.maxTokens) * 12,
    })
  }

  private extensionEntry({ content, ...extension }: ExtensionMessage): ConversationMessage {
    return { id: randomUUID(), extension, message: { role: 'user', content, timestamp: Date.now() } }
  }

  private confirmInitialSelection(selection: ModelSelection) {
    if (this.state.modelSelection) return
    this.state.modelSelection = selection
    return selection
  }

  private replay(input: SubmissionInput, selection: ModelSelection, scheduled: boolean) {
    const handled = this.handled.get(input.clientMessageId)
    if (handled) {
      if (scheduled) throw new SessionSubmitError('busy', '此提交编号已用于另一条消息')
      this.checkReplay(handled.input, input, selection)
      return structuredClone(handled.result)
    }
    const previous = this.storedRuns.get(input.clientMessageId)
    if (!previous) return
    if (Boolean(previous.scheduledRunId) !== scheduled) throw new SessionSubmitError('busy', '此提交编号已用于另一条消息')
    this.checkReplay({ ...previous, permissionMode: previous.firstPermissionMode }, input, selection)
    return submissionReceipt(previous)
  }

  private checkReplay(previous: SubmissionInput, input: SubmissionInput, selection: ModelSelection) {
    if (previous.text !== input.text || previous.mode !== input.mode || previous.permissionMode !== input.permissionMode || !sameSelection(runSelection(previous), selection)
      || !sameSubmissionSources(previous, input)) {
      throw new SessionSubmitError('busy', '此提交编号已用于另一条消息')
    }
  }

  private publicRun({ text: _text, finalText: _finalText, acceptedSeq: _acceptedSeq, firstPermissionMode: _firstPermissionMode,
    approvedPlanId: _approvedPlanId, attachmentIds: _attachmentIds, referenceSessionIds: _referenceSessionIds, mode: _mode, firstTitle: _firstTitle, ...run }: StoredRun): RunRecord {
    return run
  }

  private saveStart(input: SubmissionInput, selection: ModelSelection, id: string, kind: RunRecord['kind'],
    data: Pick<Parameters<SessionPersistence['store']['save']>[1], 'messages' | 'compaction' | 'plan' | 'attachments' | 'pending' | 'delegatedItem' | 'goal' | 'goalWork'>,
    finalText?: string, approvedPlanId?: string, title?: string, scheduled = false, goal?: GoalRun) {
    const storage = this.options.persistence
    if (!storage) return
    const { permissionMode, ...message } = input
    const summary = this.storedRuns.size === 0 ? storage.first?.() : undefined
    if (summary && title) summary.name = title
    const run: StoredRun = {
      ...message, ...(finalText !== undefined && finalText !== input.text && { finalText }), ...(summary && permissionMode !== undefined && { firstPermissionMode: permissionMode }),
      ...(summary && title && { firstTitle: title }),
      ...(scheduled && { scheduledRunId: input.clientMessageId }),
      ...(approvedPlanId && { approvedPlanId }), ...(goal && { goal }), ...selection, id, kind, sessionId: storage.summary.id, status: 'running', startedAt: Date.now(), acceptedSeq: this.state.seq + 1,
    }
    this.save({ ...data, run, summary, ...(summary && { permissionMode: this.state.permissionMode }),
      ...(!summary && title && { name: { value: title, expected: storage.summary.name } }),
      ...(scheduled && { scheduledSubmission: { sessionId: run.sessionId, workspaceId: storage.summary.workspaceId,
        text: input.text, modelSelection: selection, permissionMode: this.state.permissionMode } }),
      modelSelection: this.state.modelSelection ? undefined : selection })
    if (summary) Object.assign(storage.summary, summary)
    else if (title) storage.summary.name = title
    return run
  }

  private save(data: Parameters<SessionPersistence['store']['save']>[1], beforeMessageId?: string) {
    const storage = this.options.persistence
    if (!storage) return
    const previous = this.latestCompaction()
    const compaction = data.compaction?.status === 'success' ? data.compaction : previous
    const contextChanged = compaction?.id !== previous?.id
    const model = this.model
    let contextMeterState: ContextMeterState | null | undefined
    if (contextChanged || data.messages?.length) {
      contextMeterState = null
      if (model) {
        const history = this.historyMessages()
        const activationIndex = data.mcpActivation ? history.findIndex(entry => entry.id === data.mcpActivation!.id) : -1
        if (activationIndex >= 0) history.splice(activationIndex, 1)
        const before = beforeMessageId ? history.findIndex(entry => entry.id === beforeMessageId) : -1
        if (data.messages) history.splice(before < 0 ? history.length : before, 0, ...data.messages)
        if (data.mcpActivation) history.push(data.mcpActivation)
        contextMeterState = {
          selection: defaultSelection(model), compactionId: compaction?.id, lastMessageId: history.at(-1)?.id,
          ...this.measureContext(this.contextFromHistory(history, compaction), model, contextChanged),
        }
      }
    }
    storage.store.save(storage.summary.id, { runId: data.run?.id ?? this.state.running?.runId, contextMeterState, ...data })
    if (data.run) this.storedRuns.set(data.run.clientMessageId, data.run)
    for (const message of data.messages ?? []) this.savedMessages.add(message.id)
    if (data.mcpActivation) this.savedMessages.add(data.mcpActivation.id)
  }

  private noteFailure(error: unknown, stage: SaveFailure['stage'], toolCall?: SaveFailure['toolCall']) {
    if (!(error instanceof SessionWriteError)) throw error
    const runId = this.state.running!.runId
    this.failure ??= { runId, stage, reason: error.reason, ...(toolCall && { toolCall }) }
    this.sample = this.gateSample = undefined
  }

  private historyMessages() {
    return this.options.persistence ? this.state.messages.filter(entry => this.savedMessages.has(entry.id)) : this.state.messages
  }

  private latestCompaction() {
    return [...this.state.compactions].reverse().find((record): record is Extract<CompactionRecord, { status: 'success' }> => record.status === 'success')
  }

  private async loadMemorySettings() {
    const current = await this.options.memory?.settings().catch(() => undefined)
    this.memoryEnabled = current?.enabled ?? false
    return current
  }

  private hiddenMemoryPath(enabled = this.memoryEnabled) {
    const store = this.options.memory?.store
    return store && !enabled ? (path: string) => store.isManagedPath(resolve(this.cwd ?? '', path)) : undefined
  }

  private async readMemorySession(memory: MemoryStore, project: MemoryProject, id: string) {
    const persistence = this.options.persistence
    const summary = persistence?.store.readSessionSummary(id)
    if (!persistence || !summary || summary.subagent?.parentSessionId !== undefined && summary.id !== this.sessionId
      && summary.subagent.parentSessionId !== (persistence.summary.subagent?.parentSessionId ?? this.sessionId)) return
    if (summary.workspaceId !== persistence.summary.workspaceId) {
      const directory = await this.options.resolveWorkspaceDirectory?.(summary.workspaceId).catch(() => undefined)
      if (!directory) return
      const sourceProject = await memory.resolveProject(directory).catch(() => undefined)
      if (sourceProject?.projectId !== project.projectId) return
    }
    return persistence.store.loadSession(id)?.messages
  }

  private context(compaction = this.latestCompaction(), extra: ConversationMessage[] = []): ModelContext {
    return this.contextFromHistory([...this.historyMessages(), ...extra], compaction)
  }

  private contextFromHistory(history: ConversationMessage[], compaction: ReturnType<typeof this.latestCompaction>): ModelContext {
    const hiddenPath = this.hiddenMemoryPath()
    const running = this.state.running
    const activeApproval = Boolean(compaction && running?.kind === 'task' && this.goalRun(running.runId)?.approvedPlanId)
    const messages = (retainBoundary = false) => buildModelHistory(history, compaction, !!this.options.persistence,
      this.options.attachments, hiddenPath, this.state.nestedToolCalls, retainBoundary, activeApproval)
    const context: ModelContext = {
      ...this.configuration, messages: messages(),
      ...(running?.kind === 'task' && {
        currentUserMessageId: running.runId,
        currentTurnUserMessageIds: [running.runId, ...history.flatMap(entry =>
          entry.runId === running.runId && entry.message.role === 'user' ? [entry.id] : [])],
      }),
      omittedToolImageResults: this.omittedToolImageResults,
    }
    const model = this.model
    if (model && compaction && !replayableCompaction(compaction, hiddenPath)
      && this.estimate(context, model) + model.maxTokens > model.contextWindow) context.messages = messages(true)
    return context
  }

  private estimate(context: ModelContext, model = this.model) {
    return estimateTotal(estimateContextTokens(context, model))
  }

  private configKey() { return this.configurationKeyBeforeMemory ?? JSON.stringify([this.memoryEnabled, this.configuration]) }
  private modelKey(model: ModelInfo) { return JSON.stringify([model.provider, model.id, model.defaultReasoningEffort]) }

  private pressure(context: ModelContext, model: ModelInfo) {
    const estimate = this.estimate(context), sample = this.gateSample
    return this.matchesUsagePrefix(context, model, sample) && sample.configFingerprint === fingerprint(this.configKey())
      ? Math.max(0, sample.input + estimate - sample.estimate) : estimate
  }

  private matchesUsagePrefix(context: ModelContext, model: ModelInfo, sample?: UsageSample): sample is UsageSample {
    return !!sample && sample.key === this.modelKey(model) && sample.messageCount <= context.messages.length
      && fingerprint(context.messages.slice(0, sample.messageCount)) === sample.messagesFingerprint
  }

  private usageAnchor(context: ModelContext, input: number, estimate: number): UsageAnchor {
    return { input, estimate, configFingerprint: fingerprint(this.configKey()),
      messageCount: context.messages.length, messagesFingerprint: fingerprint(context.messages) }
  }

  private rememberMeterHeader(model: ModelInfo, { systemTokens, toolsTokens }: ContextEstimate) {
    this.meterHeader = { key: this.modelKey(model), systemTokens, toolsTokens }
  }

  private compactionTriggerTokens(model: ModelInfo): number {
    const inputBudget = Math.max(1, model.contextWindow - model.maxTokens)
    const margin = Math.min(16_384, Math.floor(inputBudget / 8))
    const defaultTrigger = Math.min(Math.floor(model.contextWindow * 0.8), inputBudget - margin)
    return Math.max(1, Math.min(this.options.compaction?.triggerTokens ?? Infinity, defaultTrigger))
  }

  private measureContext(context: ModelContext, model: ModelInfo, compacted = false): Pick<ContextMeterState, 'usage' | 'anchor'> {
    const breakdown = estimateContextTokens(context, model)
    // Admission assembles a provisional prompt and tool list. Keep the last complete header until a main request settles.
    const header = this.meterHeader
    if (header?.key === this.modelKey(model) && !context.messages.some(message => message.role === 'system' && message.snapshot)) {
      breakdown.systemTokens = header.systemTokens
      breakdown.toolsTokens = header.toolsTokens
    }
    const estimate = estimateTotal(breakdown)
    const compactionTriggerTokens = this.compactionTriggerTokens(model)
    const sample = this.sample
    if (compacted || !this.matchesUsagePrefix(context, model, sample)) return {
      usage: { tokens: estimate, contextWindow: model.contextWindow, compactionTriggerTokens, breakdown },
    }
    const { key: _key, estimated, ...anchor } = sample
    return { usage: { tokens: Math.max(0, anchor.input + estimate - anchor.estimate), contextWindow: model.contextWindow, compactionTriggerTokens, breakdown },
      ...(!estimated && { anchor }) }
  }

  private meterModel() {
    const selection = this.state.modelSelection
    if (!selection || this.model && sameSelection(defaultSelection(this.model), selection)) return this.model
    const model = this.findSelection(selection)
    if (model) model.defaultReasoningEffort = selection.reasoningEffort
    return model
  }

  private restoreContextUsage(saved?: ContextMeterState) {
    this.state.contextUsage = null
    const model = this.meterModel()
    const lastMessageId = this.historyMessages().at(-1)?.id
    if (!model || !lastMessageId) return
    const compactionTriggerTokens = this.compactionTriggerTokens(model)
    if (saved && sameSelection(saved.selection, this.state.modelSelection)
      && saved.lastMessageId === lastMessageId && saved.compactionId === this.latestCompaction()?.id) {
      this.state.contextUsage = { ...saved.usage, contextWindow: model.contextWindow, compactionTriggerTokens }
      this.rememberMeterHeader(model, saved.usage.breakdown)
      const key = this.modelKey(model)
      if (saved.anchor) {
        // Request preparation applies the current memory policy before checking the saved prefix.
        this.sample = { ...saved.anchor, key }
      } else {
        // Older complete snapshots can still carry an estimate forward until the next model report.
        this.sample = { ...this.usageAnchor(this.context(), saved.usage.tokens, estimateTotal(saved.usage.breakdown)), key, estimated: true }
      }
      return
    }
    const context = this.context()
    if (context.messages.some(message => message.role === 'system' && message.snapshot)) {
      this.state.contextUsage = this.measureContext(context, model).usage
      return
    }
    // Older sessions can recover the effective messages, but have no saved prompt or tool estimates.
    const { messageTokens } = estimateContextTokens({ messages: context.messages }, model)
    this.state.contextUsage = { tokens: messageTokens, contextWindow: model.contextWindow, compactionTriggerTokens, breakdown: { messageTokens } }
  }

  private refreshUsage() {
    if (!this.model) return
    const selection = this.state.modelSelection
    if (selection && !sameSelection(defaultSelection(this.model), selection)) this.restoreContextUsage()
    else this.state.contextUsage = this.measureContext(this.context(), this.model).usage
  }

  private newCompaction(trigger: CompactionRecord['trigger'], clientMessageId?: string): CompactionRecord {
    const record: CompactionRecord = { id: randomUUID(), trigger, status: 'running', startedAt: Date.now(), ...(clientMessageId && { clientMessageId }) }
    return record
  }

  private providerHooks(ctx: () => ExtensionContext, model: ModelInfo, runId: string) {
    const runtime = this.runtime
    if (!runtime) return
    const options: Pick<ModelStreamOptions, 'onProviderResponse' | 'onProviderStreamEvent'> = {}
    if (runtime.has('after_provider_response')) options.onProviderResponse = response => runtime.emit('after_provider_response', response, ctx(), runId)
    if (runtime.has('provider_stream_event')) options.onProviderStreamEvent = data => runtime.emit('provider_stream_event',
      { provider: model.provider, api: model.api, model: model.id, data }, ctx(), runId)
    return options
  }

  private async compact(model: ModelInfo, reasoningEffort: ReasoningEffort | undefined, trigger: CompactionRecord['trigger'], running: NonNullable<RunningState>, signal: AbortSignal, initial?: CompactionRecord,
    requestContext = (compaction?: Extract<CompactionRecord, { status: 'success' }>) => this.context(compaction)) {
    const record = initial ?? this.newCompaction(trigger)
    const working: NonNullable<RunningState> = { ...running, phase: 'compaction' }
    this.state.running = working
    if (!initial) {
      try { this.save({ compaction: record }) }
      catch (error) { this.noteFailure(error, 'compaction'); throw error }
      this.state.compactions.push(record)
      this.publish({ type: 'compaction', record, running: working })
    }
    const runtime = this.runtime
    const ctx = () => this.extensionContext(this.cwd ?? '', model, signal)
    const boundary = { reason: trigger === 'auto' ? 'threshold' as const : trigger, fromExtension: false as const, willRetry: trigger === 'overflow' }
    let final: CompactionRecord
    let summaryUsage: AssistantMessage['usage']
    try {
      signal.throwIfAborted()
      const hiddenPath = this.hiddenMemoryPath()
      const history = this.historyMessages()
      const latest = this.latestCompaction()
      const baseContext = requestContext()
      const activeApproval = Boolean(latest && running.kind === 'task' && this.goalRun(running.runId)?.approvedPlanId)
      const prepare = (retainBoundary = false) => prepareCompaction(history, latest, this.options.compaction?.keepRecentTokens ?? 20_000,
        Boolean(this.configuration.tools?.length), !!this.options.persistence, model, this.options.attachments, hiddenPath, this.state.nestedToolCalls, retainBoundary, activeApproval)
      let preparation = prepare()
      if (preparation.status === 'ready' && latest && !replayableCompaction(latest, hiddenPath)
        && this.estimate(createSummaryContext(preparation, baseContext), model) + model.maxTokens > model.contextWindow) preparation = prepare(true)
      if (preparation.status === 'skipped') {
        final = { ...record, status: 'skipped', finishedAt: Date.now(), reason: preparation.reason === 'already_compacted' ? '刚压缩完成，尚无新内容。' : '没有可压缩的较早内容。' }
      } else {
        const context = createSummaryContext(preparation, baseContext)
        if (this.estimate(context, model) + model.maxTokens > model.contextWindow) throw new Error('摘要请求预计超出模型容量。')
        let terminal: AssistantMessage | undefined
        try {
          for await (const event of this.auxiliaryStream('compaction', running.runId)(model, context, { signal, reasoningEffort, ...this.providerHooks(ctx, model, running.runId) })) {
            if (event.type === 'done' || event.type === 'error') { terminal = structuredClone(event.type === 'done' ? event.message : event.error); break }
          }
        } catch (error) { if (!terminal) throw error }
        summaryUsage = terminal?.usage
        signal.throwIfAborted()
        if (terminal?.errorCode === 'context_overflow') throw new Error('模型服务报告摘要请求超出容量。')
        if (!terminal || terminal.stopReason !== 'stop' || terminal.content.some(block => block.type === 'toolCall')) throw new Error('摘要生成未完整完成，保留原上下文。')
        const summary = terminal.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n').trim()
        if (!summary) throw new Error('摘要为空，保留原上下文。')
        const candidate: Extract<CompactionRecord, { status: 'success' }> = {
          ...record, status: 'success', finishedAt: Date.now(), summary,
          firstKeptMessageId: preparation.firstKeptMessageId, contextLastMessageId: preparation.contextLastMessageId,
          estimatedBefore: this.estimate(requestContext(), model), estimatedAfter: 0,
          ...(hiddenPath && { memoryExcluded: true }),
          ...(summaryUsage && { summaryUsage }),
          ...(preparation.fileOperations && { fileOperations: preparation.fileOperations }),
        }
        candidate.estimatedAfter = this.estimate(requestContext(candidate), model)
        if (candidate.estimatedAfter >= candidate.estimatedBefore) throw new Error('摘要未有效缩短输入，保留原上下文。')
        if (candidate.estimatedAfter + model.maxTokens > model.contextWindow) throw new Error('压缩后仍预计超出模型容量，保留原上下文。')
        signal.throwIfAborted()
        final = candidate
      }
    } catch (error) {
      final = { ...record, status: signal.aborted ? 'aborted' : 'failed', finishedAt: Date.now(),
        reason: signal.aborted ? '本次压缩已停止。' : error instanceof Error && ['摘要请求预计超出模型容量。', '模型服务报告摘要请求超出容量。', '摘要生成未完整完成，保留原上下文。', '摘要为空，保留原上下文。', '摘要未有效缩短输入，保留原上下文。', '压缩后仍预计超出模型容量，保留原上下文。'].includes(error.message) ? error.message : '摘要生成失败，保留原上下文。',
        ...(summaryUsage && { summaryUsage }),
      }
    }
    const index = this.state.compactions.findIndex(item => item.id === record.id)
    const manualRun = record.clientMessageId ? this.storedRuns.get(record.clientMessageId) : undefined
    const status = final.status === 'success' || final.status === 'skipped' ? 'completed' : final.status === 'aborted' ? 'aborted' : 'failed'
    const run = manualRun && this.endedRun(manualRun, status)
    try { this.save({ compaction: final, run }) }
    catch (error) {
      this.noteFailure(error, 'compaction')
      const failed: CompactionRecord = { ...record, status: 'failed', finishedAt: Date.now(), reason: '压缩记录未保存，保留上一次有效上下文。' }
      this.state.compactions[index] = failed
      this.publish({ type: 'compaction', record: failed, running: working })
      if (runtime?.has('session_compact_failed')) await runtime.emit('session_compact_failed',
        { ...boundary, aborted: signal.aborted, ...(!signal.aborted && { errorMessage: failed.reason }) }, ctx(), running.runId)
      throw error
    }
    if (final.status === 'success') {
      this.sample = this.gateSample = undefined
      if (this.meterHeader?.key !== this.modelKey(model)) this.rememberMeterHeader(model, estimateContextTokens(this.context(final), model))
    }
    this.state.compactions[index] = final
    this.publish({ type: 'compaction', record: final, running: working }, run && this.publicRun(run))
    if (final.status === 'success' && runtime?.has('session_compact')) {
      await runtime.emit('session_compact', { ...boundary, compactionEntry: final }, ctx(), running.runId)
    } else if ((final.status === 'failed' || final.status === 'aborted') && runtime?.has('session_compact_failed')) {
      await runtime.emit('session_compact_failed', { ...boundary, aborted: final.status === 'aborted',
        ...(final.status === 'failed' && { errorMessage: final.reason }) }, ctx(), running.runId)
    }
    return final.status === 'success'
  }

  private endedRun(run: StoredRun, status: RunRecord['status']): StoredRun {
    return { ...run, status, finishedAt: Date.now() }
  }

  private async finish(signal: AbortSignal, status: RunRecord['status'], entry?: ConversationMessage,
    compaction?: Extract<CompactionRecord, { status: 'success' }>, assistantMessageId?: string, delegated?: DelegatedInput) {
    if (this.controller?.signal !== signal) return
    if (this.state.running?.kind === 'task' && signal.aborted) status = 'aborted'
    const savedReply = !entry && assistantMessageId && this.savedMessages.has(assistantMessageId)
      ? this.state.messages.find(message => message.id === assistantMessageId) : undefined
    let plan = status === 'completed' && !this.failure && this.state.plan?.state === 'planning'
      ? extractPlan(entry ?? savedReply) : undefined
    const current = this.state.runs?.find(run => run.id === this.state.running?.runId)
    const stored = current && this.storedRuns.get(current.clientMessageId)
    let run = stored
    if (stored?.status === 'running') {
      const goalWork = this.goalWork
      const roundGoal = goalWork?.kind === 'running' && goalWork.sourceRunId === stored.id
        && this.matchesGoalWork(goalWork) ? this.goal : undefined
      const interrupted = roundGoal && this.queueFrozen && status === 'aborted'
      run = this.endedRun(stored, interrupted ? 'interrupted' : this.failure ? 'failed' : status)
      const countedGoal = roundGoal && run.status === 'completed' ? { ...roundGoal, turnsUsed: roundGoal.turnsUsed + 1 } : undefined
      const settledWork: GoalWork | null | undefined = countedGoal ? {
        id: randomUUID(), goalId: countedGoal.id, goalRevision: countedGoal.revision, kind: 'judge', sourceRunId: run.id,
      } : interrupted ? this.goalRecovery(goalWork!, run) : roundGoal ? null : undefined
      const followup = entry && this.followup(compaction, entry)
      const unclaimed = this.pendingSteering().flatMap<PendingSubmission>(item => {
        if (item.targetRunId !== stored.id) return []
        if (item.agentSource?.kind === 'steer') return [{ ...item, status: 'undelivered' as const }]
        if (status === 'aborted' && item.agentSource?.kind === 'report') return [{ ...item, waitForUser: true as const }]
        return []
      })
      const planEnded: ConversationMessage | undefined = stored.approvedPlanId
        && foldSystemHistory(this.historyMessages().map(({ message }) => message))?.sections?.plan === approvedPlanInstruction
        ? { id: randomUUID(), runId: stored.id, message: { role: 'system', content: '', timestamp: Date.now(), sections: { plan: planExecutionEnded } } }
        : undefined
      const data = { run, messages: [entry, planEnded].flatMap(message => message ? [message] : []), compaction: followup, plan, pending: unclaimed,
        goal: countedGoal, goalWork: settledWork,
        ...(delegated && { delegatedItem: { id: delegated.id, index: delegated.index, item: {
          status: run.status, sessionId: this.sessionId, runId: run.id,
          ...delegatedOutcome(entry ?? savedReply),
        } } }) }

      const plainAnswer = entry?.message.role === 'assistant' && ['stop', 'length'].includes(entry.message.stopReason)
        && entry.message.content.some(block => block.type === 'text' && block.text.length > 0)
      try {
        try { this.save(data) }
        catch (error) {
          if (!plainAnswer || !(error instanceof SessionWriteError) || error.reason === 'unconfirmed') throw error
          this.save(data)
        }
        if (planEnded) this.state.messages.push(planEnded)
        if (countedGoal) this.goal = countedGoal
        if (settledWork !== undefined) this.goalWork = settledWork ?? undefined
        if (followup) this.applyFollowup(followup)
        for (const item of unclaimed) this.pending.set(item.input.clientMessageId, item)
        if (unclaimed.length) this.publishInteraction()
      } catch (error) {
        this.noteFailure(error, plainAnswer ? 'answer' : 'finish')
        run = this.endedRun(stored, 'failed')
        if ((stored.scheduledRunId || delegated || stored.goal) && error instanceof SessionWriteError && error.reason !== 'unconfirmed') {
          // Record failure even when saving the terminal answer failed.
          try {
            this.save({ run, ...(roundGoal && { goalWork: null }), ...(delegated && {
              delegatedItem: { id: delegated.id, index: delegated.index, item: {
                sessionId: this.sessionId, runId: stored.id, status: 'failed', error: 'Could not save the subtask result.',
              } },
            }) })
            if (roundGoal) this.goalWork = undefined
          } catch { /* The original save failure remains visible in the session. */ }
        }
        plan = undefined
      }
    }
    this.settling = true
    if (this.runtime?.has('agent_settled') && this.state.running?.kind === 'task') {
      await this.runtime.emit('agent_settled', { aborted: status === 'aborted' || signal.aborted },
        this.extensionContext(this.cwd ?? '', this.model, signal), this.state.running.runId)
    }
    for (const [id, waiter] of this.questionWaiters) {
      waiter.settle('aborted')
      waiter.confirm(false)
      this.questions.set(id, { ...waiter.batch, status: 'aborted' })
      this.questionWaiters.delete(id)
      this.publishInteraction()
    }
    this.controller = undefined
    this.task = undefined
    this.settling = false
    this.planningStep = false
    this.delegatedReadOnly = false
    this.state.running = null
    // An explicit exit may have arrived while the settled extension ran.
    if (this.state.plan?.state !== 'planning') plan = undefined
    if (plan) this.state.plan = plan
    this.publish({ type: 'task', running: null }, run && this.publicRun(run), this.failure)
    if (plan) this.publish({ type: 'plan', plan })
    if (run?.goal) this.publishGoal()
    this.failure = undefined
    const scheduledRunId = run?.scheduledRunId
    const pending = this.queued().length || this.pendingSteering().length
    const resume = this.resumeAfterAbort && status === 'aborted'
    this.resumeAfterAbort = false
    if (pending && !this.closed) {
      if ((run?.status ?? status) !== 'completed') {
        this.queuePaused = status === 'aborted' ? '任务已中止。发送新消息后继续。' : '任务未完成。发送新消息后继续。'
        this.publishInteraction()
      }
    }
    if (!this.groupStopping) void this.drainQueue(resume)
    if (scheduledRunId && this.options.onScheduledRunFinished) {
      void Promise.resolve().then(() => this.options.onScheduledRunFinished?.(scheduledRunId)).catch(() => undefined)
    }
  }

  private followup(compaction: Extract<CompactionRecord, { status: 'success' }> | undefined, entry: ConversationMessage) {
    return compaction && compaction.followupMessageId === undefined
      && entry.message.role === 'assistant' && entry.message.usage?.input !== undefined
      ? { ...compaction, followupMessageId: entry.id } : undefined
  }

  private applyFollowup(compaction: Extract<CompactionRecord, { status: 'success' }>) {
    const index = this.state.compactions.findIndex(record => record.id === compaction.id)
    this.state.compactions[index] = compaction
    this.publish({ type: 'compaction', record: compaction, running: this.state.running })
  }

  private publish(change: ConversationUpdate['change'], run?: RunRecord, saveFailure?: SaveFailure, modelSelection?: ModelSelection) {
    if (run) this.state.runs = [...(this.state.runs ?? []).filter(item => item.id !== run.id), run]
    if (saveFailure) this.state.saveFailures = [...this.state.saveFailures ?? [], saveFailure]
    const refresh = change.type !== 'nested-tool' && change.type !== 'notice' && change.type !== 'subagents' && (change.type !== 'model' || change.event.type === 'done' || change.event.type === 'error' || change.event.type === 'replace')
    if (refresh) this.refreshUsage()
    const modelUsage = this.modelUsageChanged ? this.refreshModelUsage() : undefined
    const update: ConversationUpdate = { seq: ++this.state.seq, change, ...(modelSelection && { modelSelection }), ...(run && { run }), ...(saveFailure && { saveFailure }),
      ...(refresh && { contextUsage: structuredClone(this.state.contextUsage) }),
      ...(modelUsage && { modelUsage }) }
    this.modelUsageChanged = false
    for (const listener of this.listeners) listener(structuredClone(update))
    if (this.options.onSessionActivityChanged && !this.options.persistence?.summary.subagent) {
      const activity = this.listActivityState
      if (activity !== this.lastPublishedActivity || change.type === 'accepted'
        || change.type === 'task' && (!change.running || change.message?.message.role === 'user')) {
        this.lastPublishedActivity = activity
        this.options.onSessionActivityChanged()
      }
    }
    if (change.type === 'accepted' || change.type === 'compaction' || change.type === 'goal'
      || change.type === 'interaction' || change.type === 'task' && !change.running) this.options.onActivityChanged?.()
  }

  private refreshModelUsage() {
    try { return this.state.modelUsage = this.options.persistence?.store.readModelUsage(this.sessionId) }
    catch { /* Keep the previous snapshot when only the meter is unavailable. */ }
  }

  private updateTask(running: RunningState, message?: ConversationMessage, messageIndex = this.state.messages.length) {
    this.state.running = running
    const visibleIndex = message ? this.state.messages.slice(0, messageIndex).filter(visibleConversationMessage).length : 0
    if (message) this.state.messages.splice(messageIndex, 0, message)
    this.publish(message ? { type: 'task', running, message, messageIndex: visibleIndex } : { type: 'task', running })
  }

  private async runTask(model: ModelInfo, reasoningEffort: ReasoningEffort | undefined, running: Extract<RunningState, { kind: 'task' }>, cwd: string, tools: CodingTool[], skills: readonly SkillSummary[], signal: AbortSignal, user: ConversationMessage, systemPrompt: string | undefined, scheduled: boolean, delegated?: DelegatedInput, goal?: GoalRecord) {
    this.delegatedReadOnly = Boolean(delegated?.readOnly)
    let messageId = running.assistantMessageId
    let stepId = messageId
    let repeatStep = false
    let advanceRound = false
    let recovered = false
    let attemptedInput: string | undefined
    let attemptedStep: string | undefined
    let usedCompaction: ReturnType<typeof this.latestCompaction>
    let activeTools: typeof running.activeTools = []
    let terminalEntry: ConversationMessage | undefined
    let savedToolResult: ConversationMessage | undefined
    let latestTodos: ConversationMessage['todoList']
    let todoCheck: { reply: AssistantMessage; messageId: string; reminder: ModelContext['messages'][number] } | undefined
    let reminded = false
    let checkingTodo = false
    let stagedSteering: Awaited<ReturnType<AgentSession['prepareSteering']>> = []
    let stagedSystem: ConversationMessage | undefined
    let stagedMode: ConversationMessage | undefined
    const pendingMcpLoads: (McpToolIdentity & { resultMessageId: string })[] = []
    let savedActivation: (ConversationMessage & { message: Extract<ModelContext['messages'][number], { role: 'system' }> }) | undefined
    let status: RunRecord['status'] = 'failed'

    const runtime = this.runtime
    this.cwd = cwd
    const ctx = (toolSignal = signal) => this.extensionContext(cwd, model, toolSignal)
    const runId = running.runId
    if (!scheduled && this.options.persistence && !this.options.persistence.summary.subagent && this.options.questionWait) tools = [...tools, createUserQuestionTool((input, context) =>
      this.waitForQuestion(input, runId, messageId, context.toolCallId, context.signal))]
    const memoryStore = this.options.memory?.store
    let memorySettings: MemorySettings | undefined
    let memoryProject: MemoryProject | undefined
    let projectMemory: ProjectMemory | undefined
    let personalMemory: UserMemory | undefined
    let memoryTool: CodingTool | undefined
    let memorySourceTool: CodingTool | undefined
    const canWriteMemory = () => this.memoryEnabled && !this.toolDenial(MEMORY_TOOL_NAME, {}, Boolean(this.state.plan), false)
    let roundTools = tools
    const memoryReadAccess = () => ({ enabled: this.memoryEnabled, project: memoryProject })
    const turnTools = tools.map(tool => {
      if (tool.name === 'read' && memoryStore) return protectMemoryRead(tool, cwd, memoryStore, memoryReadAccess)
      if (memoryStore && tool.withPresentProtection) return tool.withPresentProtection(memoryStore.root)
      return tool.withEditPreview?.(async (target, actual, signal) => {
        // A preview has no separate read call for extensions to review.
        if (!roundTools.some(candidate => candidate.name === 'read') || this.toolDenial('read', {}, Boolean(this.state.plan), false)
          || runtime?.has('tool_call') || runtime?.has('tool_result')) return false
        // An edit preview can be replayed from history after memory is disabled, including inside Code Mode output.
        if (memoryStore?.isManagedPath(target) || memoryStore?.isManagedPath(actual)) return false
        return !signal.aborted
      }) ?? tool
    })
    const mcp = this.options.mcp
    const discover = mcp && ((bindings: readonly CodingTool[]) => {
      const policy = this.effectiveToolPolicy(Boolean(this.state.plan))
      if (policy.readOnly || policy.planning || policy.unconfirmed) return []
      const servers = new Map(mcp.listDiscoveryServers().map(server => [server.id, server]))
      return bindings.flatMap(({ mcpBinding: binding }) => binding && mcp.isCurrentTool(binding)
        ? [{ binding, namespace: servers.get(binding.serverId) }] : [])
    })
    const available = [...turnTools, createCodeModeTool(discover)]
    let roundPlanning = this.effectiveToolPolicy(Boolean(this.state.plan) || Boolean(delegated?.planning)).planning
    let roundReadOnly = false
    let sections: Record<string, string> = {}
    const savedSystems = () => foldSystemHistory(this.historyMessages().map(({ message }) => message))
    const configure = (files: ProjectContextFile[], memoryTools: CodingTool[] = []) => {
      const policy = this.effectiveToolPolicy(Boolean(this.state.plan) || Boolean(delegated?.planning))
      roundPlanning = policy.planning
      roundReadOnly = policy.readOnly
      const previous = savedSystems()
      const offered = this.availableTools([...available, ...memoryTools], roundPlanning, scheduled)
      sections = systemPrompt === undefined
        ? buildSystemSections(cwd, offered.local, this.options.documentationRoot, files, skills, this.options.skillHome, offered.servers)
        : { custom: systemPrompt }
      const agent = this.agentPrompt(offered.local)
      if (agent && systemPrompt === undefined) sections.agent = agent
      if (roundReadOnly) sections.permission = readOnlyInstruction
      else if (previous?.sections?.permission) sections.permission = normalPermissionInstruction
      roundTools = this.configure(cwd, offered, files, skills, sections).map(tool =>
        roundPlanning && tool.executeInPlan ? { ...tool, execute: tool.executeInPlan } : tool)
      const previousPlan = previous?.sections?.plan
      if (roundPlanning) {
        sections.plan = planInstruction
        if (previous && (!roundReadOnly || previous.sections?.permission === readOnlyInstruction)) {
          const present = this.configuration.tools?.find(tool => tool.name === PRESENT_TOOL)
          const previousTools = previous.toolsAdded?.filter(tool => present || tool.name !== PRESENT_TOOL)
          this.configuration.tools = present && !previousTools?.some(tool => tool.name === PRESENT_TOOL)
            ? [...previousTools ?? [], present] : previousTools
          for (const name of ['tools', 'edit', 'write', 'mcp']) {
            const value = previous.sections?.[name]
            if (value) sections[name] = value
            else delete sections[name]
          }
        }
      } else if (this.goalRun(runId)?.approvedPlanId) {
        sections.plan = approvedPlanInstruction
      } else if (previousPlan === approvedPlanInstruction) {
        sections.plan = planExecutionEnded
      } else if (previousPlan?.startsWith('Plan mode is active.')) {
        sections.plan = 'Plan mode ended. Leaving plan mode does not approve a plan.'
      } else if (previousPlan) sections.plan = previousPlan
      const currentGoal = this.goal ?? goal
      if (currentGoal) sections.goal = currentGoal.status === 'active'
        ? 'Active goal (user supplied): ' + JSON.stringify(currentGoal.objective)
          + '\nMake verifiable progress. Report results, remaining work, and blockers. Follow the user’s current scope.'
        : 'The ongoing goal is ' + currentGoal.status + '. Do not automatically continue it.'
      if (currentGoal?.status === 'active' && user.goalContinuation && typeof user.message.content === 'string') {
        const guidance = memoryStore && !this.memoryEnabled && !user.memoryExcluded
          ? 'Verify progress against the conversation and workspace before continuing.' : user.message.content
        sections.goalRound = 'Goal work (revision ' + (this.goalRun(runId)?.goal?.revision ?? currentGoal.revision)
          + ') for ' + JSON.stringify(currentGoal.objective) + '.\n' + guidance
      }
      this.configuration.systemPrompt = Object.values(sections).join('\n\n')
    }
    const projectRound = (context: ModelContext, timestamp = Date.now()) => {
      const previous = savedSystems()
      const { plan, goal: goalSection, goalRound, ...openingSections } = sections
      const change = systemChange(previous, sections, context.tools ?? [], roundReadOnly, timestamp)
      const updates = !change ? [] : change.snapshot && (plan || goalSection || goalRound) ? [
        { ...change, sections: openingSections },
        systemChange({ ...change, sections: openingSections }, sections, context.tools ?? [], roundReadOnly, timestamp)!,
      ] : [change]
      const messages = projectSystemHistory([...context.messages, ...updates])
      const effective = foldSystemHistory(messages)
      return { context: { ...context, messages, tools: effective?.toolsAdded ?? context.tools }, updates }
    }
    const modelPhase = () => {
      this.planningStep = false
      savedActivation = undefined
      this.steeringBoundaryClosed = false
      this.updateTask({ ...running, assistantMessageId: messageId, phase: 'model', activeTools: [] })
    }
    const currentTask = () => ({ ...running, assistantMessageId: messageId, phase: 'tools' as const, activeTools })
    const withinBudget = (context: ModelContext) => this.pressure(projectRound(context).context, model) + model.maxTokens <= model.contextWindow
    const withTodoReminder = (context: ModelContext) => todoCheck
      ? { ...context, messages: [...context.messages, todoCheck.reminder] } : context
    const projectedCompaction = (compaction?: Extract<CompactionRecord, { status: 'success' }>) =>
      withTodoReminder(projectRound(this.context(compaction, stagedSteering.map(({ entry }) => entry))).context)
    const inputBudget = model.contextWindow - model.maxTokens
    const trigger = this.compactionTriggerTokens(model)
    const autoCandidate = (source: ModelContext, projected: ModelContext) => {
      if (attemptedStep === stepId || this.pressure(projected, model) < trigger) return
      const fingerprint = JSON.stringify(source.messages)
      if (attemptedInput !== fingerprint) return fingerprint
    }
    const compactRound = async (fingerprint: string, assembled: ModelContext) => {
      attemptedInput = fingerprint
      attemptedStep = stepId
      const compacted = await this.compact(model, reasoningEffort, 'auto', { ...running, assistantMessageId: messageId }, signal, undefined,
        compaction => compaction ? projectedCompaction(compaction) : assembled)
      signal.throwIfAborted()
      modelPhase()
      return compacted
    }
    const prepareContext: AgentRunInput['prepareContext'] = async () => {
      if (advanceRound) {
        advanceRound = false
        messageId = randomUUID()
        if (!repeatStep) stepId = messageId
        repeatStep = false
        activeTools = []
        modelPhase()
      }
      const summary = this.options.persistence?.summary
      const subagents = this.options.subagents?.()
      if (subagents && summary && !summary.subagent) this.roleCatalog = await subagents.roleCatalog(summary.workspaceId)
      let files: ProjectContextFile[]
      try {
        files = await this.loadContextFiles(cwd, model, signal)
      } catch (error) {
        if (error instanceof ProjectContextOverflow) return { error: error.message }
        throw error
      }
      signal.throwIfAborted()
      this.projectContext = { cwd, files }
      configure(files)
      if (this.estimate({ ...this.configuration, messages: [] }) > inputBudget) {
        return { error: files.length ? new ProjectContextOverflow().message : '系统提示和工具定义超出当前模型容量，请切换模型。' }
      }
      if (!scheduled && this.steeringForRun(runId).length) {
        stagedSteering = await this.prepareSteering(model, runId, signal)
        if (stagedSteering.length) todoCheck = undefined
      }
      const staged = stagedSteering.map(({ entry }) => entry)
      const context = this.context(undefined, staged)
      if (memoryStore && memorySettings?.enabled) {
        const [personal, project] = await Promise.all([
          memoryStore.readUser().catch(() => undefined),
          memoryProject && memoryStore.prepareProject(memoryProject, { signal, prune: !projectMemory && canWriteMemory(), canCommit: canWriteMemory }).catch(() => undefined),
        ])
        signal.throwIfAborted()
        personalMemory = personal
        projectMemory = project
      }
      if (!runtime?.has('context')) return context
      const messages = await runtime.chain('context', ctx(), context.messages, messages => ({ messages }), (_current, event, result) => {
        if (result?.messages === undefined) return event.messages
        const messages = result.messages
        if (!requestMessages(messages) || !withinBudget({ ...context, messages })) throw new Error('无效的模型上下文改写')
        return structuredClone(messages)
      }, { runId })
      return { ...context, messages }
    }

    // Snapshot mode and executable tools together after all asynchronous preparation.
    const assembleContext = (prepared: ModelContext) => {
      const files = this.projectContext?.files ?? []
      configure(files)
      const base = () => ({ ...prepared, ...this.configuration, tools: this.configuration.tools })
      let context: ModelContext = base()
      if (this.memoryEnabled) {
        const baseKey = this.configKey()
        const candidate = (context: ModelContext, block: string) => ({ ...context, systemPrompt: `${context.systemPrompt ?? ''}\n\n${block}` })
        const fits = (name: string, block: string, next: ModelContext) => {
          if (!block) return false
          sections[name] = block
          if (withinBudget(next)) return true
          delete sections[name]
          return false
        }
        const append = (name: string, block: string) => {
          const next = candidate(context, block)
          if (!fits(name, block, next)) return false
          context = next
          return true
        }
        const personal = personalMemory
        const memoryTools: CodingTool[] = []
        if (memoryTool && !roundReadOnly) memoryTools.push(memoryTool)
        if (memorySourceTool && (personal?.entries.length || projectMemory?.entries.length)) memoryTools.push(memorySourceTool)
        const declared = (name: string) => this.configuration.tools?.some(tool => tool.name === name) ?? false
        if (memoryTools.length) {
          configure(files, memoryTools)
          this.configurationKeyBeforeMemory = baseKey
          const rules = formatMemoryInstructions(declared(MEMORY_TOOL_NAME), declared(MEMORY_SOURCE_TOOL_NAME))
          const withMemory = candidate(base(), rules)
          if (fits('memoryRules', rules, withMemory)) context = withMemory
          else configure(files)
        }
        const hasMemoryTool = declared(MEMORY_TOOL_NAME) || declared(MEMORY_SOURCE_TOOL_NAME)
        if (!hasMemoryTool) append('memoryRules', formatMemoryInstructions(false))
        if (personal && append('personalMemory', formatUserMemory(personal)) && hasMemoryTool) append('memoryTargets', formatUserMemoryTargets(personal))
        if (projectMemory?.entries.length) {
          const lines = projectMemoryLines(projectMemory)
          let low = 0, high = lines.length
          while (low < high) {
            const middle = Math.ceil((low + high) / 2)
            const block = formatProjectMemory(projectMemory, lines.slice(0, middle))
            if (fits('projectMemory', block, candidate(context, block))) low = middle
            else high = middle - 1
          }
          if (low) append('projectMemory', formatProjectMemory(projectMemory, lines.slice(0, low)))
        }
        // Memory data can change each round, so calibrate against the underlying task configuration.
        this.configurationKeyBeforeMemory = baseKey
        this.configuration.systemPrompt = context.systemPrompt
      }
      const projected = projectRound(context)
      return { ...projected, context: withTodoReminder(projected.context) }
    }
    const stageContext = (projected: ReturnType<typeof assembleContext>) => {
      if (todoCheck && this.steeringForRun(runId).length) return { reprepare: true as const }
      const overBudget = this.pressure(projected.context, model) + model.maxTokens > model.contextWindow
      if (todoCheck && (overBudget || !canCheckTodos())) {
        const { reply, messageId: lastMessageId } = todoCheck
        todoCheck = undefined
        this.steeringBoundaryClosed = true
        messageId = lastMessageId
        return { stop: reply }
      }
      if (overBudget) return { error: capacityError }
      const hidden = projected.updates.map(message => ({ id: randomUUID(), message, runId,
        ...(message.sections?.goalRound != null && (user.memoryExcluded || memoryStore && !this.memoryEnabled) && { memoryExcluded: true as const }),
      }))
      stagedSystem = hidden[0]
      stagedMode = hidden[1]
      const context = projected.context
      usedCompaction = replayableCompaction(this.latestCompaction(), this.hiddenMemoryPath())
      for (const index of omittedToolImageIndexes(context)) {
        const result = context.messages[index]
        if (result.role === 'toolResult' && result.imageResultId !== undefined) this.omittedToolImageResults.add(result.imageResultId)
      }
      return context
    }
    const canCheckTodos = () => roundTools.some(tool => tool.name === TODO_WRITE_TOOL_NAME)
      && !this.toolDenial(TODO_WRITE_TOOL_NAME, {}, roundPlanning || Boolean(this.state.plan), false)
    const finalizeContext: AgentRunInput['finalizeContext'] = prepared => {
      if (todoCheck && this.steeringForRun(runId).length) return { reprepare: true }
      const assembled = assembleContext(prepared)
      const candidate = autoCandidate(prepared, assembled.context)
      if (!candidate || todoCheck && !canCheckTodos()) return stageContext(assembled)
      return (async () => {
        if (!await compactRound(candidate, assembled.context)) return stageContext(assembled)
        const next = await prepareContext(prepared)
        return 'error' in next ? next : stageContext(assembleContext(next))
      })()
    }

    const beforeToolCall: AgentRunInput['beforeToolCall'] = (call, tool, nested) => {
      if (nested && call.name === SUBAGENT_TOOL && (call.arguments.action !== 'run' || call.arguments.background !== false)) {
        return { code: 'permission_denied', message: 'Scripts can delegate only with subagent run and background: false.' }
      }
      const binding = (tool as CodingTool | undefined)?.mcpBinding
      if (nested && binding && !mcp?.isCurrentTool(binding)) {
        return { code: 'mcp_unavailable', message: 'MCP tool unavailable. Check the server connection and permissions.' }
      }
      if (scheduled && call.name === CRONJOB_TOOL_NAME) return { code: 'permission_denied', message: 'A scheduled run cannot manage schedules.' }
      if (memoryStore && (call.name === MEMORY_TOOL_NAME || call.name === MEMORY_SOURCE_TOOL_NAME) && !this.memoryEnabled) {
        return { code: 'permission_denied', message: 'Long-term memory is off. The tool did not run.' }
      }
      return this.toolDenial(call.name, call.arguments, roundPlanning || Boolean(this.state.plan),
        roundPlanning && call.name === 'bash' && roundTools.some(tool => tool.name === 'bash' && tool.executeInPlan))
    }

    const resolveNestedTools = (): CodingTool[] => {
      const policy = this.effectiveToolPolicy(roundPlanning || Boolean(this.state.plan))
      if (policy.unconfirmed) return []
      const excluded = new Set([CODEMODE_TOOL, MCP_TOOL_SEARCH_NAME, ASK_USER_QUESTION_TOOL_NAME, CRONJOB_TOOL_NAME, TEAM_TOOL, TODO_WRITE_TOOL_NAME, PRESENT_TOOL])
      const local = roundTools.filter(tool => !excluded.has(tool.name) && !tool.mcpBinding
        && (!policy.readOnly || tool.name === SUBAGENT_TOOL || readOnlyTools.has(tool.name) || this.isMemorySourceTool(tool.name))
        && (!policy.planning || tool.name === SUBAGENT_TOOL || planReadTools.has(tool.name) || this.isMemorySourceTool(tool.name)
          || roundPlanning && tool.name === 'bash'))
      if (!mcp || policy.readOnly || policy.planning) return local
      const child = this.options.persistence?.summary.subagent
      const bindings = mcp.listToolsForAgent(this).filter(binding => binding.name !== PRESENT_TOOL && (!child
        || child.allowedTools.includes(binding.name) && child.mcpToolKeys?.includes(mcpToolKey(mcpToolIdentity(binding)))))
      return [...local, ...createMcpTools(local, bindings, mcp, (name, args) => {
        const denial = this.toolDenial(name, args, Boolean(this.state.plan), false)
        if (denial) throw Object.assign(new Error(denial.message), { code: denial.code })
      })]
    }
    const discoverNestedTools: AgentRunInput['discoverNestedTools'] = mcp && discover && (async (query, exact, discoverySignal) => {
      const policy = this.effectiveToolPolicy(roundPlanning || Boolean(this.state.plan))
      if (policy.readOnly || policy.planning || policy.unconfirmed) return []
      const child = this.options.persistence?.summary.subagent
      const servers = mcp.listDiscoveryServers().filter(server => !child ||
        child.mcpToolKeys?.some(key => key.startsWith(`[${JSON.stringify(server.id)},`)))
      let tools: CodingTool[] = []
      await discoverMcpCandidates(query, exact, discoverySignal, {
        servers,
        candidates: () => {
          tools = resolveNestedTools()
          return discover(tools)
        },
        wait: (signal, targets) => mcp.waitForToolDiscovery(signal, targets ?? (child ? servers.map(server => server.id) : undefined)),
      })
      return tools
    })
    const saveNestedToolCheckpoint: NonNullable<AgentRunInput['saveNestedToolCheckpoint']> = checkpoint => {
      const record: NestedToolCallRecord = {
        ...summarizeNestedTool(checkpoint), runId, parent: { assistantMessageId: messageId, contentIndex: checkpoint.contentIndex },
      }
      try { this.save({ nestedToolCall: record }) }
      catch (error) {
        this.noteFailure(error, checkpoint.status === 'running' ? 'tool-call' : 'tool-result',
          checkpoint.status !== 'running' ? record.parent : undefined)
        throw error
      }
      const records = this.state.nestedToolCalls ??= []
      const index = records.findIndex(item => item.id === record.id && item.parent.assistantMessageId === messageId)
      if (index < 0) records.push(record)
      else records[index] = record
      this.publish({ type: 'nested-tool', record })
    }

    let preview: Pick<ConversationSnapshot, 'messages' | 'activeContent'> | undefined
    const upstream = this.modelStream
    const submitSteering: typeof stream = (model, context, options) => {
      signal.throwIfAborted()
      this.planningStep = roundPlanning
      if (stagedSteering.length || stagedSystem || stagedMode) {
        const entries = stagedSteering.map(({ entry }) => entry)
        const claimed = stagedSteering.map(({ item, entry }, index) => this.delivered(item, entry, this.state.seq + index + 1))
        const bindings = stagedSteering.flatMap(({ binding }) => binding ? [binding] : [])
        const hidden = [stagedSystem, stagedMode].flatMap(entry => entry ? [entry] : [])
        try { this.save({ messages: [...entries, ...hidden], pending: claimed, attachments: bindings }) }
        catch (error) { this.noteFailure(error, 'finish'); throw error }
        stagedSystem = stagedMode = undefined
        stagedSteering = []
        for (const item of claimed) this.pending.set(item.input.clientMessageId, item)
        for (const entry of entries) this.updateTask(this.state.running, entry)
        this.state.messages.push(...hidden)
        if (claimed.length) this.publishInteraction()
      }
      return upstream(model, context, options)
    }
    const retrying = withModelRetry(submitSteering, retry => {
      preview = { messages: [], activeContent: [] }
      const current = this.state.messages.find(entry => entry.id === messageId)?.message
      const incomplete = current?.role === 'assistant' && current.content.some(block => block.type === 'text' && block.text.trim())
      this.updateTask({ ...running, assistantMessageId: messageId, phase: 'model', activeTools: [],
        retry: { ...retry, ...(incomplete && { incomplete: true }) } })
    })
    const agent = new Agent({ stream: (model, context, options) => {
      checkingTodo = todoCheck !== undefined
      if (!checkingTodo) return retrying(model, context, options)
      // The provider may already have received a reminder when the response stream fails.
      todoCheck = undefined
      reminded = true
      return submitSteering(model, context, options)
    } })
    const uncommittedArchives = new Map<ToolResultMessage, string>()
    const fileChanges = new WeakMap<ToolResultMessage, FileChange>()
    const presentedFiles = new WeakMap<ToolResultMessage, PresentedFile[]>()
    const toolDisplays = new WeakMap<ToolResultMessage, string>()
    const assistantEntry = (message: AssistantMessage): ConversationMessage => ({
      id: messageId, message, ...(memoryStore && !this.memoryEnabled && { memoryExcluded: true }),
    })
    const unsubscribe = agent.subscribe(event => {
      if (event.type === 'model') {
        const frame = this.frame(event.event)
        let published: ModelFrame = frame
        const terminal = frame.type === 'done' ? frame.message : frame.type === 'error' ? frame.error : undefined
        if (frame.type === 'error' && frame.error.errorCode === 'context_overflow' && recovered) {
          frame.error.errorMessage = capacityError
          frame.error.failure = { kind: 'context-capacity' }
        }
        if (preview) {
          if (frame.type === 'error' && this.state.running?.kind === 'task' && this.state.running.retry?.incomplete) {
            const current = this.state.messages.find(entry => entry.id === messageId)?.message
            if (current?.role === 'assistant') frame.error.content = current.content
          }
          this.apply(messageId, frame, preview)
          if (!terminal && !(frame.type === 'text_delta' && frame.delta.trim())) return
          const message = preview.messages.find(entry => entry.id === messageId)!.message as AssistantMessage
          const replace: ModelFrame = { type: 'replace', runId: running.runId, message, activeContent: preview.activeContent }
          preview = undefined
          this.state.running = { ...running, assistantMessageId: messageId, phase: 'model', activeTools: [] }
          published = replace
          this.apply(messageId, replace)
        } else {
          this.apply(messageId, frame)
        }
        if (terminal) {
          if (terminal.errorCode !== 'context_overflow') this.settleModelStep(runId, stepId)
          const breakdown = estimateContextTokens(event.context, model)
          this.rememberMeterHeader(model, breakdown)
          const input = terminal.usage?.input
          if (input !== undefined && input > 0) this.sample = this.gateSample = {
            ...this.usageAnchor(event.context, input, estimateTotal(breakdown)), key: this.modelKey(model),
          }
        }
        this.publish({ type: 'model', messageId, event: published })
        if (terminal) {
          terminalEntry = assistantEntry(terminal)
          const saved = this.state.messages.find(entry => entry.id === messageId)
          if (saved && terminalEntry.memoryExcluded) saved.memoryExcluded = true
          if (!this.options.persistence) {
            const followup = this.followup(usedCompaction, terminalEntry)
            if (followup) this.applyFollowup(followup)
          }
        }
        if (frame.type === 'done') {
          recovered = false
          advanceRound = true
        }
        return
      }

      const toolCall = { assistantMessageId: messageId, contentIndex: event.contentIndex,
        ...(event.actualArguments && { actualArguments: event.actualArguments }) }
      if (event.type === 'tool_start') {
        activeTools = [...activeTools, toolCall]
        this.updateTask(currentTask())
        return
      }

      activeTools = activeTools.filter(item => item.contentIndex !== event.contentIndex)
      if (!this.options.persistence) {
        uncommittedArchives.delete(event.result)
        pendingMcpLoads.push(...(this.mcpSearchLoads(event, signal) ?? []).map(tool => ({ ...tool, resultMessageId: event.result.toolCallId })))
      }
      const assistantIndex = this.state.messages.findIndex(entry => entry.id === messageId)
      const preceding = this.state.messages.filter(entry => entry.toolCall?.assistantMessageId === messageId && entry.toolCall.contentIndex < event.contentIndex).length
      const result = savedToolResult ?? this.toolResult(messageId, event, toolDisplays.get(event.result), fileChanges.get(event.result), presentedFiles.get(event.result))
      if (result.todoList) latestTodos = result.todoList
      this.updateTask(currentTask(), result, assistantIndex + 1 + preceding)
      savedToolResult = undefined
    })

    const saveReply = (entry: ConversationMessage) => {
      const followup = this.followup(usedCompaction, entry)
      this.save({ messages: [entry], compaction: followup })
      if (followup) this.applyFollowup(followup)
      terminalEntry = undefined
    }
    const toolActivations = (loads: typeof pendingMcpLoads) => {
      if (!mcp || !loads.length || signal.aborted || this.toolDenial(MCP_TOOL_SEARCH_NAME, {}, roundPlanning || Boolean(this.state.plan), false)) return
      const previous = savedSystems()
      if (!previous) return
      const existing = previous.toolsAdded ?? []
      const keys = new Set(loads.map(mcpToolKey))
      const bindings = mcp.listToolsForAgent(this).filter(binding => keys.has(mcpToolKey(mcpToolIdentity(binding))) && mcp.isCurrentTool(binding))
      const occupied = new Set(existing.map(tool => tool.name))
      const permitted = bindings.filter(binding => !occupied.has(binding.name))
      const enabledKeys = new Set(permitted.map(binding => mcpToolKey(mcpToolIdentity(binding))))
      const enabled = loads.filter(tool => enabledKeys.has(mcpToolKey(tool)))
      if (!enabled.length) return
      const tools = createMcpTools([], permitted, mcp, () => {}).map(({ name, description, parameters }) => ({ name, description, parameters }))
      return { enabled, entry: { id: randomUUID(), runId, message: {
        role: 'system' as const, content: '', timestamp: Date.now(), toolsAdded: tools,
      } } }
    }
    const saveToolCheckpoint: AgentRunInput['saveToolCheckpoint'] = checkpoint => {
      if (checkpoint.type === 'assistant') {
        try { saveReply(assistantEntry(checkpoint.message)) }
        catch (error) { this.noteFailure(error, 'tool-call'); throw error }
      } else {
        let result = this.toolResult(messageId, checkpoint, toolDisplays.get(checkpoint.result), fileChanges.get(checkpoint.result), presentedFiles.get(checkpoint.result))
        const waiter = [...this.questionWaiters.values()].find(({ batch }) => batch.assistantMessageId === messageId
          && batch.toolCallId === checkpoint.result.toolCallId)
        const matches = checkpoint.result.toolName === MCP_TOOL_SEARCH_NAME && !checkpoint.result.isError
          ? checkpoint.details.find(isMcpToolSearchDetails)?.bindings : undefined
        if (matches?.length) signal.throwIfAborted()
        const loads = (this.mcpSearchLoads(checkpoint, signal) ?? []).map(tool => ({ ...tool, resultMessageId: result.id }))
        const activation = toolActivations(loads)
        const known = new Set([...(savedActivation?.message.toolsAdded ?? []), ...(activation?.entry.message.toolsAdded ?? [])].map(tool => tool.name))
        const accepted = !matches?.length || matches.every(binding => known.has(binding.name) && mcp?.isCurrentTool(binding))
        if (!accepted) {
          const message = { ...checkpoint.result, isError: true, content: [{ type: 'text' as const, text: 'The matching tools changed before they could be loaded. Search again if available.' }] }
          Object.assign(checkpoint.result, message)
          result = { ...result, message: checkpoint.result }
        }
        const nextActivation = accepted && activation ? {
          ...activation.entry, id: savedActivation?.id ?? activation.entry.id, mcpActivationFor: messageId,
          message: { ...activation.entry.message, toolsAdded: [...(savedActivation?.message.toolsAdded ?? []), ...activation.entry.message.toolsAdded] },
        } : savedActivation
        try {
          this.save({ messages: [result], mcpActivation: nextActivation, mcpToolLoads: accepted ? activation?.enabled : undefined,
            ...(waiter?.outcome && { questions: [waiter.outcome] }) })
          if (nextActivation && savedActivation !== nextActivation) {
            if (savedActivation) this.state.messages[this.state.messages.indexOf(savedActivation)] = nextActivation
            else this.state.messages.push(nextActivation)
          }
          savedActivation = nextActivation
          if (accepted) uncommittedArchives.delete(checkpoint.result)
          if (waiter?.outcome) {
            this.questions.set(waiter.batch.id, waiter.outcome)
            this.questionWaiters.delete(waiter.batch.id)
            this.publishInteraction()
            waiter.confirm(true)
          }
        } catch (error) {
          // An ambiguous COMMIT may already reference this file. Other tools in the batch still have uncommitted files.
          if (accepted && error instanceof SessionWriteError && error.reason === 'unconfirmed' && error.writeAttempted) {
            uncommittedArchives.delete(checkpoint.result)
          }
          waiter?.confirm(false)
          this.noteFailure(error, 'tool-result', checkpoint.executed ? result.toolCall : undefined)
          throw error
        }
        savedToolResult = result
      }
    }
    const afterStep: AgentRunInput['afterStep'] = async (reply, hasTools) => {
      if (signal.aborted) return false
      if (hasTools && !this.options.persistence) {
        const activation = toolActivations(pendingMcpLoads)
        if (activation) {
          for (const tool of activation.enabled) this.loadedMcpTools.set(mcpToolKey(tool), tool)
          this.state.messages.push(activation.entry)
        }
        pendingMcpLoads.length = 0
      }
      if (scheduled || !this.options.persistence) return false
      const hasSteering = this.steeringForRun(runId).length > 0
      if (hasTools) return hasSteering
      const unchecked = !hasSteering && reply.stopReason === 'stop' && !reminded
        && latestTodos?.some(todo => todo.status !== 'completed') && canCheckTodos() ? latestTodos : undefined
      if (!hasSteering && !unchecked) {
        this.steeringBoundaryClosed = true
        return false
      }
      try { saveReply(terminalEntry ?? { id: messageId, message: reply }) }
      catch (error) { this.noteFailure(error, 'finish'); throw error }
      if (unchecked) todoCheck = {
        reply, messageId, reminder: { role: 'user', content: todoCheckPrompt(unchecked), timestamp: Date.now() },
      }
      return true
    }
    try {
      memorySettings = await this.loadMemorySettings()
      signal.throwIfAborted()
      if (memoryStore && memorySettings?.enabled) {
        memoryProject = await memoryStore.resolveProject(cwd).catch(() => undefined)
        signal.throwIfAborted()
        memoryTool = createMemoryTool({ store: memoryStore, project: memoryProject, sessionId: this.sessionId, canWrite: canWriteMemory })
        const project = memoryProject
        if (this.options.persistence && project) memorySourceTool = createMemorySourceTool({ store: memoryStore, project,
          readSession: id => this.readMemorySession(memoryStore, project, id) })
      }
      const hooks = toolHooks(runtime, ctx, runId, tool => Boolean((tool as CodingTool | undefined)?.preserveFailure),
        (_call, details) => getFetchPresentation(details) !== undefined)
      const rewrittenToolDetails = new WeakSet<readonly unknown[]>()
      const options: Omit<AgentRunInput, 'context'> = {
        model, reasoningEffort, tools, signal, sessionId: this.sessionId, prepareContext, finalizeContext, afterStep, beforeToolCall,
        resolveNestedTools, discoverNestedTools, saveNestedToolCheckpoint,
        prepareToolCall: runtime ? hooks.prepareToolCall : (async (call, tool, nested) => ({
          arguments: call.arguments,
          ...((nested || tool.prepareArguments) && !(tool.validateArguments?.(call.arguments) ?? Check(tool.parameters, call.arguments))
            && { denial: 'Tool arguments do not match the schema.' }),
        })),
        rewriteToolResult: async (call, result, tool, signal, details) => {
          const rewritten = await hooks.rewriteToolResult!(call, result, tool, signal, details)
          if (rewritten.result !== result) rewrittenToolDetails.add(details)
          return rewritten
        },
        finalizeToolResult: async (result, details, sourceHandled, contentRewritten) => {
          const bash = getBashCapture(details)
          const source = bash?.source
          const bashStatus = bash && (!contentRewritten || result.content.some(block =>
            block.type === 'text' && block.text.split('\n').includes(bash.status))) ? bash.status : undefined
          const web = getFetchPresentation(details)
          const previewText = !contentRewritten ? web?.previewText : undefined
          const notice = previewText === undefined ? web?.notice : [web?.notice, ...result.content.slice(1).flatMap(
            block => block.type === 'text' ? [block.text] : [],
          )].filter(Boolean).join('\n')
          let archive: string | undefined
          try {
            const finalized = await this.toolResultRetention.retain(result, this.sessionId, sourceHandled ? undefined : source, {
              recordArchive: path => { archive = path },
              bashStatus,
              ...(web && { archiveLabel: contentRewritten ? 'Extension-processed result' : 'Fetched text and status', notice }),
              ...(web?.previewText !== undefined && !sourceHandled && { previewText, forceArchive: true }),
            })
            if (archive) uncommittedArchives.set(finalized, archive)
            const display = getDelegationDisplay(result, finalized, details)
            if (display !== undefined) toolDisplays.set(finalized, display)
            if (!rewrittenToolDetails.has(details) && !finalized.isError) {
              if (finalized.toolName === PRESENT_TOOL) {
                for (const detail of details) {
                  if (object(detail) && isPresentedFilesResult(detail.presentedFiles, finalized)
                    && !detail.presentedFiles.some(file => memoryStore?.isManagedPath(file.path))) {
                    presentedFiles.set(finalized, detail.presentedFiles)
                    break
                  }
                }
              }
              for (const detail of details) {
                if (!object(detail) || typeof detail.actualPath !== 'string' || !isFileChangeResult(detail.fileChange, finalized)) continue
                const operation = details.find(isFileOperation)
                if (!memoryStore?.isManagedPath(detail.actualPath) && !(operation && memoryStore?.isManagedPath(operation.path))) {
                  fileChanges.set(finalized, detail.fileChange)
                }
                break
              }
            }
            return finalized
          } finally {
            if (source) await rm(source.path, { force: true }).catch(() => {})
          }
        },
        resolveTools: () => roundTools, saveToolCheckpoint: this.options.persistence ? saveToolCheckpoint : undefined,
        ...(runtime && {
          observe: <K extends keyof ExtensionEvents>(type: K, event: ExtensionEvents[K]) =>
            runtime.has(type) ? runtime.emit(type, event, ctx(), runId) : undefined,
        }),
      }
      const nextInput = () => ({ ...options, context: this.context(), streamOptions: () => ({
        ...this.providerHooks(ctx, model, runId),
        ...this.mainRequestObservers(runId, stepId),
        snapshotPartials: runtime?.has('message_start') || runtime?.has('message_update'),
      }) })
      let result = await agent.run({ ...nextInput(), userMessage: user.message })
      for (;;) {
        while (result.type === 'response' && result.message.stopReason === 'error' && result.message.errorCode === 'context_overflow'
          && !checkingTodo && !recovered && !signal.aborted) {
          recovered = true
          if (this.options.persistence && terminalEntry) {
            try { saveReply(terminalEntry) }
            catch (error) { this.noteFailure(error, 'finish'); throw error }
          }
          if (!await this.compact(model, reasoningEffort, 'overflow', { ...running, assistantMessageId: messageId }, signal, undefined, projectedCompaction)) {
            if (signal.aborted) {
              status = 'aborted'
              terminalEntry = this.fail(model, randomUUID(), '本次生成已取消', true)
            } else terminalEntry = this.fail(model, randomUUID(), capacityError, false, 'context-capacity')
            return
          }
          signal.throwIfAborted()
          advanceRound = true
          repeatStep = true
          result = await agent.continue(nextInput())
        }
        if (this.failure) { terminalEntry = undefined; return }
        if (result.type === 'failure') {
          status = result.reason === 'aborted' ? 'aborted' : 'failed'
          terminalEntry = this.fail(model, result.afterReply ? randomUUID() : messageId, result.message, status === 'aborted')
        } else {
          status = result.message.stopReason === 'aborted' ? 'aborted' : result.message.stopReason === 'error' ? 'failed' : 'completed'
        }
        if (!runtime?.has('agent_before_settle') || signal.aborted || status === 'aborted') break
        if (this.options.persistence && terminalEntry) {
          try { saveReply(terminalEntry) }
          catch (error) {
            if (status !== 'completed' || !(error instanceof SessionWriteError) || error.reason === 'unconfirmed') {
              this.noteFailure(error, status === 'completed' ? 'answer' : 'finish')
              throw error
            }
            try { saveReply(terminalEntry) }
            catch (retryError) { this.noteFailure(retryError, 'answer'); throw retryError }
          }
        }
        const outcome = status === 'completed' ? 'completed' : 'error'
        if (!await this.beforeSettle(runtime, ctx(), runId, outcome, model)) {
          if (signal.aborted) status = 'aborted'
          break
        }
        advanceRound = true
        recovered = false
        result = await agent.continue(nextInput())
      }
    } catch {
      if (this.failure) { terminalEntry = undefined; return }
      const current = this.state.messages.find(entry => entry.id === messageId)?.message
      if (current?.role === 'assistant' && current.stopReason !== 'pending') messageId = randomUUID()
      status = signal.aborted ? 'aborted' : 'failed'
      terminalEntry = this.fail(model, messageId, signal.aborted ? '本次生成已取消' : '模型调用意外中断，请重新发送', signal.aborted)
    } finally {
      unsubscribe()
      for (const path of uncommittedArchives.values()) {
        await rm(path, { force: true }).catch(error => console.error('未能清理未提交的工具结果归档', error))
      }
      if (stagedSteering.length && this.failure?.reason !== 'unconfirmed') {
        await removeReferenceSnapshots(stagedSteering.flatMap(({ entry }) => entry.references ?? []))
      }
      this.settleModelStep(runId, stepId)
      await this.finish(signal, status, terminalEntry, usedCompaction, messageId, delegated)
    }
  }

  private async beforeSettle(runtime: ExtensionRuntime, ctx: ExtensionContext, runId: string, outcome: 'completed' | 'error', model: ModelInfo) {
    const base = this.context()
    if (!base.messages.length || !requestMessages(base.messages)) return false
    type Entry = ExtensionMessage & { type: 'custom_message' }
    const state = { entries: [] as Entry[], continue: false }
    const timestamp = Date.now()
    const preview = (entries: Entry[]) => {
      const llmMessages = [...base.messages, ...entries.map(entry => ({ role: 'user' as const, content: entry.content, timestamp }))]
      const valid = this.pressure({ ...base, messages: llmMessages }, model) + model.maxTokens <= model.contextWindow
      return { valid, llmMessages, canContinue: valid && llmMessages.at(-1)?.role !== 'assistant' }
    }
    if (!preview([]).valid) return false
    const decision = await runtime.chain('agent_before_settle', ctx, state, current => {
      const { llmMessages, canContinue } = preview(current.entries)
      return { outcome, ...current, context: { llmMessages, canContinue } }
    }, (current, _event, next) => {
      if (!next) return current
      if (next.continue !== undefined && typeof next.continue !== 'boolean'
        || next.entries !== undefined && (!Array.isArray(next.entries)
          || !next.entries.every(entry => object(entry) && entry.type === 'custom_message' && extensionMessage(entry)))) {
        throw new Error('无效的任务续跑建议')
      }
      const entries = next.entries ?? current.entries
      if (!preview(entries).valid) throw new Error('扩展追加指令超出当前模型容量')
      return { entries: structuredClone(entries), continue: next.continue ?? current.continue }
    }, { runId })
    if (ctx.signal?.aborted) return false
    const extra = decision.entries.map(({ type: _type, ...entry }) => this.extensionEntry(entry))
    if (extra.length) {
      try { this.save({ messages: extra }) }
      catch (error) { this.noteFailure(error, 'finish'); throw error }
      this.state.messages.push(...extra)
    }
    return decision.continue && preview(decision.entries).canContinue
  }

  private toolResult(messageId: string, event: Extract<AgentEvent, { type: 'tool_result' }>, toolDisplay?: string,
    fileChange?: FileChange, presentedFiles?: PresentedFile[]): ConversationMessage {
    const fileOperation = event.details.find(isFileOperation)
    const todoList = !event.result.isError && event.result.toolName === TODO_WRITE_TOOL_NAME ? todoDetails(event.details) : undefined
    return {
      id: randomUUID(), toolCall: { assistantMessageId: messageId, contentIndex: event.contentIndex,
        ...(event.actualArguments && { actualArguments: event.actualArguments }) }, message: event.result,
      ...(event.result.isError && (event.errorCode === 'interrupted' || event.errorCode === 'permission_denied' || event.errorCode === 'hook_blocked') && { toolErrorCode: event.errorCode }),
      ...(fileOperation && { fileOperation }),
      ...(fileChange && !event.result.isError && !event.errorCode && { fileChange }),
      ...(presentedFiles && !event.result.isError && !event.errorCode && { presentedFiles }),
      ...(todoList && { todoList }),
      ...(toolDisplay !== undefined && { toolDisplay }),
    }
  }

  private mcpSearchLoads(event: Extract<AgentEvent, { type: 'tool_result' }>, signal: AbortSignal): McpToolIdentity[] | undefined {
    const mcp = this.options.mcp
    if (!mcp || signal.aborted || event.result.isError || event.result.toolName !== MCP_TOOL_SEARCH_NAME
      || this.toolDenial(MCP_TOOL_SEARCH_NAME, {}, Boolean(this.state.plan), false)) return
    const details = event.details.find(isMcpToolSearchDetails)
    return details?.bindings.filter(binding => mcp.isCurrentTool(binding)).map(mcpToolIdentity)
  }

  private fail(model: ModelInfo, messageId: string, errorMessage: string, aborted = false, kind?: NonNullable<AssistantMessage['failure']>['kind']) {
    const current = this.state.messages.find(entry => entry.id === messageId)?.message
    const reason = aborted ? 'aborted' : 'error'
    const error: AssistantMessage = {
      ...(current?.role === 'assistant'
        ? current
        : { role: 'assistant', api: model.api, provider: model.provider, model: model.id, content: [], timestamp: Date.now() }),
      stopReason: reason, errorMessage, ...(kind && { failure: { kind } }),
    }
    const event: ModelFrame = { type: 'error', reason, error }
    this.apply(messageId, event)
    this.publish({ type: 'model', messageId, event })
    return { id: messageId, message: error }
  }

  private frame(event: ModelEvent): ModelFrame {
    if (event.type === 'start') {
      const { role, api, provider, model, timestamp } = event.partial
      return { type: 'start', initial: { role, api, provider, model, timestamp } }
    }
    if (event.type === 'done' || event.type === 'error') return structuredClone(event)
    const { partial: _partial, ...frame } = event
    return structuredClone(frame)
  }

  private apply(messageId: string, event: ModelFrame, view: Pick<ConversationSnapshot, 'messages' | 'activeContent'> = this.state) {
    if (event.type === 'start') {
      view.messages.push({ id: messageId, message: { ...event.initial, content: [], stopReason: 'pending' } })
      return
    }
    if (event.type === 'done' || event.type === 'error' || event.type === 'replace') {
      const message = structuredClone(event.type === 'error' ? event.error : event.message)
      const current = view.messages.find(entry => entry.id === messageId)
      if (current) current.message = message
      else view.messages.push({ id: messageId, message })
      view.activeContent = event.type === 'replace' ? structuredClone(event.activeContent) : []
      return
    }
    const message = view.messages.find(entry => entry.id === messageId)?.message
    if (message?.role !== 'assistant') throw new Error('Missing assistant start')
    const block = message.content[event.contentIndex]
    switch (event.type) {
      case 'text_start':
        message.content[event.contentIndex] = { type: 'text', text: '' }
        view.activeContent.push({ messageId, contentIndex: event.contentIndex, type: 'text' })
        break
      case 'thinking_start':
        message.content[event.contentIndex] = { type: 'thinking', thinking: '' }
        view.activeContent.push({ messageId, contentIndex: event.contentIndex, type: 'thinking' })
        break
      case 'toolcall_start':
        message.content[event.contentIndex] = { type: 'toolCall', id: '', name: '', arguments: {} }
        view.activeContent.push({ messageId, contentIndex: event.contentIndex, type: 'toolCall', argumentsText: '' })
        break
      case 'text_delta':
        if (block?.type !== 'text') throw new Error('Missing text block')
        block.text += event.delta
        break
      case 'thinking_delta':
        if (block?.type !== 'thinking') throw new Error('Missing thinking block')
        block.thinking += event.delta
        break
      case 'toolcall_delta': {
        const active = view.activeContent.find(entry => entry.messageId === messageId && entry.contentIndex === event.contentIndex)
        if (active?.type !== 'toolCall') throw new Error('Missing tool block')
        active.argumentsText += event.delta
        break
      }
      case 'text_end': message.content[event.contentIndex] = { type: 'text', text: event.content }; break
      case 'thinking_end': message.content[event.contentIndex] = { type: 'thinking', thinking: event.content }; break
      case 'toolcall_end': message.content[event.contentIndex] = structuredClone(event.toolCall); break
    }
    if (event.type === 'text_end' || event.type === 'thinking_end' || event.type === 'toolcall_end') {
      view.activeContent = view.activeContent.filter(entry => entry.messageId !== messageId || entry.contentIndex !== event.contentIndex)
    }
  }

  subscribe(signal: AbortSignal): AsyncIterableIterator<SessionSubscriptionEvent, undefined> {
    const snapshotOnly = this.closed
    if (!snapshotOnly) signal = AbortSignal.any([signal, this.subscriptions.signal])
    const done: IteratorReturnResult<undefined> = { done: true, value: undefined }
    if (this.options.persistence?.history) void this.initialize()?.catch(() => undefined)
    const queue: SessionSubscriptionEvent[] = []
    const waiting: ((result: IteratorResult<SessionSubscriptionEvent, undefined>) => void)[] = []
    let closed = signal.aborted
    const receive = (update: ConversationUpdate) => {
      const event: SessionSubscriptionEvent = { type: 'update', update }
      const resolve = waiting.shift()
      if (resolve) resolve({ done: false, value: event })
      else queue.push(event)
    }
    const close = () => {
      closed = true
      this.listeners.delete(receive)
      signal.removeEventListener('abort', close)
      queue.length = 0
      for (const resolve of waiting.splice(0)) resolve(done)
    }
    if (!closed) {
      const view = this.options.subagents?.()?.view(this.sessionId)
      queue.push({ type: 'snapshot', snapshot: structuredClone({ ...this.state, ...view, messages: this.state.messages.filter(visibleConversationMessage) }) })
      if (!snapshotOnly) {
        this.listeners.add(receive)
        signal.addEventListener('abort', close, { once: true })
      }
    }
    return {
      [Symbol.asyncIterator]() { return this },
      next() {
        if (closed || signal.aborted) return Promise.resolve(done)
        if (queue.length) return Promise.resolve({ done: false, value: queue.shift()! })
        if (snapshotOnly) return Promise.resolve(done)
        return new Promise(resolve => waiting.push(resolve))
      },
      return() { close(); return Promise.resolve(done) },
    }
  }

  get delegationSession() { return this.options.persistence?.summary }

  get activeRunId() { return this.state.running?.runId }

  private get listJudgementRunId(): string | undefined {
    const judgement = this.pendingGoalJudgement
    if (judgement && judgement.id !== this.goalJudgeSaveFailure?.workId) return judgement.sourceRunId
  }

  private get listActivityState(): SessionSummary['activity'] {
    if (this.questionWaiters.size) return 'waiting'
    if (this.state.running || this.listJudgementRunId) return 'running'
  }

  get listActivity(): Pick<SessionSummary, 'activity' | 'lastResult'> {
    const activity = this.listActivityState
    const judgementRunId = this.listJudgementRunId
    const runs = this.state.runs ?? []
    for (let index = runs.length - 1; index >= 0; index--) {
      const { id: runId, kind, status, finishedAt, goalCheck } = runs[index]!
      if (kind === 'task' && finishedAt !== undefined && (status === 'failed' || status === 'completed' && runId !== judgementRunId)) {
        return { activity, lastResult: { runId, finishedAt, status, ...(goalCheck?.outcome === 'done' && { goalChecked: true }) } }
      }
    }
    return { activity }
  }

  get delegationSelection() { return this.state.modelSelection }

  delegationContext(planning: boolean) {
    const permissionMode = this.state.permissionMode
    const tools = this.configuration.tools?.map(tool => tool.name).filter(name => !this.toolDenial(name, {}, planning, false)) ?? []
    const activated = new Set(this.options.persistence?.store.listMcpToolLoads(this.sessionId).map(mcpToolKey))
    const mcpToolKeys = this.options.mcp?.listToolsForAgent(this).filter(binding => tools.includes(binding.name))
      .map(binding => mcpToolKey(mcpToolIdentity(binding))).filter(key => activated.has(key)) ?? []
    return {
      cwd: this.cwd,
      selection: this.model && defaultSelection(this.model),
      permissionMode,
      tools, mcpToolKeys,
      roleCatalog: this.roleCatalog,
    }
  }

  get agentAdmissionStatus() {
    if (this.closed || this.queueFrozen) return 'closed'
    if (this.groupStopping || this.controller?.signal.aborted || this.settling) return 'stopping'
    if (this.runAdmissionBusy) return 'running'
    if (this.state.plan?.state === 'review') return 'review'
    if (this.startingPendingId) return 'queued'
    if (!this.options.persistence?.summary.subagent
      && (this.queued().length || this.queuePaused && this.pendingSteering().length)) return 'queued'
    return 'idle'
  }

  async runDelegatedTask(input: Omit<SubmissionInput, 'clientMessageId'>, delegated: DelegatedInput, signal: AbortSignal) {
    const status = this.agentAdmissionStatus
    if (status !== 'idle') return { status } as const
    signal.throwIfAborted()
    const receipt = await this.submitMessage({ ...input, clientMessageId: `agent:${delegated.id}:${delegated.index}` },
      undefined, false, signal, undefined, delegated)
    if (receipt.kind !== 'message' || !this.task) throw new Error('The target did not accept the subagent task.')
    const runId = receipt.userMessageId
    const done: Promise<DelegationItem> = this.task.then(() => {
      const run = this.state.runs?.find(run => run.id === runId)
      const start = this.state.messages.findIndex(entry => entry.id === runId)
      const last = this.state.messages.slice(start + 1).reverse().find(entry => entry.message.role === 'assistant'
        && this.savedMessages.has(entry.id))
      return { sessionId: this.sessionId, runId, status: run?.status ?? 'failed', ...delegatedOutcome(last) }
    })
    return { status: 'accepted', runId, done } as const
  }

  receiveAgentInput(id: string, source: AgentInputSource, text: string) {
    const clientMessageId = `agent:${id}`
    const prior = this.pending.get(clientMessageId)
    if (prior) return { status: 'accepted' as const, runId: prior.targetRunId }
    const status = this.agentAdmissionStatus
    if (this.closed || this.queueFrozen) return { status: 'closed' as const }
    const explicit = source.kind === 'steer'
    const runId = this.state.running?.runId
    const steering = !this.groupStopping && this.canSteer()
    if (explicit && !steering) return { status }
    if (this.groupStopping) return { status: 'stopping' as const }
    const selection = this.state.modelSelection
    if (!selection) return { status }
    this.enqueue({ ...selection, clientMessageId, text, ...(steering && { mode: 'steer' }) },
      steering ? 'steering' : 'queued', undefined, { agentSource: source, targetRunId: steering ? runId : undefined })
    if (!steering && status === 'stopping') this.resumeAfterAbort = true
    if (!steering && !this.state.running && !this.submitting) void this.drainQueue(!this.queuePaused)
    return { status: 'accepted' as const, runId: steering ? runId : undefined }
  }

  publishSubagentView(view: SubagentView) {
    this.publish({ type: 'subagents', ...view })
  }

  async stopSessionWork(): Promise<boolean> {
    this.groupStopping = true
    this.resumeAfterAbort = false
    this.queuePaused = '会话已停止。发送新消息后继续。'
    const preparing = this.submitting?.settled
    this.preparing?.abort()
    this.initializing?.abort()
    const running = this.state.running
    const stopping = running ? this.abort(running.runId) : undefined
    const suppressed = [...this.queued(), ...this.pendingSteering()].filter(item => item.agentSource?.kind === 'report')
      .map(item => ({ ...item, status: 'deleted' as const }))
    let stopped = Boolean(preparing)
    try {
      if (suppressed.length) {
        this.save({ pending: suppressed })
        for (const item of suppressed) this.pending.set(item.input.clientMessageId, item)
      }
      this.publishInteraction()
    } finally {
      if (stopping) stopped = await stopping
      else await preparing?.catch(() => undefined)
    }
    return stopped
  }

  finishSessionStop() {
    this.groupStopping = false
    if (this.pendingGoalJudgement) void this.drainQueue()
  }

  async abort(runId: string): Promise<boolean> {
    if (this.state.running?.runId !== runId) return false
    const controller = this.controller
    if (!controller) return false
    const task = this.task
    if (!this.settling) controller.abort()
    const aborted = controller.signal.aborted
    await task
    return aborted
  }

  freezeQueue(): void {
    this.queueFrozen = true
    this.goalJudging?.controller.abort()
    if (this.startingPendingId) this.preparing?.abort()
  }

  hasActiveWork(): boolean {
    return Boolean(this.initializing || this.runAdmissionBusy || this.task || this.settling
      || this.startingPendingId || this.groupStopping || this.titleRequest
      || !this.queuePaused && (this.queued().length || this.pendingSteering().length))
  }

  close(reason: 'idle' | 'quit' = 'quit'): Promise<void> {
    if (this.closing) return this.closing
    this.closed = true
    this.freezeQueue()
    this.subscriptions.abort()
    this.unsubscribeMcpCatalog?.()
    this.initializing?.abort()
    this.preparing?.abort()
    this.titleRequest?.controller.abort()
    if (!this.settling) this.controller?.abort()
    const task = this.task
    const judge = this.goalJudging?.task
    return this.closing = (async () => {
      await Promise.allSettled([this.initialization, this.submitting?.settled, this.titleRequest?.pending, judge, ...this.selectionNotifications])
      await task
      const cleared = reason === 'idle' || this.goal?.status === 'active' && this.goalWork ? []
        : [...this.queued(), ...this.pendingSteering()].filter(item => item.agentSource?.kind !== 'report').map(item => ({ ...item, status: 'deleted' as const }))
      if (cleared.length) {
        this.save({ pending: cleared })
        for (const item of cleared) this.pending.set(item.input.clientMessageId, item)
      }
      if (this.cwd && this.runtime?.has('session_shutdown')) {
        await this.runtime.emit('session_shutdown', { reason }, this.extensionContext(this.cwd, this.model))
      }
    })().finally(() => cleanupSessionResources(this.sessionId))
  }
}
