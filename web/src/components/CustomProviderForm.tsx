import { defaultContextWindow as contextDefault, defaultMaxTokens as outputDefault, endpointApis, isModelId, isModelProviderId } from '@agent-learning/model/selection'
import { PlusIcon } from 'lucide-react'
import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useTranslation } from 'react-i18next'
import type { CustomProviderDefinition, EditableModel, EndpointApi, EndpointModel, ModelDiscovery } from '@agent-learning/model'
import type { CustomProviderSaveRequest } from '@agent-learning/server/protocol'
import { discoverProviderModels, getModels, saveCustomProvider } from '../chat/client'
import { normalizeModelEndpoint } from '../chat/model-settings'
import type { CopyKey } from '../i18n/en'
import { errorNotice, NoticeText, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { InlineFeedback } from './ui/feedback'
import { Input } from './ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from './ui/select'
import { DiscoveredModelsDialog } from './DiscoveredModelsDialog'

type Provider = ModelDiscovery['providers'][number]
type Row = { rowId: number; id: string; name: string; contextWindow: string; maxTokens: string }
const row = (rowId: number, model?: EditableModel): Row => ({
  rowId, id: model?.id ?? '', name: model?.name ?? '',
  contextWindow: model?.contextWindow?.toString() ?? '', maxTokens: model?.maxTokens?.toString() ?? '',
})
const limit = (value: string, fallback: number) => value === '' ? fallback : /^\d+$/.test(value) ? Number(value) : NaN

export function CustomProviderForm({ provider, editingId, discovery, onChange, onCancel, onRefresh = getModels, embedded = false }: {
  provider?: Provider
  editingId?: string
  discovery: ModelDiscovery
  onChange(view: ModelDiscovery): void
  onCancel(): void
  onRefresh?: () => Promise<ModelDiscovery | undefined>
  embedded?: boolean
}) {
  const { t } = useTranslation()
  const field = useId()
  const definition = provider?.definition
  const [version, setVersion] = useState(discovery.configVersion)
  const [id, setId] = useState(editingId ?? '')
  const [name, setName] = useState(definition?.name ?? '')
  const [baseUrl, setBaseUrl] = useState(definition?.baseUrl ?? '')
  const [api, setApi] = useState<EndpointApi>(definition?.api ?? endpointApis[0])
  const [action, setAction] = useState<CustomProviderSaveRequest['key']['action']>('keep')
  const [apiKey, setApiKey] = useState('')
  const [rows, setRows] = useState(() => definition?.models.map((model, index) => row(index, model)) ?? [])
  const nextRow = useRef(rows.length)
  const [busy, setBusy] = useState(false)
  const [conflict, setConflict] = useState(false)
  const [saveError, setSaveError] = useState<Notice>()
  const [probeError, setProbeError] = useState<Notice>()
  const [found, setFound] = useState<EndpointModel[]>()
  const [probing, setProbing] = useState(false)
  const probeButton = useRef<HTMLButtonElement>(null)
  const probeRequest = useRef<AbortController | null>(null)
  useEffect(() => () => probeRequest.current?.abort(), [])

  const address = normalizeModelEndpoint(baseUrl)
  const sameEndpoint = !!address && !!definition && api === definition.api && address === normalizeModelEndpoint(definition.baseUrl)
  const storedKey = provider?.authSource === 'file' && provider.authType === 'api_key'
  const reconfirm = provider?.status.state === 'needs-confirmation' || (storedKey || provider?.status.state === 'error') && !sameEndpoint
  const gemini = api === 'google-generative-ai'
  const replacement = (!editingId || action === 'replace') ? apiKey.trim() : ''
  const reuse = editingId && action === 'keep' && sameEndpoint && storedKey && !reconfirm ? editingId : undefined
  const configBlocked = !!discovery.configError || !!editingId && !definition

  function resetProbe() {
    probeRequest.current?.abort()
    setFound(undefined)
    setProbeError(undefined)
    setProbing(false)
  }

  function changeEndpoint(nextUrl: string, nextApi: EndpointApi) {
    if (nextApi !== api || normalizeModelEndpoint(nextUrl) !== address || !address && nextUrl !== baseUrl) {
      resetProbe()
      if (editingId) {
        setAction('keep')
        setApiKey('')
      }
    }
    setBaseUrl(nextUrl)
    setApi(nextApi)
  }

  async function probe() {
    if (!address) { setProbeError({ key: 'settings.endpointInvalid' }); return }
    if (gemini && !replacement && !reuse) { setProbeError({ key: 'settings.geminiKeyRequired' }); return }
    resetProbe()
    const request = new AbortController()
    probeRequest.current = request
    setProbing(true)
    try {
      const result = await discoverProviderModels({ baseUrl: address, api,
        ...(replacement ? { apiKey: replacement } : reuse ? { reuseCredentialFor: reuse } : {}),
      }, request.signal)
      if (!request.signal.aborted) setFound(result)
    } catch (error) {
      if (!request.signal.aborted) setProbeError(errorNotice('settings.probeFailed', error))
    } finally {
      if (!request.signal.aborted) setProbing(false)
    }
  }

  function importModels(selected: ReadonlySet<string>) {
    if (!found) return
    const listed = new Set(found.map(item => item.id))
    const kept = rows.filter(item => selected.has(item.id) || !listed.has(item.id))
    const keptIds = new Set(kept.map(item => item.id))
    const imported = found.filter(item => selected.has(item.id) && !keptIds.has(item.id)).map(item => row(nextRow.current++, {
      ...item, contextWindow: item.contextWindow ?? contextDefault, maxTokens: item.maxTokens ?? outputDefault,
    }))
    setRows([...kept, ...imported])
    setFound(undefined)
    setSaveError(undefined)
  }

  async function refresh() {
    setBusy(true)
    setSaveError(undefined)
    try {
      const latest = await onRefresh()
      if (!latest || latest.configError) {
        setSaveError({ key: latest?.configError ? 'settings.configRepair' : 'model.loadFailed' })
        return
      }
      setVersion(latest.configVersion)
      setConflict(false)
    } catch (error) {
      setSaveError(errorNotice('settings.updateFailed', error))
    } finally { setBusy(false) }
  }

  async function save(event: FormEvent) {
    event.preventDefault()
    if (busy || conflict || configBlocked) return
    const reject = (key: CopyKey) => setSaveError({ key })
    if (!rows.length) return reject('settings.modelRequired')
    const providerId = id
    if (!isModelProviderId(providerId)) return reject('settings.providerIdInvalid')
    if (discovery.reservedProviderIds?.includes(providerId)) return reject('settings.providerIdReserved')
    if (!editingId && discovery.providers.some(item => item.id === providerId)) return reject('settings.providerIdTaken')
    if (!address) return reject('settings.endpointInvalid')
    if (editingId && action === 'keep' && reconfirm) return reject('settings.confirmEndpointKey')
    if (gemini && !replacement && !reuse) return reject('settings.geminiKeyRequired')
    if (action === 'replace' && !replacement) return reject('settings.replacementRequired')
    const models = rows.map(item => ({
      id: item.id, ...(item.name.trim() && { name: item.name.trim() }),
      contextWindow: limit(item.contextWindow, contextDefault), maxTokens: limit(item.maxTokens, outputDefault),
    }))
    if (models.some(item => !isModelId(item.id)) || new Set(models.map(item => item.id)).size !== models.length) return reject('settings.modelIdsInvalid')
    if (models.some(item => !Number.isSafeInteger(item.contextWindow) || item.contextWindow < 1
      || !Number.isSafeInteger(item.maxTokens) || item.maxTokens < 1 || item.maxTokens > item.contextWindow)) return reject('settings.modelLimitsInvalid')
    const key: CustomProviderSaveRequest['key'] = replacement ? { action: 'replace', apiKey: replacement }
      : { action: editingId ? action === 'clear' ? 'clear' : 'keep' : 'clear' }
    const input: CustomProviderDefinition = { baseUrl: address, api, models, ...(name.trim() && { name: name.trim() }) }
    resetProbe()
    setBusy(true)
    setSaveError(undefined)
    try {
      onChange(await saveCustomProvider(providerId, { mode: editingId ? 'edit' : 'create', configVersion: version, definition: input, key }))
    } catch (error) {
      const notice = errorNotice('settings.updateFailed', error)
      if (notice.status === 409) { setConflict(true); return }
      setSaveError(notice)
    } finally { setBusy(false) }
  }

  const updateRow = (rowId: number, key: Exclude<keyof Row, 'rowId'>, value: string) =>
    setRows(previous => previous.map(item => item.rowId === rowId ? { ...item, [key]: value } : item))

  return <form className={embedded ? 'custom-provider-form' : 'model-editor custom-provider-form'}
    aria-label={t(editingId ? 'settings.editCustomProvider' : 'settings.addCustomProvider')} onSubmit={save}>
    <fieldset disabled={busy}>
      <div className="custom-provider-fields">
        <label>{t('settings.providerId')}<Input value={id} autoFocus={!editingId} readOnly={!!editingId} onChange={event => setId(event.target.value)} spellCheck={false} /></label>
        <label>{t('settings.displayName')}<Input value={name} autoFocus={!!editingId} onChange={event => setName(event.target.value)} /></label>
        <label>{t('settings.endpoint')}<Input value={baseUrl} onChange={event => changeEndpoint(event.target.value, api)} inputMode="url" spellCheck={false} placeholder="https://example.com/v1" /></label>
        <div className="model-select-field">
          <label htmlFor={field + '-protocol'}>{t('settings.protocol')}</label>
          <Select value={api} disabled={busy} onValueChange={value => changeEndpoint(baseUrl, value as EndpointApi)}>
            <SelectTrigger id={field + '-protocol'}><SelectValue /></SelectTrigger>
            <SelectContent>{endpointApis.map(item => <SelectItem key={item} value={item}>{item}</SelectItem>)}</SelectContent>
          </Select>
        </div>
      </div>
      {editingId && <div className="model-select-field">
        <label htmlFor={field + '-key-action'}>{t('settings.keyAction')}</label>
        <Select value={action} disabled={busy} onValueChange={value => {
          resetProbe()
          setAction(value as typeof action)
          setApiKey('')
        }}>
          <SelectTrigger id={field + '-key-action'}><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="keep">{t('settings.keyKeep')}</SelectItem>
            <SelectItem value="replace">{t('settings.keyReplace')}</SelectItem>
            {!gemini && <SelectItem value="clear">{t('settings.keyClear')}</SelectItem>}
          </SelectContent>
        </Select>
      </div>}
      {(!editingId || action === 'replace') && <label>{t('settings.modelKeyLabel')}<Input type="password" value={apiKey} autoComplete="off" spellCheck={false}
        onChange={event => { resetProbe(); setApiKey(event.target.value) }} /></label>}
      {!gemini && <p className="settings-help">{t('settings.optionalEndpointKey')}</p>}
      {editingId && action === 'keep' && reconfirm && <InlineFeedback role="status" tone="warning">{t('settings.confirmEndpointKey')}</InlineFeedback>}
      <div className="custom-model-heading">
        <h4 id={field}>{t('settings.modelRows')}</h4>
        <Button ref={probeButton} type="button" variant="outline" disabled={probing} onClick={() => void probe()}>{t(probing ? 'settings.probing' : 'settings.probe')}</Button>
      </div>
      {probeError && <>
        <InlineFeedback role="alert"><NoticeText notice={probeError} /></InlineFeedback>
        <p className="settings-help">{t('settings.probeManual')}</p>
      </>}
      {rows.length ? <><p className="settings-help">{t('settings.modelLimitsHelp')}</p>
      <div className="custom-provider-models" role="group" aria-labelledby={field}>
        {rows.map((item, index) => <div className="custom-provider-fields" key={item.rowId} role="group" aria-label={t('settings.modelRow', { number: index + 1 })}>
          <label>{t('settings.modelId')}<Input value={item.id} onChange={event => updateRow(item.rowId, 'id', event.target.value)} spellCheck={false} /></label>
          <label>{t('settings.displayName')}<Input value={item.name} onChange={event => updateRow(item.rowId, 'name', event.target.value)} /></label>
          <label>{t('settings.contextWindow')}<Input inputMode="numeric" placeholder={String(contextDefault)} value={item.contextWindow} onChange={event => updateRow(item.rowId, 'contextWindow', event.target.value)} /></label>
          <label>{t('settings.maxOutput')}<Input inputMode="numeric" placeholder={String(outputDefault)} value={item.maxTokens} onChange={event => updateRow(item.rowId, 'maxTokens', event.target.value)} /></label>
          <Button type="button" size="sm" variant="destructive" aria-label={t('settings.removeModel', { number: index + 1 })}
            onClick={() => setRows(previous => previous.filter(draft => draft.rowId !== item.rowId))}>{t('common.delete')}</Button>
        </div>)}
      </div></> : <p className="custom-model-empty">{t('settings.modelRowsEmpty')}</p>}
      <Button type="button" variant="outline" size="sm" onClick={() => {
        const added = row(nextRow.current++)
        setRows(previous => [...previous, added])
        if (saveError?.key === 'settings.modelRequired') setSaveError(undefined)
      }}><PlusIcon aria-hidden="true" />{t('settings.addModel')}</Button>
    </fieldset>
    {configBlocked && <InlineFeedback role="alert">{t(discovery.configError ? 'settings.configRepair' : 'settings.providerRemoved')}</InlineFeedback>}
    {saveError && <InlineFeedback role="alert"><NoticeText notice={saveError} /></InlineFeedback>}
    {conflict && <div className="feedback-with-action">
      <InlineFeedback tone="warning" role="alert">{t('settings.configConflict')}</InlineFeedback>
      <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void refresh()}>{t('settings.reloadConfig')}</Button>
    </div>}
    <div className="provider-actions">
      <Button type="button" variant="secondary" disabled={busy} onClick={onCancel}>{t('common.cancel')}</Button>
      <Button type="submit" disabled={busy || conflict || configBlocked}>{t(busy ? 'common.saving' : 'common.save')}</Button>
    </div>
    {found && <DiscoveredModelsDialog candidates={found} configured={new Set(rows.map(item => item.id))}
      onApply={importModels} onClose={() => setFound(undefined)} restoreFocus={() => probeButton.current?.focus()} />}
  </form>
}
