import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { CalendarClockIcon, ChevronDownIcon, CirclePauseIcon, CirclePlayIcon, EllipsisIcon, PencilIcon, PlayIcon, PlusIcon, Trash2Icon } from 'lucide-react'
import type { SchedulePatch, ScheduleView, SessionSummary, WorkspaceView } from '@agent-learning/server/protocol'
import { deleteSchedule, getSchedules, updateSchedule } from '../chat/client'
import type { ScheduleCreationDraft } from '../chat/drafts'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'
import { InlineFeedback, RegionFeedback, useToast } from './ui/feedback'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { SidebarDismiss, useSidebar } from './ui/sidebar'
import { Switch } from './ui/switch'
import { Textarea } from './ui/textarea'

const weekdays = [1, 2, 3, 4, 5, 6, 7]
const scheduleStatuses = ['enabled', 'paused'] as const
type ToggleChange = { action: 'pause' | 'resume'; checking: boolean; cause?: Notice }

function weekdayName(day: number, locale: string) {
  // January 1, 2024 was a Monday.
  return new Intl.DateTimeFormat(locale, { timeZone: 'UTC', weekday: 'short' }).format(Date.UTC(2024, 0, day))
}

function localTime(time: number, timezone: string, locale: string) {
  return new Intl.DateTimeFormat(locale, { timeZone: timezone, month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(time)
}

function frequency(rule: ScheduleView['schedule'], locale: string, t: TFunction) {
  if (rule.kind !== 'weekly') return t(`schedule.${rule.kind}`)
  const days = new Intl.ListFormat(locale).format(rule.weekdays.map(day => weekdayName(day, locale)))
  return t('schedule.weeklySummary', { days })
}

export function useScheduleCatalog(revision: number, active: boolean) {
  const { t } = useTranslation()
  const toast = useToast()
  const [view, setView] = useState<ScheduleView[]>()
  const [error, setError] = useState<Notice>()
  const [retry, setRetry] = useState(0)
  const [toggleChanges, setToggleChanges] = useState<Record<string, ToggleChange | undefined>>({})
  const changing = useRef(new Set<string>())
  useEffect(() => {
    if (!active) return
    const lifetime = new AbortController()
    const signal = AbortSignal.any([lifetime.signal, AbortSignal.timeout(10_000)])
    void getSchedules(signal).then(value => {
      if (lifetime.signal.aborted) return
      setView(value)
      setError(undefined)
    }).catch(failure => {
      if (!lifetime.signal.aborted) setError(errorNotice('schedule.readFailed', failure))
    })
    return () => lifetime.abort()
  }, [active, revision, retry])
  async function toggle(schedule: ScheduleView, onChanged: (saved?: ScheduleView) => void) {
    const { id } = schedule
    if (changing.current.has(id)) return
    changing.current.add(id)
    const previous = toggleChanges[id]
    const action = previous?.action ?? (schedule.status === 'enabled' ? 'pause' : 'resume')
    function setChange(value?: ToggleChange) {
      setToggleChanges(current => ({ ...current, [id]: value }))
    }
    function showFailure(cause: Notice) {
      toast([t('schedule.saveFailed'), cause.detail].filter(Boolean).join(' · '), { tone: 'error' })
    }
    let cause = previous?.cause
    setChange({ action, cause, checking: true })
    try {
      if (!cause) {
        try {
          onChanged(await updateSchedule(id, { action }))
          setChange()
          return
        } catch (failure) {
          cause = errorNotice('schedule.saveFailed', failure)
          if (!writeOutcomeUncertain(cause)) {
            showFailure(cause)
            setChange()
            onChanged()
            return
          }
        }
      }
      setChange({ action, cause, checking: true })
      const current = await getSchedules(AbortSignal.timeout(5000)).catch(() => undefined)
      if (!current) {
        setChange({ action, cause, checking: false })
        return
      }
      const saved = current.find(item => item.id === id)
      setChange()
      onChanged(saved)
      if (saved && saved.status !== (action === 'pause' ? 'paused' : 'enabled')) showFailure(cause)
    } finally {
      changing.current.delete(id)
    }
  }
  return { view, setView, error, retry: () => setRetry(value => value + 1), toggle, toggleChanges }
}

type CreateAction = { createDisabled: boolean; resumeCreation: boolean; onCreate(trigger: HTMLButtonElement): void }

export type ScheduleDialogRequest = { kind: 'edit' | 'delete'; schedule: ScheduleView; trigger: HTMLButtonElement | null }

type TaskActions = {
  onSelect(schedule: ScheduleView): void
  onRun(schedule: ScheduleView, onStarted: () => void): void
  onDialog(request: ScheduleDialogRequest): void
  onChanged(schedule?: ScheduleView): void
}

export function ScheduledTaskSidebar({ schedules, sessions, selectedId, onCreate, createDisabled, resumeCreation, runError, readError, retryRead,
  toggleTask, toggleChanges, onChanged, ...actions }: CreateAction & TaskActions & {
  schedules?: ScheduleView[]
  sessions: SessionSummary[] | null
  selectedId?: string
  runError?: { scheduleId: string; notice: Notice }
  readError?: Notice
  retryRead?: () => void
  toggleTask: ReturnType<typeof useScheduleCatalog>['toggle']
  toggleChanges: ReturnType<typeof useScheduleCatalog>['toggleChanges']
}) {
  const { t } = useTranslation()
  const titles = new Map(sessions?.map(session => [session.id, session.name]))
  return <>
    <SidebarDismiss>
      <Button type="button" variant="ghost" className="sidebar-section-action" disabled={createDisabled}
        onClick={event => onCreate(event.currentTarget)}><PlusIcon aria-hidden="true" /><span>{t(resumeCreation ? 'schedule.resumeCreation' : 'schedule.newTask')}</span></Button>
    </SidebarDismiss>
    <nav className="schedule-groups" aria-label={t('schedule.title')}>
      {readError && retryRead && <ScheduleCatalogReadFeedback error={readError} retry={retryRead} populated={!!schedules?.length} />}
      {scheduleStatuses.map(status => <section key={status} aria-label={t(`schedule.${status}`)}>
        <h2>{t(`schedule.${status}`)}</h2>
        <ul role="list">{schedules?.filter(row => row.status === status).map(row =>
          <ScheduledTaskRow key={row.id} schedule={row} title={titles.get(row.sessionId) || t('chat.title')}
            selected={row.id === selectedId} runError={runError?.scheduleId === row.id ? runError.notice : undefined}
            change={toggleChanges[row.id]} onToggle={() => { void toggleTask(row, onChanged) }} {...actions} />)}</ul>
      </section>)}
    </nav>
  </>
}

function ScheduledTaskRow({ schedule, title, selected, runError, onSelect, onRun, onDialog, change, onToggle }: Omit<TaskActions, 'onChanged'> & {
  schedule: ScheduleView
  title: string
  selected: boolean
  runError?: Notice
  change?: ToggleChange
  onToggle(): void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language
  const { dismissOnMobile } = useSidebar()
  const trigger = useRef<HTMLButtonElement>(null)
  const isEnabled = schedule.status === 'enabled'

  function openDialog(kind: ScheduleDialogRequest['kind']) {
    onDialog({ kind, schedule, trigger: trigger.current })
    dismissOnMobile()
  }

  return <li className="schedule-row" data-task-session-id={schedule.sessionId} data-selected={selected}>
    <SidebarDismiss>
      <Button type="button" className="schedule-list-button" variant="ghost"
        aria-current={selected ? 'true' : undefined} onClick={() => onSelect(schedule)}>
        <span className="sidebar-session-title" title={title}>{title}</span>
        <span className="schedule-meta">
          {schedule.nextRunAt !== null && <><time dateTime={new Date(schedule.nextRunAt).toISOString()}>{localTime(schedule.nextRunAt, schedule.timezone, locale)}</time> · </>}
          {frequency(schedule.schedule, locale, t)}
        </span>
      </Button>
    </SidebarDismiss>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} type="button" className="schedule-row-actions" variant="ghost" size="icon-sm"
          aria-label={t('schedule.actions', { name: title })} disabled={change?.checking}><EllipsisIcon aria-hidden="true" /></Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="schedule-row-menu">
        <DropdownMenuItem disabled={!!change} onSelect={onToggle}>
          {isEnabled ? <CirclePauseIcon aria-hidden="true" /> : <CirclePlayIcon aria-hidden="true" />}
          {t(isEnabled ? 'schedule.pause' : 'schedule.resume')}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => onRun(schedule, dismissOnMobile)}><PlayIcon aria-hidden="true" />{t('schedule.runNow')}</DropdownMenuItem>
        <DropdownMenuItem onSelect={() => openDialog('edit')}><PencilIcon aria-hidden="true" />{t('schedule.edit')}</DropdownMenuItem>
        <DropdownMenuItem variant="destructive" onSelect={() => openDialog('delete')}><Trash2Icon aria-hidden="true" />{t('schedule.delete')}</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {change?.cause ? <div className="schedule-entry-feedback feedback-with-action">
      <InlineFeedback tone="warning" role="status">{t(change.checking ? 'schedule.checkingChange' : 'schedule.unconfirmedChange')}</InlineFeedback>
      {!change.checking && <Button variant="outline" size="sm" onClick={onToggle}>{t('schedule.checkAgain')}</Button>}
    </div> : runError && <InlineFeedback className="schedule-entry-feedback" role="alert"><NoticeText notice={runError} /></InlineFeedback>}
  </li>
}

export function ScheduleCreationFeedback({ onOpen }: { onOpen(): void }) {
  const { t } = useTranslation()
  return <div className="feedback-with-action">
    <InlineFeedback tone="info" role="status">{t('schedule.creationReceived')}</InlineFeedback>
    <Button type="button" size="sm" variant="secondary" onClick={onOpen}>{t('schedule.openCreationChat')}</Button>
  </div>
}

export function ScheduleCatalogReadFeedback({ error, retry, populated = true }: { error: Notice; retry: () => void; populated?: boolean }) {
  const { t } = useTranslation()
  return <RegionFeedback notice={error} populated={populated} onRetry={retry} retryLabel={t('schedule.retry')} />
}

export function ScheduledTasks({ catalog, createDisabled, resumeCreation, onCreate, onOpenCreatedSession, restoringSelection }: CreateAction & {
  catalog: ReturnType<typeof useScheduleCatalog>
  onOpenCreatedSession?: () => void
  restoringSelection: boolean
}) {
  const { t } = useTranslation()
  const { open } = useSidebar()
  const { view: schedules, error, retry } = catalog
  const errorHere = !open && error
  return <main className="scheduled-tasks" aria-labelledby="scheduled-tasks-heading">
    <h1 className="sr-only" id="scheduled-tasks-heading">{t('schedule.title')}</h1>
    {errorHere && <ScheduleCatalogReadFeedback error={errorHere} retry={retry} populated={!!schedules?.length} />}
    {(restoringSelection || schedules === undefined) && !error && <p role="status">{t('schedule.loading')}</p>}
    {onOpenCreatedSession && <ScheduleCreationFeedback onOpen={onOpenCreatedSession} />}
    {!restoringSelection && (!errorHere || !!schedules?.length) && <div className="schedule-welcome">
      <span className="schedule-welcome-icon"><CalendarClockIcon aria-hidden="true" /></span>
      <h2>{t('schedule.welcome')}</h2>
      <p>{t('schedule.empty')}</p>
      <Button type="button" disabled={createDisabled} onClick={event => onCreate(event.currentTarget)}>
        <PlusIcon aria-hidden="true" />{t(resumeCreation ? 'schedule.resumeCreation' : 'schedule.createTask')}
      </Button>
    </div>}
  </main>
}

type TimingDraft = ScheduleCreationDraft['timing']

function toSchedule({ kind, time, days }: TimingDraft): ScheduleView['schedule'] {
  return kind === 'weekly' ? { kind, time, weekdays: days } : { kind, time }
}

const quarterHourTimes = Array.from({ length: 24 * 4 }, (_, index) => {
  const hour = String(Math.floor(index / 4)).padStart(2, '0')
  const minute = String((index % 4) * 15).padStart(2, '0')
  return `${hour}:${minute}`
})

function ScheduleTime({ time, timezone, disabled, onChange }: {
  time: string
  timezone: string
  disabled: boolean
  onChange(time: string): void
}) {
  const { t } = useTranslation()
  const id = useId()
  const [editingTime, setEditingTime] = useState(false)
  const times = time && !quarterHourTimes.includes(time) ? [...quarterHourTimes, time].sort() : quarterHourTimes

  return <>
    <div className="schedule-field">
      <label htmlFor={`${id}-time`}>{t('schedule.time')}</label>
      <div className="schedule-time">
        <span id={`${id}-timezone`}>{timezone}</span>
        <Select value={editingTime ? 'custom' : time} disabled={disabled} onValueChange={value => {
          setEditingTime(value === 'custom')
          if (value !== 'custom') onChange(value)
        }}>
          <SelectTrigger id={`${id}-time`} aria-describedby={`${id}-timezone`}><SelectValue /></SelectTrigger>
          <SelectContent data-schedule-time="" align="end">
            <SelectItem value="custom">{t('schedule.customTimeOption')}</SelectItem>
            {times.map(value => <SelectItem value={value} key={value}>{value}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>
    </div>
    {editingTime && <div className="schedule-field">
      <label htmlFor={`${id}-custom`}>{t('schedule.customTime')}</label>
      <Input id={`${id}-custom`} type="time" value={time} required disabled={disabled}
        aria-describedby={`${id}-timezone`} onChange={event => onChange(event.target.value)} />
    </div>}
  </>
}

function ScheduleTiming({ timing, onChange, timezone, pending }: {
  timing: TimingDraft
  onChange(timing: TimingDraft): void
  timezone: string
  pending: boolean
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language
  const id = useId()
  const { kind, time, days } = timing
  return <>
    <div className="schedule-field">
      <label htmlFor={`${id}-kind`}>{t('schedule.repeats')}</label>
      <Select value={kind} disabled={pending} onValueChange={(value: TimingDraft['kind']) => onChange({ ...timing, kind: value })}>
        <SelectTrigger id={`${id}-kind`}><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="daily">{t('schedule.daily')}</SelectItem>
          <SelectItem value="weekdays">{t('schedule.weekdays')}</SelectItem>
          <SelectItem value="weekly">{t('schedule.weekly')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
    {kind === 'weekly' && <fieldset className="schedule-weekdays">
      <legend className="sr-only">{t('schedule.weekdaySelection')}</legend>
      {weekdays.map(day => {
        const checked = days.includes(day)
        return <Button key={day} type="button" variant={checked ? 'secondary' : 'ghost'} size="sm" aria-pressed={checked} disabled={pending}
          onClick={() => onChange({ ...timing, days: checked ? days.filter(item => item !== day) : [...days, day].sort() })}>
          {weekdayName(day, locale)}
        </Button>
      })}
      {!days.length && <p role="status" className="schedule-error">{t('schedule.weekdayRequired')}</p>}
    </fieldset>}
    <ScheduleTime time={time} timezone={timezone} disabled={pending} onChange={value => onChange({ ...timing, time: value })} />
  </>
}

export function ScheduleCreateDialog({ workspaces, preferredWorkspaceId, previous, picking, blocker, error, phase, retryDisabled, onPickWorkspace, onSubmit, onRetry, onClose, restoreFocus }: {
  workspaces: WorkspaceView | null
  preferredWorkspaceId?: string
  previous?: { workspaceId: string; text: string; draft?: ScheduleCreationDraft }
  picking: boolean
  blocker?: Notice
  error?: Notice | null
  phase: 'sending' | 'unconfirmed' | null
  onPickWorkspace(): Promise<string | undefined>
  retryDisabled: boolean
  onSubmit(workspaceId: string, text: string, draft: ScheduleCreationDraft): void
  onRetry(): void
  onClose(): void
  restoreFocus(): void
}) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language
  const id = useId()
  const [prompt, setPrompt] = useState(previous?.draft?.prompt ?? '')
  const [timing, setTiming] = useState<TimingDraft>(previous?.draft?.timing ?? { kind: 'daily', time: '09:00', days: [] })
  const [project, setProject] = useState(previous?.workspaceId)
  const legacyText = previous && !previous.draft ? previous.text : undefined
  const available = workspaces?.workspaces.filter(item => item.available) ?? []
  const workspaceId = project ?? available.find(item => item.id === preferredWorkspaceId)?.id ?? available[0]?.id ?? ''
  const hasWorkspace = available.some(item => item.id === workspaceId)
  const busy = phase !== null || picking
  const canSubmit = !busy && !blocker && hasWorkspace && prompt.trim() && timing.time && (timing.kind !== 'weekly' || timing.days.length > 0)

  return <Dialog open onOpenChange={open => { if (!open && phase !== 'sending') onClose() }}>
    <DialogContent className="form-dialog schedule-create-dialog" closeLabel={t('common.close')}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
      <DialogTitle>{t('schedule.createTitle')}</DialogTitle>
      <DialogDescription>{t('schedule.createDescription')}</DialogDescription>
      <form className="schedule-editor" onSubmit={event => {
        event.preventDefault()
        if (canSubmit) onSubmit(workspaceId, t('schedule.createMessage', {
          prompt: prompt.trim(), repeat: frequency(toSchedule(timing), locale, t), time: timing.time,
        }), { prompt, timing })
      }}>
        <div className="schedule-prompt-field">
          <label htmlFor={`${id}-prompt`}>{t('schedule.prompt')}</label>
          <Textarea id={`${id}-prompt`} value={legacyText ?? prompt} required maxLength={32_000} rows={4} disabled={busy}
            onChange={event => setPrompt(event.target.value)} />
        </div>
        <div className="schedule-fields">
          {legacyText === undefined && <ScheduleTiming timing={timing} onChange={setTiming} pending={busy} timezone={t('schedule.localTime')} />}
          <div className="schedule-field">
            <label htmlFor={`${id}-project`}>{t('schedule.project')}</label>
            <Select value={hasWorkspace ? workspaceId : ''} disabled={busy || !workspaces} onValueChange={value => {
              if (value === 'add-workspace') void onPickWorkspace().then(id => { if (id) setProject(id) })
              else setProject(value)
            }}>
              <SelectTrigger id={`${id}-project`}><SelectValue placeholder={t('chat.chooseWorkspace')} /></SelectTrigger>
              <SelectContent>
                {available.map(item => <SelectItem key={item.id} value={item.id} title={item.path}>{item.name}</SelectItem>)}
                <SelectItem value="add-workspace">{t('chat.addWorkspaceOption')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
        </div>
        {blocker && <InlineFeedback tone="warning" role="status"><NoticeText notice={blocker} /></InlineFeedback>}
        {error && <InlineFeedback tone={phase === 'unconfirmed' ? 'warning' : 'error'} role="alert"><NoticeText notice={error} /></InlineFeedback>}
        {phase === 'unconfirmed' && !error && <InlineFeedback tone="warning" role="alert">{t('chat.firstUnconfirmed')}</InlineFeedback>}
        <div className="schedule-actions">
          <Button type="button" variant="secondary" disabled={phase === 'sending'} onClick={onClose}>
            {t(phase === 'unconfirmed' ? 'common.close' : 'schedule.cancel')}
          </Button>
          {phase === 'unconfirmed' ? <Button type="button" variant="outline" disabled={retryDisabled} onClick={onRetry}>
            {t('chat.retryFirst')}
          </Button> : <Button type="submit" disabled={!canSubmit}>
            {t(phase === 'sending' ? 'schedule.creating' : 'schedule.create')}
          </Button>}
        </div>
      </form>
    </DialogContent>
  </Dialog>
}

type ScheduleEdit = Extract<SchedulePatch, { action: 'update' }>
type ScheduleAction = ScheduleEdit | { action: 'delete' }

function matchesEdit(saved: ScheduleView, { prompt, schedule, sessionMode }: ScheduleEdit) {
  const timing = saved.schedule
  if (prompt !== undefined && prompt !== saved.prompt) return false
  if (sessionMode !== undefined && sessionMode !== saved.sessionMode) return false
  if (!schedule) return true
  if (schedule.kind !== timing.kind || schedule.time !== timing.time) return false
  return schedule.kind !== 'weekly' || (timing.kind === 'weekly' &&
    schedule.weekdays.length === timing.weekdays.length && schedule.weekdays.every(day => timing.weekdays.includes(day)))
}

export function ScheduleActionDialog({ request, workspace, onChanged, onDeleted, onClose, restoreFocus }: {
  request: ScheduleDialogRequest
  workspace?: WorkspaceView['workspaces'][number]
  onChanged(schedule?: ScheduleView): void
  onDeleted(id: string): void
  onClose(): void
  restoreFocus(): void
}) {
  const { t } = useTranslation()
  const { kind, schedule } = request
  const managing = useRef(false)
  const [pending, setPending] = useState<'saving' | 'checking'>()
  const [error, setError] = useState<Notice>()
  const [unconfirmed, setUnconfirmed] = useState<{ action: ScheduleAction; notice: Notice }>()
  const [verifiedDeleted, setVerifiedDeleted] = useState(false)
  const timezone = schedule.timezone === 'Asia/Shanghai' ? t('schedule.beijingTime') : schedule.timezone

  async function manage(action: ScheduleAction, originalNotice?: Notice) {
    if (managing.current) return
    managing.current = true
    setPending(originalNotice ? 'checking' : 'saving')
    setError(undefined)
    try {
      let uncertain = originalNotice
      if (!uncertain) {
        let saved: ScheduleView | undefined
        try {
          if (action.action === 'delete') await deleteSchedule(schedule.id)
          else saved = await updateSchedule(schedule.id, action)
        } catch (failure) {
          const notice = errorNotice('schedule.saveFailed', failure)
          if (!writeOutcomeUncertain(notice)) {
            setError(notice)
            return
          }
          uncertain = notice
        }
        if (!uncertain) {
          if (action.action === 'delete') onDeleted(schedule.id)
          onChanged(saved)
          onClose()
          return
        }
      }
      setPending('checking')
      setUnconfirmed({ action, notice: uncertain })
      // A read requested before the write cannot verify its outcome.
      const current = await getSchedules(AbortSignal.timeout(5000)).catch(() => undefined)
      if (!current) return
      const saved = current.find(item => item.id === schedule.id)
      setUnconfirmed(undefined)
      if (action.action === 'delete' ? saved : !saved || !matchesEdit(saved, action)) {
        setError(uncertain)
        onChanged()
        return
      }
      if (action.action === 'delete') {
        onDeleted(schedule.id)
        setVerifiedDeleted(true)
      } else onClose()
      onChanged(saved)
    } finally {
      managing.current = false
      setPending(undefined)
    }
  }

  return <Dialog open onOpenChange={open => { if (!open && !pending) onClose() }}>
    <DialogContent className="form-dialog schedule-action-dialog" closeLabel={t('common.close')}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}
      {...(kind === 'edit' || verifiedDeleted ? { 'aria-describedby': undefined } : {})}>
      <DialogTitle>{t(kind === 'edit' ? 'schedule.editTitle' : 'schedule.deleteTitle')}</DialogTitle>
      {pending === 'checking' ? <InlineFeedback tone="info" role="status">{t('schedule.checkingChange')}</InlineFeedback>
        : unconfirmed ? <div className="feedback-with-action">
          <InlineFeedback tone="warning" role="status">
            {t('schedule.unconfirmedChange')}
            {unconfirmed.notice.detail && <> · <span>{unconfirmed.notice.detail}</span></>}
          </InlineFeedback>
          <Button type="button" variant="outline" size="sm" onClick={() => { void manage(unconfirmed.action, unconfirmed.notice) }}>
            {t('schedule.checkAgain')}
          </Button>
        </div> : error && <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>}
      {kind === 'edit' ? <ScheduleEditor base={schedule} project={workspace?.name ?? schedule.workspaceId} timezone={timezone}
        pending={!!pending} unconfirmed={!!unconfirmed} onCancel={onClose} onSave={patch => { void manage(patch) }} />
        : verifiedDeleted ? <>
          <p role="status">{t('schedule.deleted')}</p>
          <div className="schedule-actions"><Button type="button" size="sm" onClick={onClose}>{t('common.close')}</Button></div>
        </>
        : <>
          <DialogDescription>{t('schedule.deleteDescription')}</DialogDescription>
          <div className="schedule-actions">
            <Button type="button" variant="secondary" size="sm" disabled={!!pending} onClick={onClose}>{t('schedule.cancel')}</Button>
            <Button type="button" variant="destructive" size="sm" disabled={!!pending || !!unconfirmed}
              onClick={() => { void manage({ action: 'delete' }) }}>{t('schedule.delete')}</Button>
          </div>
        </>}
    </DialogContent>
  </Dialog>
}

function ScheduleEditor({ base, project, timezone, pending, unconfirmed, onCancel, onSave }: {
  base: ScheduleView
  project: string
  timezone: string
  pending: boolean
  unconfirmed: boolean
  onCancel(): void
  onSave(patch: ScheduleEdit): void
}) {
  const { t } = useTranslation()
  const id = useId()
  const [prompt, setPrompt] = useState(base.prompt)
  const [timing, setTiming] = useState<TimingDraft>({
    kind: base.schedule.kind, time: base.schedule.time,
    days: base.schedule.kind === 'weekly' ? [...base.schedule.weekdays].sort() : [],
  })
  const [mode, setMode] = useState(base.sessionMode)
  const { kind, time, days } = timing
  const schedule = toSchedule(timing)
  const scheduleChanged = kind !== base.schedule.kind || time !== base.schedule.time
    || (base.schedule.kind === 'weekly' && kind === 'weekly' && days.join() !== [...base.schedule.weekdays].sort().join())
  const patch = {
    action: 'update' as const,
    ...(prompt.trim() !== base.prompt ? { prompt: prompt.trim() } : {}),
    ...(scheduleChanged ? { schedule } : {}),
    ...(mode !== base.sessionMode ? { sessionMode: mode } : {}),
  }
  const canSave = prompt.trim() && time && (kind !== 'weekly' || days.length > 0) && Object.keys(patch).length > 1
  const locked = pending || unconfirmed

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!canSave || locked) return
    onSave(patch)
  }

  return <form className="schedule-editor" onSubmit={submit}>
    <div className="schedule-prompt-field">
      <label htmlFor={`${id}-prompt`}>{t('schedule.prompt')}</label>
      <Textarea id={`${id}-prompt`} value={prompt} required rows={4} disabled={locked} onChange={event => setPrompt(event.target.value)} />
    </div>
    <div className="schedule-fields">
      <ScheduleTiming timing={timing} onChange={setTiming} timezone={timezone} pending={locked} />
      <div className="schedule-field">
        <label htmlFor={`${id}-project`}>{t('schedule.project')}</label>
        <Input id={`${id}-project`} value={project} readOnly />
      </div>
    </div>
    <Collapsible>
      <CollapsibleTrigger asChild>
        <Button variant="ghost" size="sm" type="button" className="schedule-advanced">
          {t('schedule.advanced')}<ChevronDownIcon aria-hidden="true" />
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent className="schedule-field">
        <label htmlFor={`${id}-new-session`}>{t('schedule.everyRunNew')}</label>
        <Switch id={`${id}-new-session`} type="button" checked={mode === 'new'} disabled={locked}
          onCheckedChange={checked => setMode(checked ? 'new' : 'reuse')} />
      </CollapsibleContent>
    </Collapsible>
    <div className="schedule-actions">
      <Button type="submit" size="sm" disabled={locked || !canSave}>
        {t('schedule.save')}
      </Button>
      <Button type="button" variant="secondary" size="sm" disabled={pending} onClick={onCancel}>{t('schedule.cancel')}</Button>
    </div>
  </form>
}
