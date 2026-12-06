import { useEffect, useRef, useState, type FormEvent, type Ref } from 'react'
import { useTranslation } from 'react-i18next'
import { getComposioSettings, saveComposioApiKey } from '../chat/client'
import { errorNotice, writeOutcomeUncertain } from '../i18n/messages'
import { Button } from './ui/button'
import { InlineFeedback, RegionFeedback } from './ui/feedback'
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
  const [readFailed, setReadFailed] = useState(false)
  const [readRevision, setReadRevision] = useState(0)
  const [failed, setFailed] = useState<'write' | 'unconfirmed' | 'checked'>()
  const [saved, setSaved] = useState(false)
  const pending = useRef(false)
  const read = useRef<AbortController | null>(null)

  useEffect(() => {
    const controller = new AbortController()
    read.current = controller
    void getComposioSettings(AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])).then(view => {
      if (!controller.signal.aborted) {
        setConfigured(view.configured)
        setReadFailed(false)
      }
    }, () => {
      if (!controller.signal.aborted) setReadFailed(true)
    })
    return () => controller.abort()
  }, [readRevision])

  async function checkKey() {
    try {
      const { configured } = await getComposioSettings(AbortSignal.timeout(5000))
      setConfigured(configured)
      setReadFailed(false)
      setFailed(configured ? 'checked' : 'write')
    } catch {
      setFailed('unconfirmed')
    }
  }

  async function recheck() {
    if (pending.current) return
    pending.current = true
    setBusy(true)
    try { await checkKey() }
    finally { pending.current = false; setBusy(false) }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    const key = apiKey.trim()
    if (pending.current || !key || failed === 'unconfirmed') return
    pending.current = true
    read.current?.abort()
    setBusy(true)
    setFailed(undefined)
    setSaved(false)
    try {
      setConfigured((await saveComposioApiKey(key)).configured)
      setReadFailed(false)
      setApiKey('')
      setSaved(true)
    } catch (error) {
      if (writeOutcomeUncertain(errorNotice('settings.updateFailed', error))) {
        setFailed('unconfirmed')
        await checkKey()
      } else setFailed('write')
    }
    finally {
      pending.current = false
      setBusy(false)
    }
  }

  return <section className="web-settings-group composio-settings" aria-label={t('apps.composio')}>
    <article className="provider-row" aria-label={t('apps.composio')}>
      <div className="provider-row-heading">
        <span>{t('apps.composio')}{configured !== undefined && <> · <small>{t(configured ? 'settings.configured' : 'settings.missing')}</small></>}</span>
        <Button variant="secondary" size="sm" disabled={busy} aria-expanded={expanded}
          aria-label={t('settings.editProvider', { name: t('apps.composio') })} onClick={() => {
            setExpanded(!expanded)
            if (failed !== 'unconfirmed' && failed !== 'checked') setApiKey('')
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
          <Button type="submit" disabled={busy || failed === 'unconfirmed' || !apiKey.trim()}>{t(busy ? 'common.saving' : 'common.save')}</Button>
        </div>
      </form>}
      {failed === 'write' && <InlineFeedback role="alert">{t('settings.updateFailed')}</InlineFeedback>}
      {(failed === 'unconfirmed' || failed === 'checked') && <div className="feedback-with-action">
        <InlineFeedback tone="warning" role="status">{t('apps.keyUnconfirmed')}</InlineFeedback>
        {failed === 'unconfirmed' && <Button variant="outline" size="sm" disabled={busy} onClick={() => void recheck()}>
          {t('common.checkAgain')}
        </Button>}
      </div>}
      {readFailed && !failed && <RegionFeedback notice={{ key: 'apps.readKeyFailed' }} populated={configured !== undefined}
        onRetry={() => setReadRevision(revision => revision + 1)} />}
      {saved && <p className="configuration-success" role="status">{t('settings.saved')}</p>}
    </article>
  </section>
}
