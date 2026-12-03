import { useState } from 'react'
import { ArrowUpRightIcon, LoaderCircleIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '../components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from '../components/ui/dialog'
import { InlineFeedback } from '../components/ui/feedback'
import { Input } from '../components/ui/input'
import { NoticeText, type Notice } from '../i18n/messages'
import { PluginIcon } from './PluginAppRow'
import './mcp-connection.css'

const authorizationNotices = new Map<string, Notice['key']>([
  ['MCP authorization failed or expired. Start authorization again.', 'plugins.authorizationNotCompleted'],
  ['MCP authorization was declined.', 'plugins.authorizationDeclined'],
])

export type McpConnectionAction = 'login' | 'token' | 'prepare' | 'connect'

type Props = {
  name: string
  pluginName?: string
  logoUrl?: string
  composerIconUrl?: string
  action: McpConnectionAction
  phase: 'ready' | 'connecting' | 'opening' | 'authorizing' | 'connected' | 'paused'
  error?: string
  notice?: Notice
  authorizationUrl?: string
  canCancelAuthorization: boolean
  onSubmit(token?: string): void
  onClose(): void
  onCancelAuthorization(): void
  restoreFocus(): void
}

export function McpConnectionCard({ name, pluginName, logoUrl, composerIconUrl, action, phase, error, notice,
  authorizationUrl, canCancelAuthorization, onSubmit, onClose, onCancelAuthorization, restoreFocus }: Props) {
  const { t } = useTranslation()
  const [token, setToken] = useState('')
  const running = phase === 'connecting' || phase === 'opening' || phase === 'authorizing'
  const ready = phase === 'ready'
  const account = pluginName ?? name
  const noticeKey = notice?.detail && authorizationNotices.get(notice.detail)
  const serviceErrorKey = error && authorizationNotices.get(error)
  const failureNotice = noticeKey ? { key: noticeKey } : notice
  const failure = serviceErrorKey ? t(serviceErrorKey) : error
  const description = phase === 'connected' ? t('plugins.connectedDescription')
    : phase === 'paused' ? t('plugins.status.disabled')
      : phase === 'opening' ? t('plugins.openingSignIn')
        : phase === 'authorizing' ? t('plugins.stage.authorizing')
          : running ? t('plugins.loadingConnection')
            : action === 'login' ? t(pluginName ? 'plugins.signInDescription' : 'mcp.signInDescription', { name: account })
              : action === 'prepare' ? t('plugins.dependenciesDescription')
                : action === 'token' ? t('plugins.tokenDescription')
                  : t('plugins.connectionDescription', { name })

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="form-dialog mcp-connection-dialog" closeLabel={t('common.close')}
      onPointerDownOutside={event => event.preventDefault()} onCloseAutoFocus={event => {
        event.preventDefault()
        restoreFocus()
      }}>
      <PluginIcon src={logoUrl} fallbackSrc={composerIconUrl} />
      <DialogTitle>{t('plugins.connectTitle', { name })}</DialogTitle>
      <DialogDescription role={running || phase === 'connected' ? 'status' : undefined}>
        {running && <LoaderCircleIcon className="plugin-install-spinner" aria-hidden="true" />}
        {phase === 'connecting' ? <span className="sr-only">{description}</span> : description}
      </DialogDescription>
      {(failureNotice || failure && ready) && <InlineFeedback className="mcp-connection-notice" tone="info" role="alert">
        {failureNotice ? <NoticeText notice={failureNotice} /> : failure}
      </InlineFeedback>}
      {action === 'login' ? <>
        {ready && <Button type="button" className="h-auto min-h-9 whitespace-normal [overflow-wrap:anywhere]" onClick={() => onSubmit()}>
          {t('plugins.signIn', { name: account })}<ArrowUpRightIcon aria-hidden="true" />
        </Button>}
        {authorizationUrl && phase === 'authorizing' && <Button asChild variant="secondary">
          <a href={authorizationUrl} target="_blank" rel="noopener noreferrer">
            {t('mcp.openOAuth')}<ArrowUpRightIcon aria-hidden="true" />
          </a>
        </Button>}
        {canCancelAuthorization && <Button type="button" variant="ghost" onClick={onCancelAuthorization}>{t('mcp.cancelOAuth')}</Button>}
      </> : <form className="provider-form" onSubmit={event => {
        event.preventDefault()
        if (ready && (action !== 'token' || token.trim())) onSubmit(action === 'token' ? token.trim() : undefined)
      }}>
        {action === 'token' && phase !== 'connected' && phase !== 'paused' && <>
          <label htmlFor="mcp-connection-token">{t('mcp.token')}</label>
          <Input id="mcp-connection-token" type="password" autoComplete="off" required disabled={!ready}
            value={token} onChange={event => setToken(event.target.value)} />
        </>}
        <div className="provider-actions">
          <Button type="button" variant={phase === 'connected' ? 'default' : 'outline'}
            onClick={onClose}>
            {t(phase === 'connected' ? 'common.done' : 'common.cancel')}
          </Button>
          {ready && <Button type="submit" disabled={action === 'token' && !token.trim()}>
            {t(action === 'prepare' ? 'plugins.installDependencies' : 'plugins.connect')}
          </Button>}
        </div>
      </form>}
    </DialogContent>
  </Dialog>
}
