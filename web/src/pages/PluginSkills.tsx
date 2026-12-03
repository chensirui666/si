import { useEffect, useState, type ReactNode } from 'react'
import { ChevronRightIcon, FileTextIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ManagedSkillView } from '@agent-learning/server/protocol'
import { enableSkill, getSkill } from '../chat/client'
import { MarkdownText } from '../components/markdown/MarkdownText'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { InlineFeedback } from '../components/ui/feedback'
import { Switch } from '../components/ui/switch'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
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
  const [notice, setNotice] = useState<Notice>()
  const [saving, setSaving] = useState(false)
  const selected = skills.find(skill => skill.id === selection?.skill.id)
  const change = async (skill: ManagedSkillView, enabled: boolean) => {
    if (saving) return
    setSaving(true)
    setNotice(undefined)
    try { onSaved(await enableSkill(skill.id, enabled)) }
    catch (error) { setNotice(errorNotice('settings.updateFailed', error)) }
    finally { setSaving(false) }
  }
  const toggle = (skill: ManagedSkillView) => <Switch checked={skill.enabled} disabled={saving || paused || !skills.some(item => item.id === skill.id)}
    aria-label={t('mcp.toggle', { name: skill.name })} onCheckedChange={enabled => void change(skill, enabled)} />

  return <>
    {notice && !selection && <InlineFeedback role="alert"><NoticeText notice={notice} /></InlineFeedback>}
    {!skills.length && <p className="settings-help">{t('plugins.noSkills')}</p>}
    <ul className="plugin-management-list">
      {skills.map(skill => <PluginAppRow key={skill.id} name={skill.name}
        description={skill.source === 'plugin' ? skill.description : `${skillOrigin(skill)} · ${skill.description}`}
        icon={<SkillIcon iconUrl={skill.iconUrl} pluginIconUrl={pluginIconUrl} />}
        trailing={<ChevronRightIcon aria-hidden="true" />} action={toggle(skill)}
        onOpen={() => {
          setNotice(undefined)
          setSelection({ skill, trigger: document.activeElement })
        }} />)}
    </ul>
    {selection && <SkillPreview key={selection.skill.id} skill={selected ?? selection.skill} pluginName={pluginName} pluginIconUrl={pluginIconUrl}
      toggle={toggle(selected ?? selection.skill)}
      notice={notice} onClose={() => { setSelection(undefined); setNotice(undefined) }} trigger={selection.trigger} />}
  </>
}

function SkillPreview({ skill, pluginName, pluginIconUrl, onClose, trigger, toggle, notice }: {
  skill: ManagedSkillView; pluginName?: string; pluginIconUrl?: string; onClose(): void; trigger: Element | null
  toggle: ReactNode; notice?: Notice
}) {
  const { t } = useTranslation()
  const [detail, setDetail] = useState<Awaited<ReturnType<typeof getSkill>>>()
  const [failure, setFailure] = useState<Notice>()
  useEffect(() => {
    const controller = new AbortController()
    void getSkill(skill.id, controller.signal).then(result => {
      if (!controller.signal.aborted) setDetail(result)
    }, error => {
      if (!controller.signal.aborted) setFailure(errorNotice('plugins.skillReadFailed', error))
    })
    return () => controller.abort()
  }, [skill.id])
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
          {failure ? <InlineFeedback role="alert"><NoticeText notice={failure} /></InlineFeedback>
            : detail ? <MarkdownText text={detail.body} />
              : <p role="status" className="settings-help">{t('plugins.skillLoading')}</p>}
        </div>
      </div>
      <footer className="skill-preview-footer">
        {notice && <InlineFeedback role="alert"><NoticeText notice={notice} /></InlineFeedback>}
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
