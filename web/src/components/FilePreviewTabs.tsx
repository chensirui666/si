import { useLayoutEffect, useRef } from 'react'
import { FilePlusIcon, FolderOpenIcon, PanelRightIcon, PlusIcon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { FilePreviewController } from '../chat/file-preview'
import { fileName } from '../chat/deliverables'
import { Button } from './ui/button'
import { FileTypeIcon } from './FileTypeIcon'

export function FilePreviewTabs({ tabs, activeTabId, activate, closeTab, newTab, close, panelWidth, panelId, dialog }:
  FilePreviewController & { panelId: string; dialog: boolean }) {
  const { t } = useTranslation()
  const label = t(dialog ? 'common.close' : 'file.panel')
  const CloseIcon = dialog ? XIcon : PanelRightIcon
  const list = useRef<HTMLDivElement>(null)
  const focusTab = useRef(false)
  function remove(id: number) {
    focusTab.current = true
    closeTab(id)
  }
  useLayoutEffect(() => {
    const row = list.current
    const current = row?.querySelector<HTMLElement>('[data-active]')
    if (!row || !current) return
    if (focusTab.current) {
      current.querySelector<HTMLButtonElement>('[role="tab"]')?.focus({ preventScroll: true })
      focusTab.current = false
    }
    const start = current.offsetLeft
    const end = start + current.offsetWidth
    if (start < row.scrollLeft) row.scrollLeft = start
    else if (end > row.scrollLeft + row.clientWidth) row.scrollLeft = end - row.clientWidth
  }, [activeTabId, tabs.length, panelWidth])

  return <header className="file-panel-controls">
    <div className="file-tabs" role="tablist" aria-label={t('file.tabs')} ref={list}>
      {tabs.map((tab, index) => {
        const active = tab.id === activeTabId
        const path = tab.kind === 'file' ? tab.file.metadata?.path ?? tab.file.target.path : undefined
        const name = path ? fileName(path) : t(tab.kind === 'home' ? 'file.tabHome' : 'file.select')
        const closeLabel = t('file.closeTab', { name })
        return <div key={tab.id} className="file-tab" data-active={active || undefined}>
          <Button type="button" role="tab" id={panelId + '-tab-' + tab.id} aria-controls={panelId}
            size="xs" variant="ghost" aria-selected={active} tabIndex={active ? 0 : -1}
            title={path ?? name} aria-label={name} onClick={() => activate(tab)}
            onKeyDown={event => {
              if (event.key === 'Delete') return remove(tab.id)
              const next = event.key === 'ArrowRight' ? index + 1 : event.key === 'ArrowLeft' ? index - 1
                : event.key === 'Home' ? 0 : event.key === 'End' ? tabs.length - 1 : undefined
              if (next === undefined) return
              event.preventDefault()
              const destination = tabs[(next + tabs.length) % tabs.length]
              if (destination === tab) return
              focusTab.current = true
              activate(destination)
            }}>
            {path ? <FileTypeIcon path={path} small /> : tab.kind === 'home'
              ? <FilePlusIcon aria-hidden="true" /> : <FolderOpenIcon aria-hidden="true" />}
            <span className="file-entry-name">{name}</span>
          </Button>
          <Button type="button" size="icon-sm" variant="ghost" title={closeLabel} aria-label={closeLabel}
            onClick={() => remove(tab.id)}><XIcon aria-hidden="true" /></Button>
        </div>
      })}
    </div>
    <Button type="button" size="icon-sm" variant="ghost" title={t('file.newTab')} aria-label={t('file.newTab')}
      onClick={newTab}><PlusIcon aria-hidden="true" /></Button>
    <Button type="button" size="icon" variant="ghost" title={label} aria-label={label}
      aria-expanded={dialog ? undefined : true} onClick={() => close()}><CloseIcon aria-hidden="true" /></Button>
  </header>
}
