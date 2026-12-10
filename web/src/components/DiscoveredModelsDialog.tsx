import { useRef, useState } from 'react'
import type { EndpointModel } from '@agent-learning/model'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import { Checkbox } from './ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogTitle } from './ui/dialog'
import { Input } from './ui/input'

export function DiscoveredModelsDialog({ candidates, configured, onApply, onClose, restoreFocus }: {
  candidates: EndpointModel[]
  configured: ReadonlySet<string>
  onApply(selected: ReadonlySet<string>): void
  onClose(): void
  restoreFocus(): void
}) {
  const { t } = useTranslation()
  const search = useRef<HTMLInputElement>(null)
  const [query, setQuery] = useState('')
  const [selected, setSelected] = useState(() => new Set(candidates.filter(item => configured.has(item.id)).map(item => item.id)))
  const filter = query.trim().toLowerCase()
  const visible = candidates.filter(item => item.name.toLowerCase().includes(filter) || item.id.toLowerCase().includes(filter))
  const allVisible = visible.length > 0 && visible.every(item => selected.has(item.id))
  const removesConfigured = candidates.some(item => configured.has(item.id) && !selected.has(item.id))

  return <Dialog open onOpenChange={open => { if (!open) onClose() }}>
    <DialogContent className="discovered-models-dialog" overlayClassName="provider-delete-overlay" closeLabel={t('common.close')}
      onOpenAutoFocus={event => { event.preventDefault(); search.current?.focus() }}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus() }}>
      <DialogTitle>{t('settings.discoveredModels')}</DialogTitle>
      <DialogDescription className="sr-only">{t('settings.discoveredModelsHelp')}</DialogDescription>
      <div className="discovered-models-toolbar">
        <Input ref={search} type="search" aria-label={t('settings.searchDiscoveredModels')} placeholder={t('settings.searchDiscoveredModels')}
          value={query} onChange={event => setQuery(event.target.value)} />
        <Button type="button" variant="ghost" size="sm" disabled={!visible.length} onClick={() => {
          const next = new Set(selected)
          for (const item of visible) {
            if (allVisible) next.delete(item.id)
            else next.add(item.id)
          }
          setSelected(next)
        }}>{t(allVisible ? 'settings.deselectVisibleModels' : 'settings.selectVisibleModels')}</Button>
      </div>
      <div className="discovered-models-list">
        {visible.length ? visible.map(item => <label key={item.id}>
          <Checkbox checked={selected.has(item.id)} onChange={event => {
            const next = new Set(selected)
            if (event.target.checked) next.add(item.id)
            else next.delete(item.id)
            setSelected(next)
          }} />
          <span>{item.name}{item.name !== item.id && <small>{item.id}</small>}</span>
          {configured.has(item.id) ? <small>{t(selected.has(item.id) ? 'settings.modelAlreadyConfigured' : 'settings.modelWillBeRemoved')}</small>
            : selected.has(item.id) && <small>{t('settings.modelNewlySelected')}</small>}
        </label>) : <p role="status">{t(candidates.length ? 'settings.discoveredModelsNoMatch' : 'settings.probeEmpty')}</p>}
      </div>
      <div className="provider-actions">
        <Button type="button" variant="secondary" onClick={onClose}>{t('common.cancel')}</Button>
        <Button type="button" disabled={!selected.size && !removesConfigured} onClick={() => onApply(selected)}>
          {t('settings.importModels', { count: selected.size })}
        </Button>
      </div>
    </DialogContent>
  </Dialog>
}
