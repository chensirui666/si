import { useState, type FormEvent } from 'react'
import { PlusIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { McpServerView, SaveMcpServerRequest } from '@agent-learning/server/protocol'
import { saveMcpServer } from '../chat/client'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { InlineFeedback } from './ui/feedback'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'

export function reserveAuthorizationPopup() {
  const popup = window.open('about:blank', '_blank')
  if (popup) popup.opener = null
  return popup
}

function sameAddress(left: string | undefined, right: string) {
  try { return left !== undefined && new URL(left).href === new URL(right).href }
  catch { return false }
}

type Props = {
  original?: McpServerView
  servers: McpServerView[] | null
  refresh: () => Promise<McpServerView[] | undefined>
  onClose: () => void
  onSaved: (server: McpServerView, popup: Window | null | undefined) => void
  restoreFocus: () => void
}

export function McpSettings({ original, servers, refresh, onClose, onSaved, restoreFocus }: Props) {
  const { t } = useTranslation()
  const http = original?.transport === 'http' ? original : undefined
  const stdio = original?.transport === 'stdio' ? original : undefined
  const [transport, setTransport] = useState(original?.transport ?? 'http')
  const [name, setName] = useState(original?.name ?? '')
  const [url, setUrl] = useState(http?.url ?? '')
  const [command, setCommand] = useState(stdio?.command ?? '')
  const [args, setArgs] = useState(() => (stdio?.args ?? []).map((value, id) => ({ id, value })))
  const [nextArgId, setNextArgId] = useState(args.length)
  const [authMode, setAuthMode] = useState(http?.authMode ?? 'token')
  const [token, setToken] = useState('')
  const [clientId, setClientId] = useState(http?.clientId ?? '')
  const [clientSecret, setClientSecret] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState<Notice>()

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !name.trim() || !(transport === 'stdio' ? command.trim() : url.trim())) return
    const input: SaveMcpServerRequest = transport === 'stdio'
      ? { transport, name: name.trim(), command: command.trim(), args: args.map(arg => arg.value) }
      : { transport, name: name.trim(), url: url.trim(), authMode, ...(authMode === 'token'
          ? { ...(token.trim() && { token: token.trim() }) }
          : { clientId: clientId.trim(), ...(clientId.trim() && clientSecret.trim() && { clientSecret: clientSecret.trim() }) }) }
    const popup = transport === 'http' && authMode === 'oauth' && (!original?.hasCredential || !sameAddress(http?.url, url))
      ? reserveAuthorizationPopup() : undefined
    const originalIds = new Set(servers?.map(server => server.id))
    setBusy(true)
    setNotice(undefined)

    try {
      let saved: McpServerView
      try { saved = await saveMcpServer(input, original?.id) }
      catch (error) {
        const failure = errorNotice('settings.updateFailed', error)
        if (failure.key !== 'request.network' && failure.key !== 'request.invalid' && !(failure.status && failure.status >= 500)) throw error
        const matches = (server: McpServerView) => server.name === input.name && (input.transport === 'stdio'
          ? server.transport === 'stdio' && server.command === input.command
            && JSON.stringify(server.args) === JSON.stringify(input.args)
          : server.transport === 'http' && sameAddress(server.url, input.url) && server.authMode === input.authMode
            && (input.authMode === 'token' ? server.hasCredential : (server.clientId ?? '') === clientId.trim()))
        const current = await refresh()
        const registered = original
          ? !token && !clientSecret && !matches(original) && current?.find(server => server.id === original.id && matches(server))
          : !clientSecret && current?.find(server => !originalIds.has(server.id) && matches(server))
        if (!registered) throw error
        saved = registered
      }
      onSaved(saved, popup)
    } catch (error) {
      popup?.close()
      setNotice(errorNotice('settings.updateFailed', error))
    } finally { setBusy(false) }
  }

  const retainedToken = http?.authMode === 'token' && http.hasCredential && sameAddress(http?.url, url)
  return <Dialog open onOpenChange={open => { if (!open && !busy) onClose() }}>
    <DialogContent className="form-dialog" closeLabel={t('common.close')} onCloseAutoFocus={event => {
      event.preventDefault()
      restoreFocus()
    }}>
      <DialogTitle>{t(original ? 'plugins.editCustom' : 'mcp.add')}</DialogTitle>
      <DialogDescription>{t('plugins.customDescription')}</DialogDescription>
      <form className="provider-form" onSubmit={save}>
        <div className="settings-field">
          <label htmlFor="mcp-transport">{t('plugins.transport')}</label>
          <Select value={transport} onValueChange={(value: typeof transport) => setTransport(value)} disabled={busy || Boolean(original)}>
            <SelectTrigger id="mcp-transport"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="http">{t('plugins.http')}</SelectItem>
              <SelectItem value="stdio">{t('plugins.stdio')}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <label htmlFor="mcp-name">{t('mcp.name')}</label>
        <Input id="mcp-name" required autoComplete="off" value={name} disabled={busy} onChange={event => setName(event.target.value)} />
        {transport === 'stdio' ? <>
          <label htmlFor="mcp-command">{t('plugins.command')}</label>
          <Input id="mcp-command" required autoComplete="off" spellCheck={false} value={command} disabled={busy}
            onChange={event => setCommand(event.target.value)} />
          <fieldset className="plugin-arguments">
            <legend>{t('plugins.arguments')}</legend>
            {args.map((arg, index) => <div key={arg.id}>
              <Input aria-label={t('plugins.argument', { index: index + 1 })} autoComplete="off" spellCheck={false} value={arg.value} disabled={busy}
                onChange={event => setArgs(args.map(item => item.id === arg.id ? { ...item, value: event.target.value } : item))} />
              <Button type="button" variant="ghost" size="icon-sm" aria-label={t('plugins.removeArgument', { index: index + 1 })}
                disabled={busy} onClick={() => setArgs(args.filter(item => item.id !== arg.id))}><XIcon aria-hidden="true" /></Button>
            </div>)}
            <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => {
              setArgs([...args, { id: nextArgId, value: '' }])
              setNextArgId(nextArgId + 1)
            }}><PlusIcon aria-hidden="true" />{t('plugins.addArgument')}</Button>
          </fieldset>
          <p className="settings-help">{t('plugins.localProgramHelp')}</p>
        </> : <>
          <label htmlFor="mcp-url">{t('mcp.url')}</label>
          <Input id="mcp-url" required type="url" autoComplete="off" spellCheck={false} value={url} disabled={busy}
            onChange={event => setUrl(event.target.value)} />
          <div className="settings-field">
            <label htmlFor="mcp-auth">{t('mcp.authMode')}</label>
            <Select value={authMode} disabled={busy} onValueChange={(value: typeof authMode) => {
              setAuthMode(value)
              setToken('')
              setClientSecret('')
            }}>
              <SelectTrigger id="mcp-auth"><SelectValue /></SelectTrigger>
              <SelectContent>
                <SelectItem value="token">{t('mcp.token')}</SelectItem>
                <SelectItem value="oauth">{t('mcp.oauth')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {authMode === 'token' ? <>
            <label htmlFor="mcp-token">{t('mcp.token')}</label>
            <Input id="mcp-token" type="password" required={!retainedToken} autoComplete="off" spellCheck={false} value={token} disabled={busy}
              placeholder={retainedToken ? t('mcp.replaceToken') : undefined} onChange={event => setToken(event.target.value)} />
          </> : <>
            {http?.authMode === 'oauth' && <InlineFeedback tone="info">{t(http.hasCredential ? 'mcp.oauthSaved' : 'mcp.oauthMissing')}</InlineFeedback>}
            <label htmlFor="mcp-client-id">{t('mcp.clientId')}</label>
            <Input id="mcp-client-id" autoComplete="off" spellCheck={false} value={clientId} disabled={busy}
              onChange={event => { setClientId(event.target.value); setClientSecret('') }} />
            {clientId.trim() && <>
              <label htmlFor="mcp-client-secret">{t('mcp.clientSecret')}</label>
              <Input id="mcp-client-secret" type="password" autoComplete="off" spellCheck={false} value={clientSecret} disabled={busy}
                onChange={event => setClientSecret(event.target.value)} />
            </>}
          </>}
        </>}
        {notice && <InlineFeedback role="alert"><NoticeText notice={notice} /></InlineFeedback>}
        <div className="provider-actions">
          <Button type="button" variant="secondary" disabled={busy} onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" disabled={busy}>{t(busy ? 'common.saving' : 'common.save')}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
