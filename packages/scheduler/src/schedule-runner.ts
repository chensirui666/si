import type { ScheduledRun, ScheduledSubmission, ScheduleStore } from './schedule-store.js'
import { nextScheduleTime } from './schedule-time.js'
import { ScheduleError } from './schedules.js'

type Options = {
  store: ScheduleStore
  now(): number
  hold?(run: ScheduledRun): (() => void) | undefined
  prepare(run: ScheduledRun): Promise<ScheduledSubmission>
  submit(run: ScheduledRun, signal: AbortSignal): Promise<void>
  classifyError(error: unknown): 'busy' | 'unconfirmed' | undefined
  changed(): void
  report(error: unknown): void
}

export class ScheduleRunner {
  private interval?: ReturnType<typeof setInterval>
  private scanning?: Promise<void>
  private scanRequested = false
  private readonly shutdown = new AbortController()
  private recovering = true
  // The session can still be running its settled hook after saving the terminal result.
  private readonly active = new Map<string, string>()

  constructor(private readonly options: Options) {}

  async start() {
    await this.scan()
    if (this.shutdown.signal.aborted || this.interval) return
    this.interval = setInterval(() => { void this.scan() }, 60_000)
    this.interval.unref()
  }

  scan(): Promise<void> {
    if (this.shutdown.signal.aborted) return Promise.resolve()
    return this.scanning ??= Promise.resolve().then(async () => {
      try {
        do {
          this.scanRequested = false
          await this.tick().catch(this.options.report)
        } while (this.scanRequested && !this.shutdown.signal.aborted)
      } finally { this.scanning = undefined }
    })
  }

  rescan() {
    this.scanRequested = true
    void this.scan()
  }

  finished(runId: string) {
    for (const [scheduleId, activeId] of this.active) {
      if (activeId !== runId) continue
      this.active.delete(scheduleId)
      this.options.changed()
      break
    }
  }

  async stop() {
    this.shutdown.abort()
    clearInterval(this.interval)
    await this.scanning
  }

  private async tick() {
    if (this.shutdown.signal.aborted) return
    const { store, changed, report } = this.options
    const now = this.options.now()
    if (store.recover(now, this.recovering)) changed()
    this.recovering = false
    const deferred = new Set<string>()
    for (const run of store.pending()) {
      if (this.shutdown.signal.aborted) return
      try {
        if (!await this.deliver(run)) deferred.add(run.scheduleId)
      } catch (error) { report(error) }
    }
    for (const plan of store.due(now)) {
      if (this.shutdown.signal.aborted) return
      try {
        const run = store.claim(plan, nextScheduleTime(plan.schedule, plan.timezone, now), now)
        if (run) {
          changed()
          if (deferred.has(run.scheduleId)) {
            store.settle(run.id, 'skipped', '上一轮尚未结束')
            changed()
          } else await this.deliver(run)
        }
      } catch (error) { report(error) }
    }
  }

  private async deliver(run: ScheduledRun): Promise<boolean> {
    const { store, changed } = this.options
    if (this.active.has(run.scheduleId)) {
      store.settle(run.id, 'skipped', '上一轮尚未结束')
      changed()
      return true
    }

    let preparing = true
    let release: (() => void) | undefined
    try {
      if (this.options.hold) {
        release = this.options.hold(run)
        if (!release) return false
      }
      const submission = await this.options.prepare(run)
      if (this.shutdown.signal.aborted || !store.prepare(run.id, submission)) return true
      preparing = false
      this.active.set(run.scheduleId, run.id)
      await this.options.submit({ ...run, submission }, this.shutdown.signal)
    } catch (error) {
      this.active.delete(run.scheduleId)
      if (this.shutdown.signal.aborted) return true
      const reason = error instanceof ScheduleError && error.errorCode ? error.errorCode
        : error instanceof Error ? error.message : '无法提交定时任务'
      const kind = this.options.classifyError(error)
      if (kind === 'busy') {
        store.settle(run.id, 'skipped', '会话正在处理其他消息')
      } else if (!preparing && kind === 'unconfirmed') {
        store.settle(run.id, 'unknown', reason)
      } else {
        store.settle(run.id, 'failed', reason)
      }
    } finally { release?.() }
    changed()
    return true
  }
}
