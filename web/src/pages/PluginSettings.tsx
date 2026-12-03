import { useEffect, useId, useState } from 'react'
import { ChevronLeftIcon, ChevronRightIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ManagedSkillView, PluginView } from '@agent-learning/server/protocol'
import { getPersonalSkills } from '../chat/client'
import { Button } from '../components/ui/button'
import { InlineFeedback } from '../components/ui/feedback'
import { Switch } from '../components/ui/switch'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { PluginAppRow, PluginIcon } from './PluginAppRow'
import { PluginSkills } from './PluginSkills'

const tabLabels = { plugins: 'plugins.title', mcp: 'plugins.mcp', skills: 'plugins.personalSkills' } as const
export type PluginTab = keyof typeof tabLabels
export const pluginMcpPanelId = 'plugin-settings-mcp-panel'
const tabs = Object.keys(tabLabels) as PluginTab[]

type Props = {
  plugins: PluginView[] | null
  tab: PluginTab
  skillRevision: number
  busy: boolean
  onTab(tab: PluginTab): void
  onBack(): void
  onPlugin(id: string): void
  onToggle(plugin: PluginView, enabled: boolean): void
  onSkillChanged(): void
}

export function PluginSettings({ plugins, tab, skillRevision, busy, onTab, onBack, onPlugin, onToggle, onSkillChanged }: Props) {
  const { t, i18n } = useTranslation()
  const domId = useId()
  const installed = plugins?.filter(plugin => plugin.installed)
  return <div>
    <header className="plugins-header">
      <h1>{t('plugins.settings')}</h1>
      <Button variant="ghost" size="sm" onClick={onBack}><ChevronLeftIcon aria-hidden="true" />{t('plugins.catalog')}</Button>
    </header>
    <div className="plugin-tabs" role="tablist" aria-label={t('plugins.settings')}>
      {tabs.map((key, index) => <Button key={key} type="button" id={`${domId}-${key}`} role="tab"
        aria-selected={tab === key} aria-controls={key === 'mcp' ? pluginMcpPanelId : `${domId}-panel`} tabIndex={tab === key ? 0 : -1}
        variant={tab === key ? 'secondary' : 'ghost'} size="sm" onClick={() => onTab(key)}
        onKeyDown={event => {
          const next = event.key === 'ArrowRight' ? (index + 1) % tabs.length
            : event.key === 'ArrowLeft' ? (index + tabs.length - 1) % tabs.length
            : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined
          if (next === undefined) return
          event.preventDefault()
          onTab(tabs[next])
          document.getElementById(`${domId}-${tabs[next]}`)?.focus()
        }}>{t(tabLabels[key])}</Button>)}
    </div>
    {tab !== 'mcp' && <div className="plugin-settings-panel" role="tabpanel" id={`${domId}-panel`} aria-labelledby={`${domId}-${tab}`}>
      {tab === 'skills' ? <PersonalSkills revision={skillRevision} onSaved={onSkillChanged} />
        : installed && <section className="plugin-group">
          <h2>{t('plugins.installed')}</h2>
          {!installed.length && <p className="settings-help">{t('plugins.noInstalled')}</p>}
          <ul className="plugin-management-list">
            {installed.map(plugin => {
              const copy = (!i18n.language.startsWith('zh') && plugin.english) || plugin
              return <PluginAppRow key={plugin.id} name={copy.name} description={copy.description}
                icon={<PluginIcon src={plugin.logoUrl} fallbackSrc={plugin.composerIconUrl} />}
                onOpen={() => onPlugin(plugin.id)} trailing={<ChevronRightIcon aria-hidden="true" />}
                action={<Switch className="plugin-row-toggle" checked={plugin.enabled} disabled={busy} aria-label={t('mcp.toggle', { name: copy.name })}
                  onCheckedChange={enabled => onToggle(plugin, enabled)} />} />
            })}
          </ul>
        </section>}
    </div>}
  </div>
}

function PersonalSkills({ revision, onSaved }: { revision: number; onSaved(): void }) {
  const { t } = useTranslation()
  const [skills, setSkills] = useState<ManagedSkillView[]>()
  const [notice, setNotice] = useState<Notice>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    let active = true
    void getPersonalSkills().then(result => {
      if (!active) return
      setSkills(result)
      setNotice(undefined)
    }, error => {
      if (active) setNotice(errorNotice('plugins.skillListFailed', error))
    })
    return () => { active = false }
  }, [revision, retry])

  return <>
    {notice && <div className="plugins-load-error">
      <InlineFeedback role="alert"><NoticeText notice={notice} /></InlineFeedback>
      <Button variant="outline" size="sm" onClick={() => setRetry(value => value + 1)}>{t('mcp.refresh')}</Button>
    </div>}
    {!skills && !notice && <p role="status" className="settings-help">{t('plugins.skillLoading')}</p>}
    {skills && <PluginSkills skills={skills} onSaved={item => {
      setSkills(list => list?.map(skill => skill.id === item.id ? item : skill))
      onSaved()
    }} />}
  </>
}
