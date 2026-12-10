import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { ModelLoginPrompt, ModelLoginState } from '@agent-learning/server/protocol'
import { cancelModelOAuth, getModelOAuth, respondModelOAuth, startModelOAuth } from '../chat/client'
import type { SubscribeModelOAuth } from '../chat/state'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { InlineFeedback, useToast } from './ui/feedback'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

const storageKey = 'model-oauth-login-id'

function readLoginId() {
  try { return sessionStorage.getItem(storageKey) ?? undefined } catch { return undefined }
}

function saveLoginId(loginId?: string) {
  try {
    if (loginId) sessionStorage.setItem(storageKey, loginId)
    else sessionStorage.removeItem(storageKey)
  } catch { /* A browser can disable storage. The active login still works. */ }
}

export function useModelOAuth(subscribe: SubscribeModelOAuth | undefined, onDone: (() => void) | undefined) {
  const { t } = useTranslation()
  const showToast = useToast()
  const [loginId, setLoginId] = useState(readLoginId)
  const [provider, setProvider] = useState<string>()
  const [state, setState] = useState<ModelLoginState>()
  const [error, setError] = useState<Notice>()
  const [expired, setExpired] = useState(false)
  const [busy, setBusy] = useState(false)
  const active = useRef(loginId)
  const latest = useRef<ModelLoginState | undefined>(undefined)
  const pending = useRef(false)
  const done = useRef<() => void>(() => {})
  done.current = () => {
    showToast(t('modelOAuth.done'), { tone: 'success' })
    onDone?.()
  }

  const receive = useCallback((next: ModelLoginState) => {
    if (active.current !== next.loginId || (latest.current?.version ?? -1) >= next.version) return
    const firstDone = next.status === 'done' && latest.current?.status !== 'done'
    latest.current = next
    setState(next)
    setProvider(next.providerId)
    setError(undefined)
    if (firstDone) done.current()
  }, [])

  const expire = useCallback((id: string) => {
    if (active.current !== id || latest.current && latest.current.status !== 'waiting') return
    active.current = undefined
    saveLoginId()
    setLoginId(undefined)
    setState(undefined)
    setError(undefined)
    setExpired(true)
  }, [])

  const read = useCallback(async (id: string, signal?: AbortSignal) => {
    try {
      const next = await getModelOAuth(id, signal)
      if (!signal?.aborted) receive(next)
    }
    catch (failure) {
      if (signal?.aborted || active.current !== id || latest.current && latest.current.status !== 'waiting') return
      const notice = errorNotice('modelOAuth.readFailed', failure)
      if (notice.status === 404 || notice.status === 410) expire(id)
      else setError(notice)
    }
  }, [expire, receive])

  useEffect(() => {
    if (!loginId || active.current !== loginId || latest.current?.loginId === loginId) return
    const controller = new AbortController()
    void read(loginId, controller.signal)
    return () => controller.abort()
  }, [loginId, read])

  useEffect(() => {
    if (!loginId || active.current !== loginId || !subscribe) return
    const controller = new AbortController()
    const stop = subscribe(loginId, receive, () => expire(loginId), () => { void read(loginId, controller.signal) })
    return () => { controller.abort(); stop() }
  }, [expire, loginId, read, receive, subscribe])

  async function start(providerId: string) {
    if (pending.current || active.current && (!latest.current || latest.current.status === 'waiting')) return
    pending.current = true
    active.current = undefined
    latest.current = undefined
    saveLoginId()
    setProvider(providerId)
    setLoginId(undefined)
    setState(undefined)
    setError(undefined)
    setExpired(false)
    setBusy(true)
    try {
      const next = await startModelOAuth(providerId)
      active.current = next.loginId
      saveLoginId(next.loginId)
      setLoginId(next.loginId)
      receive(next)
    } catch (failure) {
      setError(errorNotice('modelOAuth.startFailed', failure))
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  async function change(operation: (id: string) => Promise<ModelLoginState>) {
    const id = active.current
    if (pending.current || !id) return
    pending.current = true
    setBusy(true)
    setError(undefined)
    try { receive(await operation(id)) }
    catch (failure) {
      if (active.current !== id || latest.current && latest.current.status !== 'waiting') return
      const notice = errorNotice('modelOAuth.updateFailed', failure)
      if (notice.status === 404 || notice.status === 410) expire(id)
      else setError(notice)
    } finally {
      pending.current = false
      setBusy(false)
    }
  }

  function close() {
    if (pending.current) return
    if (active.current && (!latest.current || latest.current.status === 'waiting')) { void change(cancelModelOAuth); return }
    active.current = undefined
    latest.current = undefined
    saveLoginId()
    setLoginId(undefined)
    setProvider(undefined)
    setState(undefined)
    setError(undefined)
    setExpired(false)
  }

  return {
    open: !!loginId || !!provider || expired, provider, state, error, expired, busy, start, close,
    cancel: () => change(cancelModelOAuth),
    read: () => loginId && read(loginId),
    respond: (promptId: string, answer: string) => change(id => respondModelOAuth(id, promptId, answer)),
  }
}

function authorizationUrl(value?: string) {
  if (!value) return
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return url.href
  } catch { /* Keep the provider notice visible if the link is invalid. */ }
}

function OAuthPrompt({ prompt, busy, onAnswer }: { prompt: ModelLoginPrompt; busy: boolean; onAnswer(answer: string): Promise<void> }) {
  const { t } = useTranslation()
  const field = useId()
  const [answer, setAnswer] = useState('')
  const canSubmit = !busy && (Boolean(answer.trim()) || prompt.type === 'text' && prompt.allowEmpty === true)
  function submit(event: FormEvent) {
    event.preventDefault()
    if (!canSubmit) return
    void onAnswer(answer)
    setAnswer('')
  }
  return <form className="model-oauth-prompt" onSubmit={submit}>
    <div className="model-select-field">
      <label htmlFor={field}>{prompt.message}</label>
      {prompt.type === 'select'
        ? <Select value={answer} disabled={busy} onValueChange={setAnswer}>
          <SelectTrigger id={field}><SelectValue placeholder={t('modelOAuth.chooseOption')} /></SelectTrigger>
          <SelectContent>
            {prompt.options?.filter(option => option.id.trim()).map(option => <SelectItem key={option.id} value={option.id}>
              {option.label}{option.description && ` · ${option.description}`}
            </SelectItem>)}
          </SelectContent>
        </Select>
        : <Input id={field} type={prompt.type === 'secret' || prompt.type === 'manual_code' ? 'password' : 'text'}
            value={answer} placeholder={prompt.placeholder} disabled={busy} autoComplete="off" spellCheck={false}
            onChange={event => setAnswer(event.target.value)} />}
    </div>
    <Button type="submit" disabled={!canSubmit}>{t('modelOAuth.respond')}</Button>
  </form>
}

export function ModelOAuthDialog({ login, providerName, onCloseAutoFocus, onPickProvider }: {
  login: ReturnType<typeof useModelOAuth>; providerName?: string; onCloseAutoFocus(event: Event): void; onPickProvider(): void
}) {
  const { t } = useTranslation()
  const { state, busy, expired, error, provider } = login
  const waiting = state?.status === 'waiting'
  const terminal = !!state && !waiting || expired
  const url = authorizationUrl(state?.notice?.url)
  return <Dialog open={login.open} onOpenChange={open => { if (!open) login.close() }}>
    <DialogContent className="provider-delete-dialog model-oauth-dialog" overlayClassName="provider-delete-overlay"
      closeLabel={t('common.close')} onCloseAutoFocus={onCloseAutoFocus}>
      <DialogTitle>{t('modelOAuth.title')}{providerName && ` · ${providerName}`}</DialogTitle>
      <DialogDescription className="sr-only">{t('modelOAuth.description')}</DialogDescription>
      <p role="status">{t(expired ? 'modelOAuth.expired' : state ? `modelOAuth.${state.status}`
        : busy ? 'modelOAuth.starting' : 'modelOAuth.restoring')}</p>
      {waiting && state.notice && <div className="model-oauth-notice" aria-live="polite">
        {state.notice.message && <p>{state.notice.message}</p>}
        {url && <Button asChild variant="outline"><a href={url} target="_blank" rel="noopener noreferrer">{t('modelOAuth.openLink')}</a></Button>}
        {state.notice.code && <p>{t('modelOAuth.deviceCode')} <code>{state.notice.code}</code></p>}
      </div>}
      {waiting && state.prompt && <OAuthPrompt key={state.prompt.promptId} prompt={state.prompt} busy={busy}
        onAnswer={answer => login.respond(state.prompt!.promptId, answer)} />}
      {waiting && state.noticeCode === 'port_busy_manual' && <InlineFeedback tone="warning" role="status">
        {t('modelOAuth.portBusyManual')}
      </InlineFeedback>}
      {state?.status === 'failed' && state.errorCode && <InlineFeedback role="alert">{t(`modelOAuth.error.${state.errorCode}`)}</InlineFeedback>}
      {error && <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>}
      <div className="provider-actions">
        {(waiting || !terminal && !provider) && <>
          <Button variant="outline" disabled={busy} onClick={() => { void login.read() }}>{t('modelOAuth.check')}</Button>
          <Button variant="secondary" disabled={busy} onClick={() => void login.cancel()}>{t('modelOAuth.cancel')}</Button>
        </>}
        {(terminal || error && !state && !!provider) && <>
          <Button variant="secondary" disabled={busy} onClick={login.close}>{t('common.close')}</Button>
          {provider && state?.status !== 'done' && <Button disabled={busy} onClick={() => void login.start(provider)}>{t('modelOAuth.retry')}</Button>}
          {expired && !provider && <Button onClick={onPickProvider}>{t('settings.addProvider')}</Button>}
        </>}
      </div>
    </DialogContent>
  </Dialog>
}
