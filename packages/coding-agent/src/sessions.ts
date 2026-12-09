import { sameSelection, type ModelRegistry, type ModelSelection } from '@agent-learning/model'
import { randomUUID } from 'node:crypto'
import { SessionSubmitError, AgentSession } from './agent-session.js'
import { runSelection, submissionReceipt, type SessionPersistence, type SessionStore } from './session-store.js'
import { planCommandArgument } from './plan-mode.js'
import type { PermissionMode } from './permissions.js'
import type { SubmissionAccepted, SubmissionHandled } from './types.js'
import { sameSubmissionSources } from './types.js'
import { Subagents, resolveSubagentDirectory } from './subagents.js'
import type { SubagentSession } from './subagent-types.js'

export type SessionSummary = {
  id: string
  workspaceId: string
  name: string
  createdAt: string
  hasScheduledTask?: boolean
  subagent?: SubagentSession
  lastUserMessageAt?: number
  activity?: 'running' | 'waiting'
  lastResult?: { runId: string; finishedAt: number; status: 'completed' | 'failed'; goalChecked?: true }
}

type FirstMessage = Parameters<AgentSession['submit']>[0] & { workspaceId: string; draftSessionId?: string }
type StartedSession = { session: SessionSummary; accepted: SubmissionAccepted } | (SubmissionHandled & { draftSessionId: string })
type Draft<T> = { summary: SessionSummary; session: T; close(): Promise<void>; submitting?: boolean }
type CleanupFailure = { error: unknown }
type SessionEntry<T> = {
  summary: SessionSummary
  session: T
  holds: number
  idleSince?: number
  timer?: ReturnType<typeof setTimeout>
  closing?: Promise<void>
  waiters?: Set<(failure?: CleanupFailure) => void>
  cleanupFailure?: CleanupFailure
}
type SessionLease<T> = { session: T; release(): void }
const SESSION_IDLE_MS = 5 * 60_000
const ACTIVE_CHECK_MS = 1000

export class Sessions<T extends { freezeQueue?: () => void; close?: (reason?: 'idle' | 'quit') => Promise<void>; selectModel?: (selection: ModelSelection) => void | Promise<void>; initialize?: () => Promise<void> | undefined; hasActiveWork?: () => boolean }> {
  private readonly sessions = new Map<string, SessionEntry<T>>()
  private readonly starts = new Map<string, { input: FirstMessage; scheduled: boolean; result: Promise<StartedSession> }>()
  private readonly drafts = new Map<string, { workspaceId: string; pending: Promise<Draft<T>> }>()
  private readonly shutdown = new AbortController()
  private closing?: Promise<void>
  readonly subagents?: Subagents

  constructor(private readonly options: {
    resolveDirectory(workspaceId: string): Promise<string>
    createSession(resolveDirectory: () => Promise<string>, persistence?: SessionPersistence, permissionMode?: PermissionMode, sessionId?: string): T
    getDefaultPermissionMode?(): Promise<PermissionMode>
    store?: SessionStore
    modelRegistry?: ModelRegistry
    closeTools?(): Promise<void>
    releaseTools?(sessionId: string, session: T): Promise<void>
    hasBackgroundJobs?(sessionId: string): boolean
    onReleased?(sessionId: string): void
    idleMs?: number
    onStarted?(): void
    subagents?: Pick<ConstructorParameters<typeof Subagents>[0], 'home' | 'models' | 'projectEnabled' | 'stopBash'>
  }) {
    if (options.store && options.subagents) this.subagents = new Subagents({
      ...options.subagents, store: options.store, workspace: id => options.resolveDirectory(id),
      get: id => {
        const session = this.get(id)
        return session instanceof AgentSession ? session : undefined
      },
      whenAvailable: async (id, signal) => {
        const entry = this.sessions.get(id)
        if (entry?.closing) await this.waitForRelease(entry, signal)
        signal.throwIfAborted()
        const session = this.get(id)
        return session instanceof AgentSession ? session : undefined
      },
      activeRun: id => {
        const session = this.sessions.get(id)?.session
        return session instanceof AgentSession ? session.activeRunId : undefined
      },
      members: root => [...this.sessions.values()].filter(({ summary }) =>
        summary.subagent?.parentSessionId === root).map(({ summary }) => summary.id),
      create: (summary, permissionMode) => {
        this.ensureOpen()
        const session = options.createSession(this.sessionDirectory(summary), {
          summary, store: options.store!, first: () => summary,
        }, permissionMode, summary.id)
        if (!(session instanceof AgentSession)) throw new Error('当前会话不支持子 Agent。')
        this.track(summary, session)
        return session
      },
      discard: async id => {
        const record = this.sessions.get(id)
        if (record) await this.release(record, 'quit')
      },
      onActivityChanged: root => {
        this.activityChanged(root)
        for (const child of this.sessions.values()) {
          if (child.summary.subagent?.parentSessionId === root) this.watch(child)
        }
      },
    })
  }

  selectModel(selection: ModelSelection, sessionId?: string) {
    this.ensureOpen()
    if (sessionId) {
      const session = this.getPublic(sessionId)
      if (!session) return false
      if (!session.selectModel) throw new SessionSubmitError('invalid', '当前会话不支持模型选择')
      const notification = session.selectModel(selection)
      if (notification) return notification.then(() => true)
    } else this.options.store?.saveModelSelection(this.options.modelRegistry ? { ...selection, directoryVersion: 1 } : selection)
    return true
  }

  async create(workspaceId: string, selectedPermission?: PermissionMode): Promise<SessionSummary> {
    const resolveDirectory = await this.validateWorkspace(workspaceId)
    const permissionMode = selectedPermission ?? await this.options.getDefaultPermissionMode?.() ?? 'normal'
    this.ensureOpen()
    let id: string
    do { id = randomUUID() } while (this.sessions.has(id) || this.starts.has(id) || this.drafts.has(id))
    const summary = this.newSummary(id, workspaceId)
    const store = this.options.store
    const session = this.options.createSession(resolveDirectory, store && { summary, store }, permissionMode, id)
    store?.save(id, { summary, permissionMode })
    this.track(summary, session)
    void session.initialize?.()?.catch(() => undefined)
    return summary
  }

  async start(input: FirstMessage, submit: (session: T) => Promise<SubmissionAccepted | SubmissionHandled>, scheduled = false): Promise<StartedSession> {
    this.ensureOpen()
    const id = input.clientMessageId
    const draftId = input.draftSessionId ?? id
    const previous = this.starts.get(id)
    if (previous) {
      if (previous.scheduled !== scheduled || previous.input.workspaceId !== input.workspaceId || previous.input.draftSessionId !== input.draftSessionId || !sameSelection(runSelection(previous.input), runSelection(input)) || previous.input.text !== input.text || previous.input.permissionMode !== input.permissionMode
        || !sameSubmissionSources(previous.input, input)) {
        throw new SessionSubmitError('busy', '此临时编号已用于另一条首次发送')
      }
      return previous.result
    }
    const history = this.options.store?.loadSession(draftId)
    if (history) {
      const run = history.runs[0]
      if (run?.kind !== 'task' || run.clientMessageId !== id || Boolean(run.scheduledRunId) !== scheduled || history.summary.workspaceId !== input.workspaceId
        || run.text !== input.text || run.firstPermissionMode !== input.permissionMode || !sameSelection(runSelection(run), runSelection(input))
        || !sameSubmissionSources(run, input)) {
        throw new SessionSubmitError('busy', '此临时编号已用于另一条首次发送')
      }
      return { session: run.firstTitle ? { ...history.summary, name: run.firstTitle } : history.summary, accepted: submissionReceipt(run) }
    }
    if (this.sessions.has(draftId)) throw new SessionSubmitError('busy', '此会话编号已被使用')
    if (!scheduled) {
      if (input.text.trim() === '/compact') throw new SessionSubmitError('invalid', '新会话没有可压缩的内容')
      const planArgument = planCommandArgument(input.text)
      if (planArgument === '' || planArgument === 'off') throw new SessionSubmitError('invalid', '请先创建会话，再开启计划模式')
    }
    const result = this.acceptFirst(input, submit)
    this.starts.set(id, { input, scheduled, result })
    try {
      const accepted = await result
      if (this.options.store && 'session' in accepted) this.starts.delete(id)
      return accepted
    } catch (error) { this.starts.delete(id); throw error }
  }

  private async acceptFirst(input: FirstMessage, submit: (session: T) => Promise<SubmissionAccepted | SubmissionHandled>): Promise<StartedSession> {
    const id = input.draftSessionId ?? input.clientMessageId
    const previous = this.drafts.get(id)
    if (previous && previous.workspaceId !== input.workspaceId) throw new SessionSubmitError('busy', '草稿属于另一个工作区')
    const pending = previous?.pending ?? this.createDraft(id, input)
    if (!previous) this.drafts.set(id, { workspaceId: input.workspaceId, pending })
    let draft: Draft<T> | undefined
    let submitting = false
    try {
      draft = await pending
      this.ensureOpen()
      if (draft.submitting || this.sessions.has(id)) throw new SessionSubmitError('busy', '草稿正在发送首条消息')
      submitting = draft.submitting = true
      const { session, summary } = draft
      const accepted = await submit(session)
      if (accepted.kind === 'handled') return { ...accepted, draftSessionId: id }
      if (!this.sessions.has(id)) {
        this.track(summary, session)
        this.drafts.delete(id)
        this.options.onStarted?.()
      }
      return { session: { ...summary }, accepted }
    } catch (error) {
      if (!previous && !this.sessions.has(id)) {
        this.drafts.delete(id)
        if (draft) await draft.close()
      }
      throw error
    } finally {
      if (submitting && draft) draft.submitting = false
    }
  }

  private async createDraft(id: string, input: FirstMessage): Promise<Draft<T>> {
    const resolveDirectory = await this.validateWorkspace(input.workspaceId)
    const permissionMode = input.permissionMode ?? await this.options.getDefaultPermissionMode?.() ?? 'normal'
    this.ensureOpen()
    const summary = this.newSummary(id, input.workspaceId)
    const store = this.options.store
    const session = this.options.createSession(resolveDirectory, store && {
      summary, store, first: () => this.newSummary(summary.id, summary.workspaceId),
    }, permissionMode, id)
    let closing: Promise<void> | undefined
    return { summary, session,
      close: () => closing ??= Promise.resolve().then(() => session.close?.()) }
  }

  private ensureOpen() {
    if (this.closing) throw new SessionSubmitError('closed', '服务正在关闭')
  }

  private async validateWorkspace(workspaceId: string): Promise<() => Promise<string>> {
    this.ensureOpen()
    const resolveDirectory = () => this.options.resolveDirectory(workspaceId)
    await resolveDirectory()
    return resolveDirectory
  }

  private newSummary(id: string, workspaceId: string): SessionSummary {
    return { id, workspaceId, name: '新会话', createdAt: new Date().toISOString() }
  }

  list(): SessionSummary[] {
    const summaries = this.options.store?.listSessions() ?? [...this.sessions.values()].map(({ summary }) => summary)
    return summaries.map(summary => {
      const session = this.sessions.get(summary.id)?.session
      if (!(session instanceof AgentSession)) return summary
      const { lastResult: _storedResult, ...rest } = summary
      const { activity, lastResult } = session.listActivity
      return { ...rest, ...(activity && { activity }), ...(lastResult && { lastResult }) }
    })
  }

  getPublic(sessionId: string): T | undefined {
    const summary = this.sessions.get(sessionId)?.summary ?? this.options.store?.readSessionSummary(sessionId)
    return summary?.subagent ? undefined : this.get(sessionId)
  }

  /** Null means the previous instance still owns resources for this ID. */
  tryAcquirePublic(sessionId: string): SessionLease<T> | null | undefined {
    this.ensureOpen()
    if (this.sessions.get(sessionId)?.closing) return null
    if (!this.getPublic(sessionId)) return undefined
    const entry = this.sessions.get(sessionId)!
    entry.holds++
    this.watch(entry)
    let held = true
    return { session: entry.session, release: () => {
      if (!held) return
      held = false
      entry.holds--
      this.watch(entry)
    } }
  }

  async acquirePublic(sessionId: string, signal: AbortSignal, restoring?: () => void): Promise<SessionLease<T> | undefined> {
    for (;;) {
      signal.throwIfAborted()
      const lease = this.tryAcquirePublic(sessionId)
      if (lease !== null) return lease
      restoring?.()
      await this.waitForRelease(this.sessions.get(sessionId)!, signal)
    }
  }

  private waitForRelease(entry: SessionEntry<T>, signal: AbortSignal): Promise<void> {
    signal.throwIfAborted()
    if (entry.cleanupFailure) return Promise.reject(entry.cleanupFailure.error)
    const waiters = entry.waiters ??= new Set()
    return new Promise<void>((resolve, reject) => {
      const finish = (failure?: CleanupFailure) => {
        waiters.delete(finish)
        signal.removeEventListener('abort', abort)
        if (failure) reject(failure.error)
        else resolve()
      }
      const abort = () => finish({ error: signal.reason })
      waiters.add(finish)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  private sessionDirectory(summary: SessionSummary): () => Promise<string> {
    const cwd = summary.subagent?.cwd
    return cwd ? async () => {
      const directory = await resolveSubagentDirectory(cwd)
      if (directory !== cwd) throw new Error(`子任务工作目录已变更：${cwd}`)
      return directory
    } : () => this.options.resolveDirectory(summary.workspaceId)
  }

  get(sessionId: string): T | undefined {
    const cached = this.sessions.get(sessionId)
    if (cached) return cached.closing ? undefined : cached.session
    const store = this.options.store
    const history = store?.loadSession(sessionId)
    if (!store || !history) return undefined
    const { summary } = history
    const session = this.options.createSession(this.sessionDirectory(summary), { store, summary, history }, undefined, summary.id)
    this.track(summary, session)
    void session.initialize?.()?.catch(() => undefined)
    return session
  }

  private track(summary: SessionSummary, session: T) {
    const entry = { summary, session, holds: 0 }
    this.sessions.set(summary.id, entry)
    this.watch(entry)
  }

  activityChanged(sessionId: string) {
    const entry = this.sessions.get(sessionId)
    if (!entry) return
    this.watch(entry)
    const root = entry.summary.subagent && this.sessions.get(entry.summary.subagent.parentSessionId)
    if (root) this.watch(root)
  }

  private active(entry: SessionEntry<T>) {
    const { id, subagent } = entry.summary
    const root = subagent?.parentSessionId ?? id
    if (entry.session.hasActiveWork?.() || this.options.hasBackgroundJobs?.(id)
      || this.subagents?.hasActiveWork(root)) return true
    return !subagent && [...this.sessions.values()].some(child =>
      child.summary.subagent?.parentSessionId === id
      && (child.session.hasActiveWork?.() || this.options.hasBackgroundJobs?.(child.summary.id)))
  }

  private watch(entry: SessionEntry<T>) {
    clearTimeout(entry.timer)
    // An in-memory session has no saved history to recover.
    if (!this.options.store || this.closing || entry.closing || this.sessions.get(entry.summary.id) !== entry) return
    if (entry.holds) {
      entry.idleSince = undefined
      return
    }
    const now = Date.now()
    const idleMs = this.options.idleMs ?? SESSION_IDLE_MS
    if (this.active(entry)) entry.idleSince = undefined
    else {
      entry.idleSince ??= now
      if (now - entry.idleSince >= idleMs) {
        void this.release(entry, 'idle').catch(error => console.error('会话回收未完成', error))
        return
      }
    }
    const delay = entry.idleSince === undefined ? ACTIVE_CHECK_MS : idleMs - (now - entry.idleSince)
    entry.timer = setTimeout(() => this.watch(entry), delay)
    entry.timer.unref()
  }

  private release(entry: SessionEntry<T>, reason: 'idle' | 'quit'): Promise<void> {
    clearTimeout(entry.timer)
    if (entry.closing) return entry.closing
    const { summary, session } = entry
    entry.closing = Promise.resolve().then(async () => {
      const results = await Promise.allSettled([
        Promise.resolve().then(() => session.close?.(reason)),
        this.releaseTools(summary.id, session),
      ])
      const failed = results.find(result => result.status === 'rejected')
      if (failed) throw failed.reason
      if (this.sessions.get(summary.id) === entry) this.sessions.delete(summary.id)
      if (reason === 'idle' && !this.closing) this.options.onReleased?.(summary.id)
    })
    const finish = (failure?: CleanupFailure) => {
      entry.cleanupFailure = failure
      for (const waiter of entry.waiters ?? []) waiter(failure)
    }
    void entry.closing.then(() => finish(), error => finish({ error }))
    return entry.closing
  }

  private async releaseTools(id: string, session: T) {
    for (;;) {
      try { await this.options.releaseTools?.(id, session); return }
      catch (error) {
        if (this.shutdown.signal.aborted) throw error
        console.error('会话工具清理失败，将重试', id, error)
        await new Promise<void>(resolve => setTimeout(resolve, ACTIVE_CHECK_MS).unref())
      }
    }
  }

  recoverGoals() {
    for (const id of this.options.store?.listGoalRecoverySessions() ?? []) {
      if (this.closing) return
      try {
        const session = this.getPublic(id)
        if (session instanceof AgentSession) session.recoverGoalWork()
      } catch (error) { console.error('未能恢复会话目标', id, error) }
    }
  }

  freezeQueues() {
    for (const { session } of this.sessions.values()) session.freezeQueue?.()
  }

  close(): Promise<void> {
    return this.closing ??= Promise.resolve().then(async () => {
      this.shutdown.abort()
      this.freezeQueues()
      const results = await Promise.allSettled([
        this.subagents?.close(),
        ...[...this.sessions.values()].map(entry => this.release(entry, 'quit')),
        ...[...this.drafts.values()].map(async ({ pending }) => {
          const draft = await pending.catch(() => undefined)
          await draft?.close()
        }),
      ])
      await this.options.closeTools?.()
      const failed = results.find(result => result.status === 'rejected')
      if (failed?.status === 'rejected') throw failed.reason
    })
  }
}
