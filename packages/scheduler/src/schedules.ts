import { randomUUID } from 'node:crypto'
import { isScheduleInput } from './schedule-input.js'
import type { ScheduledPlan, ScheduledRun, ScheduleStore } from './schedule-store.js'
import { nextScheduleTime, parseSchedule } from './schedule-time.js'

export class ScheduleError extends Error {
  constructor(readonly status: 400 | 404, message: string, readonly errorCode?: ScheduledRun['errorCode']) { super(message) }
}

type Owner = { sessionId: string; workspaceId: string; runId: string }

function checkedPrompt(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 32_000) throw new ScheduleError(400, 'Provide a valid schedule prompt')
  return value.trim()
}

function checkedSchedule(value: unknown) {
  const rule = parseSchedule(value)
  if (!rule) throw new ScheduleError(400, 'Provide a valid time and recurrence. Use daily, weekdays, or selected weekdays.')
  return rule
}

function onlyFields(value: Record<string, unknown>, fields: string[]) {
  if (Object.keys(value).some(key => !fields.includes(key))) throw new ScheduleError(400, 'The schedule has unknown or read-only fields')
}

export class Schedules {
  constructor(
    private readonly store: ScheduleStore,
    private readonly now: () => number,
    private readonly changed: () => void,
  ) {}

  list() { return this.store.list() }

  runs(id: string) {
    this.livePlan(id)
    return this.store.runs(id)
  }

  private livePlan(id: string): ScheduledPlan {
    const plan = this.store.get(id)
    if (!plan || plan.deleted) throw new ScheduleError(404, 'The schedule is unavailable')
    return plan
  }

  private create(owner: Owner, input: Record<string, unknown>) {
    onlyFields(input, ['action', 'prompt', 'schedule'])
    const prompt = checkedPrompt(input.prompt)
    const schedule = checkedSchedule(input.schedule)
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    const id = randomUUID()
    const saved = this.store.create({
      id, sessionId: owner.sessionId, workspaceId: owner.workspaceId, creationRunId: owner.runId, prompt, schedule, timezone,
      sessionMode: 'reuse', status: 'enabled', nextRunAt: nextScheduleTime(schedule, timezone, this.now()),
    })
    if (saved.id === id) this.changed()
    return { ...saved, outcome: saved.deleted ? 'deleted' : saved.id === id ? 'created' : 'existing' }
  }

  manageFromChat(owner: Owner, input: unknown) {
    if (!isScheduleInput(input)) throw new ScheduleError(400, 'Provide a valid schedule action')
    if (input.action === 'create') return this.create(owner, input)

    const current = this.store.findForSession(owner.sessionId)
    if (!current || current.workspaceId !== owner.workspaceId || ('id' in input && current.id !== input.id)) {
      throw new ScheduleError(404, 'This session does not own the requested schedule')
    }
    const { id: _id, ...patch } = input
    if (patch.action === 'delete') {
      onlyFields(patch, ['action'])
      return { ...this.remove(current.id), outcome: 'deleted' }
    }
    return { ...this.edit(current.id, patch), outcome: 'updated' }
  }

  edit(id: string, input: unknown): ScheduledPlan {
    if (!isScheduleInput(input)) throw new ScheduleError(400, 'Provide a valid schedule action')
    const plan = this.livePlan(id)
    let invalidateReason: string | undefined
    switch (input.action) {
      case 'pause':
        onlyFields(input, ['action'])
        plan.status = 'paused'
        plan.nextRunAt = null
        invalidateReason = '计划已暂停'
        break
      case 'resume':
        onlyFields(input, ['action'])
        if (plan.status === 'paused') {
          plan.status = 'enabled'
          plan.nextRunAt = nextScheduleTime(plan.schedule, plan.timezone, this.now())
        }
        break
      case 'update': {
        onlyFields(input, ['action', 'prompt', 'schedule', 'sessionMode'])
        if ('prompt' in input) plan.prompt = checkedPrompt(input.prompt)
        if ('sessionMode' in input) {
          if (input.sessionMode !== 'reuse' && input.sessionMode !== 'new') throw new ScheduleError(400, 'Invalid schedule session mode')
          plan.sessionMode = input.sessionMode
        }
        if ('schedule' in input) {
          const schedule = checkedSchedule(input.schedule)
          if (JSON.stringify(schedule) !== JSON.stringify(plan.schedule)) {
            plan.schedule = schedule
            if (plan.status === 'enabled') plan.nextRunAt = nextScheduleTime(schedule, plan.timezone, this.now())
            invalidateReason = '日程已修改'
          }
        }
        break
      }
      default: throw new ScheduleError(400, 'Invalid schedule action')
    }
    const saved = this.store.update(plan, invalidateReason)
    this.changed()
    return saved
  }

  remove(id: string): ScheduledPlan {
    const plan = this.livePlan(id)
    const saved = this.store.update({ ...plan, deleted: true, nextRunAt: null }, '计划已删除')
    this.changed()
    return saved
  }
}
