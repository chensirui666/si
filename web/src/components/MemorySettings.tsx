import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { ChevronDownIcon, CopyIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ProjectMemoriesView, ProjectMemoryEntryView, ProjectMemoryView, UserMemoryView } from '@agent-learning/server/protocol'
import { deleteProjectMemoryEntry, getMemorySettings, getProjectMemories, getUserMemory, saveMemorySettings, saveUserMemory } from '../chat/client'
import type { CopyKey } from '../i18n/en'
import { errorNotice, RequestError, writeOutcomeUncertain } from '../i18n/messages'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from './ui/dialog'
import { InlineFeedback, RegionFeedback, useToast } from './ui/feedback'
import { Switch } from './ui/switch'
import { Textarea } from './ui/textarea'

type WritePhase = 'saving' | 'checking' | 'unconfirmed'
type UserDraft = { markdown: string; base: UserMemoryView; phase?: WritePhase }
type PendingDeletion = { projectId: string; entry: ProjectMemoryEntryView; before: ProjectMemoriesView; phase: WritePhase }
type ToggleAttempt = { enabled: boolean; before: boolean; phase: WritePhase }

export function useMemoryEdits() {
  const [userDraft, setUserDraft] = useState<UserDraft>()
  const [deletion, setDeletion] = useState<PendingDeletion>()
  const [toggleAttempt, setToggleAttempt] = useState<ToggleAttempt>()
  return { userDraft, setUserDraft, deletion, setDeletion, toggleAttempt, setToggleAttempt }
}

type MemoryEdits = ReturnType<typeof useMemoryEdits>

function useMemoryView<T>(read: () => Promise<T>) {
  const [view, updateView] = useState<T>()
  const [failed, setFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const writeVersion = useRef(0)
  function setView(value: T) {
    writeVersion.current++
    updateView(value)
    setFailed(false)
  }
  useEffect(() => {
    let current = true
    const version = writeVersion.current
    void read().then(value => {
      if (current && version === writeVersion.current) {
        updateView(value)
        setFailed(false)
      }
    }, () => {
      if (current && version === writeVersion.current) setFailed(true)
    })
    return () => { current = false }
  }, [read, attempt])
  return { view, setView, failed, retry: () => setAttempt(count => count + 1) }
}

function LoadingMemory({ failed, retry }: { failed: boolean; retry: () => void }) {
  const { t } = useTranslation()
  if (!failed) return <p className="settings-help" role="status">{t('memory.loading')}</p>
  return <RegionFeedback notice={{ key: 'memory.readFailed' }} populated={false} onRetry={retry} retryLabel={t('common.retry')} />
}

export function MemorySettings({ edits }: { edits: MemoryEdits }) {
  const { t } = useTranslation()
  const switchId = useId()
  const settings = useMemoryView(getMemorySettings)
  const [failed, setFailed] = useState(false)
  const { toggleAttempt, setToggleAttempt } = edits
  const busy = !!toggleAttempt && toggleAttempt.phase !== 'unconfirmed'

  async function check(attempt: ToggleAttempt) {
    setToggleAttempt({ ...attempt, phase: 'checking' })
    try {
      const view = await getMemorySettings()
      settings.setView(view)
      setFailed(view.memoryEnabled !== attempt.enabled)
      setToggleAttempt(undefined)
    } catch {
      setToggleAttempt({ ...attempt, phase: 'unconfirmed' })
    }
  }

  async function toggle(enabled: boolean) {
    if (!settings.view || toggleAttempt) return
    const attempt = { enabled, before: settings.view.memoryEnabled, phase: 'saving' } as const
    setToggleAttempt(attempt)
    setFailed(false)
    try {
      settings.setView(await saveMemorySettings(enabled))
      setToggleAttempt(undefined)
    }
    catch (error) {
      if (writeOutcomeUncertain(errorNotice('memory.switchFailed', error))) await check(attempt)
      else {
        setToggleAttempt(undefined)
        setFailed(true)
      }
    }
  }

  return <section className="web-settings-group" aria-labelledby="memory-settings-heading">
    <h4 id="memory-settings-heading">{t('memory.title')}</h4>
    <div className="memory-settings-rows">
      <div className="settings-option-row">
        <label htmlFor={switchId}>{t('memory.enabled')}</label>
        <Switch id={switchId} checked={settings.view?.memoryEnabled ?? toggleAttempt?.before ?? false} disabled={!settings.view || !!toggleAttempt}
          aria-busy={busy || (!settings.view && !settings.failed)} onCheckedChange={enabled => { void toggle(enabled) }} />
      </div>
      {!settings.view && !toggleAttempt && <LoadingMemory failed={settings.failed} retry={settings.retry} />}
      {toggleAttempt && toggleAttempt.phase !== 'saving' && <div className="feedback-with-action">
        <InlineFeedback tone="warning" role="status">{t('memory.switchUnconfirmed')}</InlineFeedback>
        <Button variant="outline" size="sm" disabled={busy} onClick={() => void check(toggleAttempt)}>{t('common.checkAgain')}</Button>
      </div>}
      {failed && <InlineFeedback role="alert">{t('memory.switchFailed')}</InlineFeedback>}
      <ManagementDialog title="memory.user" description="memory.userDescription"><UserMemoryEditor edits={edits} /></ManagementDialog>
      <ManagementDialog title="memory.projects" description="memory.projectsDescription"><ProjectMemoryList edits={edits} /></ManagementDialog>
    </div>
  </section>
}

function ManagementDialog({ title, description, children }: {
  title: 'memory.user' | 'memory.projects'; description: CopyKey; children: ReactNode
}) {
  const { t } = useTranslation()
  return <Dialog>
    <div className="settings-option-row">
      <span>{t(title)}</span>
      <DialogTrigger asChild><Button variant="secondary" size="sm"
        aria-label={t('memory.manageSummary', { name: t(title) })}>{t('memory.manage')}</Button></DialogTrigger>
    </div>
    <DialogContent className="memory-dialog" overlayClassName="provider-delete-overlay" closeLabel={t('common.close')}>
      <DialogTitle>{t(title)}</DialogTitle>
      <DialogDescription className="settings-help">{t(description)}</DialogDescription>
      {children}
    </DialogContent>
  </Dialog>
}

type MemoryReview = { state: 'required' | 'loading' | 'failed' } | { state: 'ready'; latest: UserMemoryView }

function UserMemoryEditor({ edits: { userDraft: draft, setUserDraft: setDraft } }: { edits: MemoryEdits }) {
  const { t } = useTranslation()
  const editorId = useId()
  const latestId = useId()
  const memory = useMemoryView(getUserMemory)
  const [saving, setSaving] = useState(false)
  const [notice, setNotice] = useState<CopyKey>()
  const [review, setReview] = useState<MemoryReview>()
  const latest = review?.state === 'ready' ? review.latest : undefined
  const saved = memory.view ?? draft?.base
  const base = review ? latest : draft?.base ?? saved
  const busy = saving || draft?.phase === 'saving' || draft?.phase === 'checking'

  async function reviewLatest() {
    if (review?.state === 'loading' || draft?.phase || busy) return
    setReview({ state: 'loading' })
    try { setReview({ state: 'ready', latest: await getUserMemory() }) }
    catch { setReview({ state: 'failed' }) }
  }

  async function save() {
    if (!base || !draft || draft.markdown === base.markdown || busy || draft.phase) return
    const submitted: UserDraft = { markdown: draft.markdown, base, phase: 'saving' }
    setDraft(submitted)
    setNotice(undefined)
    setSaving(true)
    try {
      memory.setView(await saveUserMemory(submitted.markdown, base.revision))
      setDraft(undefined)
      setReview(undefined)
      setNotice('memory.saved')
    } catch (error) {
      const status = error instanceof RequestError && error.notice.status
      if (writeOutcomeUncertain(errorNotice('memory.saveFailed', error))) await checkSaved(submitted)
      else {
        setDraft({ ...submitted, phase: undefined })
        if (status === 409) setReview({ state: 'required' })
        else setNotice(status === 422 ? 'memory.capacityExceeded' : 'memory.saveFailed')
      }
    } finally { setSaving(false) }
  }

  async function checkSaved(submitted: UserDraft) {
    setDraft({ ...submitted, phase: 'checking' })
    try {
      const current = await getUserMemory()
      setDraft({ ...submitted, phase: undefined })
      if (current.markdown === submitted.markdown) {
        memory.setView(current)
        setDraft(undefined)
        setReview(undefined)
        setNotice('memory.saved')
      } else if (current.revision !== submitted.base.revision) {
        setReview({ state: 'ready', latest: current })
      } else setNotice('memory.saveFailed')
    } catch {
      setDraft({ ...submitted, phase: 'unconfirmed' })
    }
  }

  if (!saved) return <LoadingMemory failed={memory.failed} retry={memory.retry} />
  return <form className="user-memory-form" onSubmit={event => { event.preventDefault(); void save() }}>
    <label htmlFor={editorId}>Markdown</label>
    <Textarea id={editorId} value={draft?.markdown ?? saved.markdown} readOnly={busy || !!draft?.phase} spellCheck={false}
      onChange={event => { setDraft({ markdown: event.target.value, base: draft?.base ?? saved }); setNotice(undefined) }} />
    {review && <>
      <div className="feedback-with-action">
        {!latest && <InlineFeedback role="alert">
          {t(review.state === 'failed' ? 'memory.readLatestFailed' : 'memory.versionConflict')}
        </InlineFeedback>}
        <Button type="button" className="memory-review-button" variant="secondary" size="sm"
          aria-disabled={review.state === 'loading' || busy || !!draft?.phase} onClick={() => { void reviewLatest() }}>
          {t(review.state === 'loading' ? 'memory.loading' : 'memory.reviewLatest')}
        </Button>
      </div>
      {latest && <>
        <label htmlFor={latestId}>{t('memory.latestMarkdown')}</label>
        <Textarea id={latestId} className="memory-latest" value={latest.markdown} readOnly spellCheck={false} />
        <p className="settings-help">{t('memory.saveDraftHelp')}</p>
      </>}
    </>}
    {notice && (notice === 'memory.saved' ? <p className="configuration-success" role="status">{t(notice)}</p>
      : <InlineFeedback role="alert">{t(notice)}</InlineFeedback>)}
    {(draft?.phase === 'checking' || draft?.phase === 'unconfirmed') && <div className="feedback-with-action">
      <InlineFeedback tone="warning" role="status">{t('memory.saveUnconfirmed')}</InlineFeedback>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void checkSaved(draft)}>{t('common.checkAgain')}</Button>
    </div>}
    <div className="provider-actions">
      <Button type="submit" disabled={busy || !!draft?.phase || !base || !draft || draft.markdown === base.markdown}>
        {t(busy ? 'common.saving' : latest ? 'memory.saveDraft' : 'common.save')}
      </Button>
    </div>
  </form>
}

function ProjectMemoryList({ edits: { deletion, setDeletion } }: { edits: MemoryEdits }) {
  const { t } = useTranslation()
  const memory = useMemoryView(getProjectMemories)
  const [failure, setFailure] = useState<{ projectId: string; entryId: string; key: CopyKey }>()
  const previous = memory.view ?? deletion?.before
  const deleting = !!deletion && deletion.phase !== 'unconfirmed'

  useEffect(() => {
    if (deletion?.phase === 'unconfirmed' && memory.view && !findMemoryEntry(memory.view, deletion)) {
      setDeletion(undefined)
    }
  }, [deletion, memory.view, setDeletion])

  async function check(entry: PendingDeletion, trigger: HTMLButtonElement) {
    setDeletion({ ...entry, phase: 'checking' })
    try {
      const view = await getProjectMemories()
      const current = findMemoryEntry(view, entry)
      if (!current && document.activeElement === trigger) trigger.closest<HTMLElement>('[role=dialog]')?.focus()
      memory.setView(view)
      setDeletion(undefined)
      setFailure(current ? { projectId: entry.projectId, entryId: entry.entry.entryId,
        key: current.revision === entry.entry.revision ? 'memory.deleteFailed' : 'memory.deleteConflict' } : undefined)
    } catch {
      setDeletion({ ...entry, phase: 'unconfirmed' })
    }
  }

  async function remove(projectId: string, entry: ProjectMemoryEntryView, trigger: HTMLButtonElement) {
    if (!memory.view || deletion) return
    const submitted: PendingDeletion = { projectId, entry, before: memory.view, phase: 'saving' }
    setDeletion(submitted)
    setFailure(undefined)
    try {
      const { project } = await deleteProjectMemoryEntry(projectId, entry.entryId, entry.revision)
      if (document.activeElement === trigger) trigger.closest<HTMLElement>('[role=dialog]')?.focus()
      memory.setView({ projects: memory.view.projects.flatMap(previous => previous.projectId !== projectId ? [previous] : project?.count ? [project] : []) })
      setDeletion(undefined)
    } catch (error) {
      if (writeOutcomeUncertain(errorNotice('memory.deleteFailed', error))) await check(submitted, trigger)
      else {
        setDeletion(undefined)
        setFailure({ projectId, entryId: entry.entryId,
          key: error instanceof RequestError && error.notice.status === 409 ? 'memory.deleteConflict' : 'memory.deleteFailed' })
      }
    }
  }

  if (!previous) return <LoadingMemory failed={memory.failed} retry={memory.retry} />
  if (!previous.projects.length) return <p className="settings-help" role="status">{t('memory.emptyProjects')}</p>
  const result = deletion && deletion.phase !== 'saving'
    ? { projectId: deletion.projectId, entryId: deletion.entry.entryId, key: 'memory.deleteUnconfirmed' as const }
    : failure
  return <>
    <div className="memory-projects">
      {previous.projects.map(project => <MemoryProject key={project.projectId} project={project} deleting={!!deletion}
        failure={result?.projectId === project.projectId ? result : undefined}
        recheck={deletion && !deleting ? trigger => { void check(deletion, trigger) } : undefined}
        remove={(entry, trigger) => { void remove(project.projectId, entry, trigger) }} />)}
    </div>
  </>
}

function findMemoryEntry(view: ProjectMemoriesView, { projectId, entry }: PendingDeletion) {
  return view.projects.find(project => project.projectId === projectId)?.entries.find(item => item.entryId === entry.entryId)
}

function MemoryProject({ project, deleting, failure, recheck, remove }: {
  project: ProjectMemoryView; deleting: boolean; remove: (entry: ProjectMemoryEntryView, trigger: HTMLButtonElement) => void
  failure?: { entryId: string; key: CopyKey }
  recheck?: (trigger: HTMLButtonElement) => void
}) {
  const { t } = useTranslation()
  return <Collapsible className="memory-project">
    <CollapsibleTrigger asChild>
      <Button className="memory-project-trigger" variant="ghost" title={project.path}>
        <ChevronDownIcon aria-hidden="true" /><span>{project.name}</span><span className="settings-help">{t('memory.entries', { count: project.count })}</span>
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent>
      <ul className="memory-project-entries">
        {project.entries.map(entry => <li key={entry.entryId}>
          <div className="memory-entry-content">
            <span>{entry.title}</span>
            <p className="settings-help">{entry.summary}</p>
            <MemoryPath path={entry.path} />
            {failure?.entryId === entry.entryId && (failure.key === 'memory.deleteUnconfirmed' ? <>
              <InlineFeedback tone="warning" role="status">{t(failure.key)}</InlineFeedback>
              <Button variant="outline" size="sm" disabled={!recheck} onClick={event => recheck?.(event.currentTarget)}>{t('common.checkAgain')}</Button>
            </> : <InlineFeedback role="alert">{t(failure.key)}</InlineFeedback>)}
          </div>
          <Button variant="ghost" size="icon-sm" className="text-destructive" aria-label={t('memory.deleteEntry', { name: entry.title })} aria-disabled={deleting}
            onClick={event => remove(entry, event.currentTarget)}><XIcon aria-hidden="true" /></Button>
        </li>)}
      </ul>
    </CollapsibleContent>
  </Collapsible>
}

function MemoryPath({ path }: { path: string }) {
  const { t } = useTranslation()
  const toast = useToast()
  const [copied, setCopied] = useState<boolean>()
  async function copy() {
    try { await navigator.clipboard.writeText(path); setCopied(true) }
    catch { setCopied(false); toast(t('markdown.copyContentFailed'), { tone: 'error' }) }
  }
  return <>
    <div className="memory-entry-path">
      <code>{path}</code>
      <Button variant="ghost" size="icon-sm" aria-label={t('memory.copyPath')} onClick={() => { void copy() }}>
        <CopyIcon aria-hidden="true" />
      </Button>
    </div>
    <span className="sr-only" role="status">{copied && t('markdown.copied')}</span>
  </>
}
