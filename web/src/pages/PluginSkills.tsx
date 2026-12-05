import { useEffect, useState, type ReactNode } from 'react'
import { ChevronRightIcon, FileTextIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ManagedSkillView } from '@agent-learning/server/protocol'
import { enableSkill, getSkill } from '../chat/client'
import { MarkdownText } from '../components/markdown/MarkdownText'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { InlineFeedback, RegionFeedback } from '../components/ui/feedback'
import { Switch } from '../components/ui/switch'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { PluginAppRow, PluginIcon } from './PluginAppRow'
import './plugin-skills.css'

function skillOrigin(skill: ManagedSkillView, pluginName?: string) {
  if (skill.source === 'user-si') return '~/.si/skills'
  if (skill.source === 'user-agents') return '~/.agents/skills'
  return pluginName ?? skill.pluginId
}

function SkillIcon({ iconUrl, pluginIconUrl }: { iconUrl?: string; pluginIconUrl?: string }) {
  return <PluginIcon src={iconUrl ?? pluginIconUrl} fallbackSrc={pluginIconUrl} fallback={<FileTextIcon />} />
}

type Props = {
  skills: ManagedSkillView[]
  pluginName?: string
  pluginIconUrl?: string
  paused?: boolean
  onSaved(skill: ManagedSkillView): void
}

export function PluginSkills({ skills, pluginName, pluginIconUrl, paused, onSaved }: Props) {
  const { t } = useTranslation()
  const [selection, setSelection] = useState<{ skill: ManagedSkillView; trigger: Element | null }>()
  const [failures, setFailures] = useState<Record<string, { notice: Notice; expected?: boolean } | undefined>>({})
  const [saving, setSaving] = useState(false)
  const selected = skills.find(skill => skill.id === selection?.skill.id)
  const change = async (skill: ManagedSkillView, enabled: boolean, previous?: Notice) => {
    if (saving) return
    setSaving(true)
    const remember = (value?: (typeof failures)[string]) => setFailures(current => ({ ...current, [skill.id]: value }))
    try {
      let uncertain = previous
      if (!uncertain) {
        remember()
        try {
          onSaved(await enableSkill(skill.id, enabled))
          return
        } catch (error) {
          const notice = errorNotice('settings.updateFailed', error)
          if (!writeOutcomeUncertain(notice)) {
            remember({ notice })
            return
          }
          uncertain = notice
        }
      }
      remember({ notice: uncertain, expected: enabled })
      const latest = await getSkill(skill.id, AbortSignal.timeout(5000)).catch(() => undefined)
      if (latest) {
        const { body: _body, ...view } = latest
        onSaved(view)
        remember(latest.enabled === enabled ? undefined : { notice: uncertain })
      }
    } finally { setSaving(false) }
  }
  const toggle = (skill: ManagedSkillView) => <Switch checked={skill.enabled}
    disabled={saving || paused || failures[skill.id]?.expected !== undefined || !skills.some(item => item.id === skill.id)}
    aria-label={t('mcp.toggle', { name: skill.name })} onCheckedChange={enabled => void change(skill, enabled)} />
  const feedback = (skill: ManagedSkillView) => {
    const failure = failures[skill.id]
    if (!failure) return
    const expected = failure.expected
    return expected === undefined ? <InlineFeedback role="alert"><NoticeText notice={failure.notice} /></InlineFeedback> : <div className="feedback-with-action">
      <InlineFeedback tone="warning" role="status">{t('settings.writeUnconfirmed')}</InlineFeedback>
      <Button variant="outline" size="sm" disabled={saving} onClick={() => { void change(skill, expected, failure.notice) }}>{t('mcp.checkAgain')}</Button>
    </div>
  }

  return <>
    {!skills.length && <p className="settings-help">{t('plugins.noSkills')}</p>}
    <ul className="plugin-management-list">
      {skills.map(skill => <PluginAppRow key={skill.id} name={skill.name}
        description={skill.source === 'plugin' ? skill.description : `${skillOrigin(skill)} · ${skill.description}`}
        icon={<SkillIcon iconUrl={skill.iconUrl} pluginIconUrl={pluginIconUrl} />}
        trailing={<ChevronRightIcon aria-hidden="true" />} action={toggle(skill)}
        feedback={selection?.skill.id !== skill.id ? feedback(skill) : undefined}
        onOpen={() => {
          setSelection({ skill, trigger: document.activeElement })
        }} />)}
    </ul>
    {selection && <SkillPreview key={selection.skill.id} skill={selected ?? selection.skill} pluginName={pluginName} pluginIconUrl={pluginIconUrl}
      toggle={toggle(selected ?? selection.skill)}
      feedback={feedback(selected ?? selection.skill)} onClose={() => setSelection(undefined)} trigger={selection.trigger} />}
  </>
}

function SkillPreview({ skill, pluginName, pluginIconUrl, onClose, trigger, toggle, feedback }: {
  skill: ManagedSkillView; pluginName?: string; pluginIconUrl?: string; onClose(): void; trigger: Element | null
  toggle: ReactNode; feedback?: ReactNode
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof getSkill>>>()
  const [failure, setFailure] = useState<Notice>()
  const [reload, setReload] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    void getSkill(skill.id, controller.signal).then(result => {
      if (!controller.signal.aborted) {
        setDetail(result)
        setFailure(undefined)
      }
    }, error => {
      if (!controller.signal.aborted) setFailure(errorNotice('plugins.skillReadFailed', error))
    })
    return () => controller.abort()
  }, [skill.id, reload])
  const display = detail ?? skill
  const origin = skillOrigin(display, pluginName)

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="skill-preview" closeLabel={t('common.close')} onCloseAutoFocus={event => {
      if (trigger instanceof HTMLButtonElement && trigger.isConnected) {
        event.preventDefault()
        trigger.focus({ preventScroll: true })
      }
    }}>
      <header className="skill-preview-header">
        <SkillIcon iconUrl={display.iconUrl} pluginIconUrl={pluginIconUrl} />
        <div className="skill-preview-identification">
          <div className="skill-preview-heading">
            <DialogTitle title={display.name}>{display.name}</DialogTitle>
            <span aria-hidden="true">Skill</span>
          </div>
          <DialogDescription title={display.description}>{display.description}</DialogDescription>
        </div>
      </header>
      <div className="skill-preview-reading">
        <div className="skill-preview-body" role="region" aria-label={display.name} tabIndex={0}>
          {failure && <RegionFeedback notice={failure} populated={!!detail} onRetry={() => setReload(value => value + 1)} />}
          {detail ? <MarkdownText text={detail.body} /> : !failure && <p role="status" className="settings-help">{t('plugins.skillLoading')}</p>}
        </div>
      </div>
      <footer className="skill-preview-footer">
        {feedback}
        <div className="skill-preview-controls">
          <span className="skill-preview-origin" title={origin}>{origin}</span>
          {detail && <div className="skill-preview-toggle">
            <span aria-hidden="true">{t('mcp.toggle', { name: display.name })}</span>{toggle}
          </div>}
        </div>
      </footer>
    </DialogContent>
  </Dialog>
}
