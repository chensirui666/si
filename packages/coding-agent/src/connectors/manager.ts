import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import type { McpManager } from '../mcp/manager.js'
import { builtInApps, type AppConnectionCancel, type AppConnectionError, type AppConnectionProgress, type AppConnectionStart, type AppConnectionView, type AppId, type BuiltInApp } from './apps.js'
import { createComposioProvider, type ComposioProvider } from './composio.js'
import { AppConnectionStore, emptyApp, type AppRecord, type Binding, type CloudSession, type ProjectKey } from './store.js'

type Attempt = {
  id: string
  project: ProjectKey
  controller: AbortController
  progress: AppConnectionProgress
  timer?: NodeJS.Timeout
  pollWake?: AbortController
  finishing?: Promise<void>
}
type ManagedMcp = Pick<McpManager, 'registerManagedServer' | 'connectManagedServer' | 'invalidateManagedServer' | 'unregisterManagedServer' | 'stageManagedServer'>

export type AppConnectionOptions = {
  provider?: (apiKey: string) => ComposioProvider
  pollMs?: number
  authorizationTimeoutMs?: number
}

const serverId = (id: AppId) => 'app-' + id
const activationVersion = (record: AppRecord) => record.activationVersion ?? 0
function archiveSession(record: AppRecord) {
  if (record.session) record.cleanup.push(record.session)
  delete record.session
}
function forgetPendingSession(record: AppRecord, sessionId: string) {
  record.pendingSessions = record.pendingSessions?.filter(session => session.id !== sessionId)
  if (!record.pendingSessions?.length) delete record.pendingSessions
}
const notReady = () => new Error('当前应用连接不可用。')

export class AppConnections {
  private readonly store: AppConnectionStore
  private readonly provider: (apiKey: string) => ComposioProvider
  private readonly attempts = new Map<AppId, Attempt>()
  private readonly completedSwitches = new Map<AppId, string>()
  private readonly cancelled = new Set<string>()
  private readonly disabling = new Set<AppId>()
  private readonly errors = new Map<AppId, AppConnectionError>()
  private readonly syncing = new Map<string, Promise<void>>()
  private readonly recoveries = new Map<AppId, AbortController>()
  private readonly cleaning = new Map<AppId, Promise<void>>()
  private readonly revoking = new Map<AppId, Promise<AppConnectionView>>()
  private readonly drains = new Map<string, Promise<void>>()
  private readonly lifetime = new AbortController()

  constructor(directory: string, private readonly mcp: ManagedMcp, private readonly options: AppConnectionOptions = {}) {
    this.store = new AppConnectionStore(directory)
    this.provider = options.provider ?? createComposioProvider
  }

  async start() {
    await this.store.load()
    if (builtInApps.some(app => this.store.get(app.id).pendingSessions?.length)) {
      await this.store.update(state => {
        for (const record of Object.values(state.apps)) {
          if (!record.pendingSessions?.length) continue
          record.cleanup.push(...record.pendingSessions)
          delete record.pendingSessions
        }
        return true
      })
    }
    for (const app of builtInApps) {
      const record = this.store.get(app.id)
      if (record.binding) this.register(app, record.binding, record.enabled)
      if (record.enabled) void this.prepare(app).catch(() => {})
      if (record.cleanup.length) void this.clean(app).catch(() => {})
    }
  }

  async close() {
    this.lifetime.abort()
    for (const app of builtInApps) this.stopAttempt(app.id)
    // A Session create already sent upstream may still return an ID we need to keep for cleanup.
    await Promise.allSettled([
      ...this.syncing.values(), ...this.cleaning.values(), ...this.revoking.values(),
    ])
  }

  settings() {
    return { configured: this.store.state.project !== undefined }
  }

  async setKey(apiKey: string) {
    if (await this.store.setKey(apiKey.trim(), this.attempts.keys())) {
      for (const app of builtInApps) {
        this.stopAttempt(app.id)
        this.invalidateRecovery(app.id)
        const error = this.errors.get(app.id)
        if (error === 'configuration_required' || error === 'connection_failed') this.errors.delete(app.id)
        this.mcp.invalidateManagedServer(serverId(app.id))
      }
    }
    return this.settings()
  }

  list(): AppConnectionView[] {
    return builtInApps.map(app => this.view(app))
  }

  async connect(app: BuiltInApp, attemptId: string, replaceAccount: boolean): Promise<AppConnectionStart> {
    await this.attempts.get(app.id)?.finishing?.catch(() => {})
    const project = this.store.state.project
    const record = this.store.get(app.id)
    if (record.disconnectPending || this.revoking.has(app.id) || this.disabling.has(app.id) || this.cancelled.has(attemptId)) return { app: this.view(app) }
    if (!project) {
      this.errors.set(app.id, 'configuration_required')
      return { app: this.view(app) }
    }
    const interrupted = this.attempts.has(app.id)
    this.stopAttempt(app.id)
    this.errors.delete(app.id)
    const attempt: Attempt = { id: attemptId, project, controller: new AbortController(), progress: { phase: 'starting' } }
    this.attempts.set(app.id, attempt)
    const check = () => this.checkAttempt(app, attempt)
    try {
      if (!replaceAccount && record.enabled && record.binding) {
        await this.prepare(app)
        check()
        this.stopAttempt(app.id)
        return { app: this.view(app) }
      }
      if (record.cleanup.length && !replaceAccount) await this.clean(app)
      check()
      if (this.store.get(app.id).cleanup.length && !replaceAccount) {
        this.failAttempt(app, attempt, 'cleanup_failed')
        return { app: this.view(app) }
      }

      const vendor = this.provider(project.apiKey)
      const userId = this.store.state.userId
      let accountId: string | undefined
      let authConfigId = record.binding?.authConfigId
      if (!replaceAccount && record.binding && await vendor.accountActive(userId, app.toolkit, record.binding.authConfigId, record.binding.accountId)) {
        accountId = record.binding.accountId
      } else {
        check()
        authConfigId = await vendor.authConfig(app)
        check()
        // An ambiguous set of accounts needs explicit consent.
        if (!replaceAccount && !interrupted && !record.binding && !record.requireAuthorization) {
          const accounts = await vendor.activeAccounts(userId, app.toolkit, authConfigId)
          if (accounts.length === 1) accountId = accounts[0]
        }
      }
      check()
      if (!authConfigId) throw notReady()
      if (accountId) {
        await this.activate(app, attempt, authConfigId, accountId)
        return { app: this.view(app) }
      }

      if (!record.binding && !record.requireAuthorization) {
        // An unfinished hosted grant must not be picked up by the next attempt or after a restart.
        await this.store.update(state => {
          this.checkAttempt(app, attempt, state.project)
          const current = state.apps[app.id] ??= emptyApp()
          if (current.binding || current.requireAuthorization) return false
          current.requireAuthorization = true
          return true
        })
        check()
      }
      const link = await vendor.link(userId, authConfigId)
      check()
      void this.poll(app, attempt, vendor, authConfigId, link.accountId)
      return { app: this.view(app), authorization: { attemptId, url: link.url } }
    } catch {
      this.failAttempt(app, attempt)
      return { app: this.view(app) }
    }
  }

  async cancel(app: BuiltInApp, attemptId: string): Promise<AppConnectionCancel> {
    this.cancelled.add(attemptId)
    if (this.cancelled.size > 256) this.cancelled.delete(this.cancelled.values().next().value!)
    const attempt = this.attempts.get(app.id)
    const reply = (): AppConnectionCancel => ({ app: this.view(app),
      ...(this.completedSwitches.get(app.id) === attemptId && { outcome: 'already_switched' }) })
    if (attempt?.id !== attemptId) return reply()
    // Once tools are ready, let the local enable receipt settle before acknowledging cancellation.
    if (attempt.finishing) await attempt.finishing.catch(() => {})
    if (this.attempts.get(app.id) !== attempt) return reply()
    this.stopAttempt(app.id)
    await this.store.update(state => {
      const record = state.apps[app.id] ??= emptyApp()
      if (record.binding) return false
      record.requireAuthorization = true
      return true
    })
    return reply()
  }

  authorizationClosed(app: BuiltInApp, attemptId: string) {
    const attempt = this.attempts.get(app.id)
    if (attempt?.id === attemptId && attempt.progress.phase === 'authorizing') {
      // Cross-site isolation can make an open popup appear closed. Wake the check without changing the deadline.
      attempt.pollWake?.abort()
    }
    return this.view(app)
  }

  async disable(app: BuiltInApp) {
    if (this.disabling.has(app.id) || this.revoking.has(app.id)) return this.view(app)
    this.disabling.add(app.id)
    try {
      const finishing = this.attempts.get(app.id)?.finishing
      if (finishing) await finishing.catch(() => {})
      this.stopAttempt(app.id)
      this.invalidateRecovery(app.id)
      this.errors.delete(app.id)
      const current = this.store.get(app.id)
      this.withdraw(app, current.session)
      await this.store.update(state => {
        const record = state.apps[app.id]
        if (!record) return false
        if (record.enabled || record.session) record.activationVersion = activationVersion(record) + 1
        record.enabled = false
        archiveSession(record)
        return true
      })
      const binding = this.store.get(app.id).binding
      if (binding) this.register(app, binding, false)
      void this.clean(app).catch(() => {})
      return this.view(app)
    } finally {
      this.disabling.delete(app.id)
    }
  }

  disconnect(app: BuiltInApp): Promise<AppConnectionView> {
    if (this.disabling.has(app.id)) return Promise.resolve(this.view(app))
    const running = this.revoking.get(app.id)
    if (running) return running
    const pending = this.revoke(app).finally(() => this.revoking.delete(app.id))
    this.revoking.set(app.id, pending)
    return pending
  }

  async retryCleanup(app: BuiltInApp) {
    await this.clean(app)
    return this.view(app)
  }

  private view(app: BuiltInApp): AppConnectionView {
    const record = this.store.get(app.id)
    const revoking = this.revoking.has(app.id)
    const disconnectPending = record.disconnectPending || (!!record.binding && revoking)
    const error = disconnectPending && !revoking ? 'revoke_failed' : this.errors.get(app.id)
    const attempt = disconnectPending ? undefined : this.attempts.get(app.id)
    const status = disconnectPending ? 'disconnect_pending' : attempt ? 'connecting'
      : record.enabled ? 'enabled' : record.binding && error !== 'connection_failed' ? 'disabled' : 'disconnected'
    return {
      id: app.id, name: app.name, status, enabled: record.enabled, hasAccount: !!record.binding, cleanupPending: !!record.cleanup.length,
      ...(attempt && { attemptId: attempt.id, progress: attempt.progress }), ...(error && { error }),
    }
  }

  private awaitAuthorization(app: BuiltInApp, attempt: Attempt, progress: Extract<AppConnectionProgress, { expiresAt: number }>) {
    clearTimeout(attempt.timer)
    attempt.progress = progress
    attempt.timer = setTimeout(() => this.expireAuthorization(app, attempt), Math.max(0, progress.expiresAt - Date.now())).unref()
  }

  private expireAuthorization(app: BuiltInApp, attempt: Attempt) {
    this.failAttempt(app, attempt, 'authorization_expired')
  }

  private async poll(app: BuiltInApp, attempt: Attempt, vendor: ComposioProvider, authConfigId: string, accountId: string) {
    this.awaitAuthorization(app, attempt, { phase: 'authorizing', expiresAt: Date.now() + (this.options.authorizationTimeoutMs ?? 120_000) })
    const signal = attempt.controller.signal
    try {
      for (;;) {
        const wake = attempt.pollWake = new AbortController()
        try {
          await wait(this.options.pollMs ?? 1_500, undefined, { signal: AbortSignal.any([signal, wake.signal]), ref: false })
        } catch (error) {
          if (!wake.signal.aborted) throw error
        } finally {
          delete attempt.pollWake
        }
        signal.throwIfAborted()
        this.checkAttempt(app, attempt)
        const active = await vendor.accountActive(this.store.state.userId, app.toolkit, authConfigId, accountId, signal)
        signal.throwIfAborted()
        if ('expiresAt' in attempt.progress && Date.now() >= attempt.progress.expiresAt) return this.expireAuthorization(app, attempt)
        if (!active) continue
        await this.activate(app, attempt, authConfigId, accountId)
        return
      }
    } catch {
      this.failAttempt(app, attempt)
    }
  }

  private async activate(app: BuiltInApp, attempt: Attempt, authConfigId: string, accountId: string) {
    this.checkAttempt(app, attempt)
    clearTimeout(attempt.timer)
    attempt.progress = { phase: 'preparing' }
    const previous = this.store.get(app.id)
    const same = previous.binding?.accountId === accountId && previous.binding.authConfigId === authConfigId
    const binding = {
      accountId, authConfigId, credentialRef: same ? previous.binding!.credentialRef : randomUUID(), keyVersion: attempt.project.version,
    }
    const version = activationVersion(previous)
    if (!previous.binding) {
      await this.store.update(state => {
        this.checkAttempt(app, attempt, state.project)
        const record = state.apps[app.id] ??= emptyApp()
        if (record.binding || activationVersion(record) !== version || record.disconnectPending) throw notReady()
        record.binding = binding
        delete record.requireAuthorization
        return true
      })
    }
    this.checkAttempt(app, attempt)
    const previousRef = previous.binding?.credentialRef ?? binding.credentialRef
    const operation = this.stageActivation(app, attempt, binding, previousRef, version)
    const key = [app.id, attempt.project.version, binding.credentialRef, version, attempt.id].join('/')
    this.syncing.set(key, operation)
    try { await operation }
    finally { this.syncing.delete(key) }
  }

  private async stageActivation(app: BuiltInApp, attempt: Attempt, binding: Binding, previousRef: string, version: number) {
    const project = attempt.project
    const signal = AbortSignal.any([attempt.controller.signal, this.lifetime.signal])
    const vendor = this.provider(project.apiKey)
    const connection = await vendor.createSession(this.store.state.userId, app.toolkit, binding.authConfigId, binding.accountId)
    const session = { id: connection.id, keyVersion: project.version, credentialRef: binding.credentialRef, authConfigId: binding.authConfigId }
    let candidate: Awaited<ReturnType<ManagedMcp['stageManagedServer']>> | undefined
    let oldSession: CloudSession | undefined
    let published = false
    try {
      // A restart can reclaim the candidate without treating it as the bound account.
      await this.store.update(state => {
        const record = state.apps[app.id] ??= emptyApp()
        if (state.project?.version !== project.version) state.previousKeys[project.version] = project.apiKey
        record.pendingSessions ??= []
        record.pendingSessions.push(session)
        return true
      })
      this.checkAttempt(app, attempt)
      candidate = await this.mcp.stageManagedServer({ id: serverId(app.id), name: app.name, credentialRef: binding.credentialRef },
        () => this.prepare(app), connection, signal)
      this.checkAttempt(app, attempt)
      const prepared = candidate
      attempt.finishing = this.store.update(state => {
        this.checkAttempt(app, attempt, state.project)
        const record = state.apps[app.id]
        if (!record || record.binding?.credentialRef !== previousRef || activationVersion(record) !== version
            || record.disconnectPending) throw notReady()
        prepared.checkReady()
        oldSession = record.session
        archiveSession(record)
        forgetPendingSession(record, session.id)
        record.binding = binding
        record.session = session
        record.activationVersion = version + 1
        record.enabled = true
        delete record.requireAuthorization
        return true
      }, () => {
        published = true
        this.invalidateRecovery(app.id)
        this.trackDrain(oldSession, prepared.publish())
        if (binding.credentialRef !== previousRef) this.completedSwitches.set(app.id, attempt.id)
        if (this.attempts.get(app.id) === attempt) this.stopAttempt(app.id)
      })
      await attempt.finishing
    } finally {
      if (!published) {
        await candidate?.discard()
        await this.store.update(state => {
          const record = state.apps[app.id] ??= emptyApp()
          if (state.project?.version !== project.version) state.previousKeys[project.version] = project.apiKey
          forgetPendingSession(record, session.id)
          if (!record.cleanup.some(item => item.id === session.id)) record.cleanup.push(session)
          return true
        })
      }
      if (!this.lifetime.signal.aborted) void this.clean(app).catch(() => {})
    }
  }

  private register(app: BuiltInApp, binding: Binding, enabled: boolean) {
    this.mcp.registerManagedServer({ id: serverId(app.id), name: app.name, credentialRef: binding.credentialRef, enabled },
      () => this.prepare(app))
  }

  private prepare(app: BuiltInApp): Promise<void> {
    const record = this.store.get(app.id)
    const project = this.store.state.project
    const binding = record.binding
    if (!binding || !project || !record.enabled || this.disabling.has(app.id) || this.revoking.has(app.id)) return Promise.reject(notReady())
    const version = activationVersion(record)
    const operation = [app.id, project.version, binding.credentialRef, version].join('/')
    const pending = this.syncing.get(operation)
    if (pending) return pending
    const controller = new AbortController()
    this.recoveries.set(app.id, controller)
    const result = this.sync(app, project, binding, version, AbortSignal.any([controller.signal, this.lifetime.signal])).finally(() => {
      this.syncing.delete(operation)
      if (this.recoveries.get(app.id) === controller) this.recoveries.delete(app.id)
    })
    this.syncing.set(operation, result)
    return result
  }

  private invalidateRecovery(id: AppId) {
    const controller = this.recoveries.get(id)
    this.recoveries.delete(id)
    controller?.abort()
  }

  private async sync(app: BuiltInApp, project: ProjectKey, binding: Binding, version: number, signal: AbortSignal) {
    const check = (currentProject = this.store.state.project, record = this.store.get(app.id)) => {
      signal.throwIfAborted()
      if (currentProject?.version !== project.version || record.binding?.credentialRef !== binding.credentialRef
        || activationVersion(record) !== version || record.disconnectPending || !record.enabled) throw notReady()
    }
    check()
    const vendor = this.provider(project.apiKey)
    const recorded = this.store.get(app.id).session
    if (!await vendor.accountActive(this.store.state.userId, app.toolkit, binding.authConfigId, binding.accountId, signal)) {
      throw notReady()
    }
    check()
    const expected = { userId: this.store.state.userId, toolkit: app.toolkit, authConfigId: binding.authConfigId, accountId: binding.accountId }
    const restored = recorded?.credentialRef === binding.credentialRef ? await vendor.restoreSession(recorded.id, expected) : undefined
    check()
    const connection = restored ?? await vendor.createSession(expected.userId, expected.toolkit, expected.authConfigId, expected.accountId)
    const session = { id: connection.id, keyVersion: project.version, credentialRef: binding.credentialRef, authConfigId: binding.authConfigId }
    try {
      await this.store.update(state => {
        const record = state.apps[app.id] ?? emptyApp()
        check(state.project, record)
        if (record.session?.id !== recorded?.id) throw notReady()
        record.session = session
        record.binding = { ...binding, keyVersion: project.version }
        return true
      })
    } catch (error) {
      if (!restored) {
        await this.store.update(state => {
          const record = state.apps[app.id] ??= emptyApp()
          if (record.session?.id === session.id || record.cleanup.some(item => item.id === session.id)) return false
          if (state.project?.version !== project.version) state.previousKeys[project.version] = project.apiKey
          record.cleanup.push(session)
          return true
        })
        if (!this.lifetime.signal.aborted) void this.clean(app).catch(() => {})
      }
      throw error
    }
    check()
    if (this.store.get(app.id).session?.id !== session.id) throw notReady()
    await this.mcp.connectManagedServer(serverId(app.id), binding.credentialRef, connection, signal)
    check()
  }

  private withdraw(app: BuiltInApp, session?: CloudSession) {
    this.trackDrain(session, this.mcp.unregisterManagedServer(serverId(app.id)))
  }

  private trackDrain(session: CloudSession | undefined, drained: Promise<void>) {
    if (session) {
      this.drains.set(session.id, drained)
      void drained.finally(() => {
        if (this.drains.get(session.id) === drained) this.drains.delete(session.id)
      }).catch(() => {})
    } else {
      void drained.catch(() => {})
    }
  }

  private clean(app: BuiltInApp): Promise<void> {
    const running = this.cleaning.get(app.id)
    if (running) return running
    const pending = this.deleteSessions(app).finally(() => this.cleaning.delete(app.id))
    this.cleaning.set(app.id, pending)
    return pending
  }

  private async deleteSessions(app: BuiltInApp) {
    try {
      for (let session = this.store.get(app.id).cleanup[0]; session; session = this.store.get(app.id).cleanup[0]) {
        await this.drains.get(session.id)
        this.lifetime.signal.throwIfAborted()
        const vendor = await this.owningProvider(app, session.keyVersion, session.authConfigId)
        this.lifetime.signal.throwIfAborted()
        await vendor.deleteSession(session.id)
        await this.store.update(state => {
          const record = state.apps[app.id]!
          record.cleanup = record.cleanup.filter(item => item.id !== session.id)
          return true
        })
      }
      if (this.errors.get(app.id) === 'cleanup_failed') this.errors.delete(app.id)
    } catch {
      this.errors.set(app.id, 'cleanup_failed')
    }
  }

  private async revoke(app: BuiltInApp) {
    const finishing = this.attempts.get(app.id)?.finishing
    if (finishing) await finishing.catch(() => {})
    this.stopAttempt(app.id)
    this.invalidateRecovery(app.id)
    this.errors.delete(app.id)
    const { binding, session } = this.store.get(app.id)
    if (!binding) return this.view(app)
    this.withdraw(app, session)
    await this.store.update(state => {
      const record = state.apps[app.id]!
      if (!record.disconnectPending) record.activationVersion = activationVersion(record) + 1
      record.enabled = false
      record.disconnectPending = true
      archiveSession(record)
      return true
    })
    try {
      await this.clean(app)
      this.lifetime.signal.throwIfAborted()
      const vendor = await this.owningProvider(app, binding.keyVersion, binding.authConfigId)
      this.lifetime.signal.throwIfAborted()
      await vendor.disconnect(binding.accountId, app.auth)
      await this.store.update(state => {
        const record = state.apps[app.id]!
        delete record.binding
        delete record.disconnectPending
        record.requireAuthorization = true
        return true
      })
      if (this.errors.get(app.id) === 'revoke_failed') this.errors.delete(app.id)
      if (app.toolkit.startsWith('google') || app.toolkit === 'gmail' || app.toolkit === 'youtube') {
        for (const other of builtInApps) {
          if (other.id === app.id || !this.store.get(other.id).enabled) continue
          if (other.toolkit.startsWith('google') || other.toolkit === 'gmail' || other.toolkit === 'youtube') {
            this.mcp.invalidateManagedServer(serverId(other.id))
          }
        }
      }
    } catch {
      this.errors.set(app.id, 'revoke_failed')
    }
    return this.view(app)
  }

  private async owningProvider(app: BuiltInApp, keyVersion: string, authConfigId: string) {
    const current = this.store.state.project
    if (current && current.version !== keyVersion) {
      try {
        const vendor = this.provider(current.apiKey)
        if (await vendor.ownsAuthConfig(app.toolkit, authConfigId)) return vendor
      } catch { /* Only a positive match can authorize cleanup with a different key. */ }
    }
    const key = this.store.projectKey(keyVersion)
    if (!key) throw notReady()
    return this.provider(key)
  }

  private checkAttempt(app: BuiltInApp, attempt: Attempt, project = this.store.state.project) {
    this.lifetime.signal.throwIfAborted()
    if (this.attempts.get(app.id) !== attempt || attempt.project.version !== project?.version) throw notReady()
  }

  private stopAttempt(id: AppId) {
    const attempt = this.attempts.get(id)
    this.attempts.delete(id)
    if (!attempt) return
    clearTimeout(attempt.timer)
    attempt.controller.abort()
  }

  private failAttempt(app: BuiltInApp, attempt: Attempt, error: AppConnectionError = 'connection_failed') {
    if (this.attempts.get(app.id) !== attempt) return
    this.stopAttempt(app.id)
    this.errors.set(app.id, error)
  }
}
