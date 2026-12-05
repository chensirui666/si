import { useEffect, useRef, useState, type FormEvent, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { getComposioSettings, saveComposioApiKey } from '../chat/client'
import { Button } from './ui/button'
import { Input } from './ui/input'

export function ComposioSettings({ initiallyExpanded, inputRef }: {
  initiallyExpanded: boolean
  inputRef: Ref<HTMLInputElement>
}) {
  const { t } = useTranslation()
  const [configured, setConfigured] = useState<boolean>()
  const [expanded, setExpanded] = useState(initiallyExpanded)
  const [apiKey, setApiKey] = useState('')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState<'read' | 'write'>()
  const [saved, setSaved] = useState(false)
  const pending = useRef(false)
  const read = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    read.current = controller
    void getComposioSettings(controller.signal).then(view => {
      if (!controller.signal.aborted) setConfigured(view.configured)
    }, () => {
      if (!controller.signal.aborted) setFailed('read')
    })
    return () => controller.abort()
  }, [])

  async function save(event: FormEvent) {
    event.preventDefault()
    const key = apiKey.trim()
    if (pending.current || !key) return
    pending.current = true
    read.current?.abort()
    setBusy(true)
    setFailed(undefined)
    setSaved(false)
    try {
      setConfigured((await saveComposioApiKey(key)).configured)
      setApiKey('')
      setSaved(true)
    } catch { setFailed('write') }
    finally {
      pending.current = false
      setBusy(false)
    }
  }

  return <section className="web-settings-group composio-settings" aria-label={t('apps.composio')}>
    <article className="provider-row" aria-label={t('apps.composio')}>
      <div className="provider-row-heading">
        <span>{t('apps.composio')}{configured !== undefined && <> · <small>{t(configured ? 'settings.configured' : 'settings.missing')}</small></>}</span>
        <Button variant="outline" size="sm" disabled={busy} aria-expanded={expanded}
          aria-label={t('settings.editProvider', { name: t('apps.composio') })} onClick={() => {
            setExpanded(!expanded)
            setApiKey('')
            setSaved(false)
            if (failed === 'write') setFailed(undefined)
          }}>{t('common.edit')}</Button>
      </div>
      {expanded && <form className="provider-form" onSubmit={event => void save(event)}>
        <label htmlFor="composio-project-key">{t('apps.projectKey')}</label>
        <div className="provider-key-field"><Input ref={inputRef} id="composio-project-key" type="password" value={apiKey}
          autoComplete="off" spellCheck={false} disabled={busy} placeholder={t(configured ? 'settings.replaceKey' : 'settings.enterKey')}
          onChange={event => {
            setApiKey(event.target.value)
            setSaved(false)
            if (failed === 'write') setFailed(undefined)
          }} /></div>
        <div className="provider-actions">
          <Button type="submit" disabled={busy || !apiKey.trim()}>{t(busy ? 'common.saving' : 'common.save')}</Button>
        </div>
      </form>}
      {failed && <p className="configuration-error" role="alert">{t(failed === 'read' ? 'apps.readKeyFailed' : 'settings.updateFailed')}</p>}
      {saved && <p className="configuration-success" role="status">{t('settings.saved')}</p>}
    </article>
  </section>
}
