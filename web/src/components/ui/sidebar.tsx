import { useTranslation } from 'react-i18next'
import { createContext, useContext, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement, type ReactNode, type Ref } from 'react'
import * as Sheet from '@radix-ui/react-dialog'
import { PanelLeftIcon } from 'lucide-react'
import { ResizeDivider, useResizableWidth, useViewportWidth } from './ResizeDivider'
import { Button } from './button'

// shadcn/ui Sidebar's desktop offcanvas and mobile Sheet, scoped to the left rail.
const mobileQuery = '(max-width: 600px)'
const sidebarId = 'chat-sidebar'
const SidebarContext = createContext<{ mobile: boolean; open: boolean; toggle: () => void; dismissOnMobile: () => void } | null>(null)

function subscribeToViewport(update: () => void) {
  const query = window.matchMedia?.(mobileQuery)
  query?.addEventListener('change', update)
  return () => query?.removeEventListener('change', update)
}

export function useSidebar() {
  const sidebar = useContext(SidebarContext)
  if (!sidebar) throw new Error('SidebarProvider is required')
  return sidebar
}

export function SidebarProvider({ children }: { children: ReactNode }) {
  const mobile = useSyncExternalStore(subscribeToViewport, () => window.matchMedia?.(mobileQuery).matches ?? false)
  const [openDesktop, setOpenDesktop] = useState(true)
  const [openMobile, setOpenMobile] = useState(false)
  const open = mobile ? openMobile : openDesktop
  return <SidebarContext.Provider value={{ mobile, open, toggle: () => setOpenDesktop(value => !value), dismissOnMobile: () => { if (mobile) setOpenMobile(false) } }}>
    <Sheet.Root open={mobile && openMobile} onOpenChange={setOpenMobile}>
      <div className="chat-layout" data-slot="sidebar-wrapper" data-sidebar-expanded={!mobile && openDesktop}>
        {children}
      </div>
    </Sheet.Root>
  </SidebarContext.Provider>
}

export function Sidebar({ children, panelOpen }: { children: ReactNode; panelOpen: boolean }) {
  const { t } = useTranslation()
  const { mobile, open } = useSidebar()
  const viewport = useViewportWidth()
  const reserved = 360 + (panelOpen && viewport >= 1024 ? 320 : 0)
  const size = useResizableWidth('agent-learning:sidebar-width', 260, 200, Math.min(400, Math.max(200, viewport - reserved)))
  const sidebar = useRef<HTMLElement>(null)
  useLayoutEffect(() => {
    const layout = sidebar.current?.parentElement
    if (!layout) return
    layout.style.setProperty('--sidebar-width', size.width + 'px')
    return () => { layout.style.removeProperty('--sidebar-width') }
  }, [mobile, size.width])
  if (mobile) return <Sheet.Portal>
    <Sheet.Overlay className="sidebar-overlay" />
    <Sheet.Content className="sidebar-sheet" aria-describedby={undefined}>
      <Sheet.Title className="sr-only">{t('sidebar.title')}</Sheet.Title>
      <Sheet.Close asChild>
        <Button className="sidebar-sheet-close" type="button" variant="ghost" size="icon" aria-label={t('sidebar.collapse')} title={t('sidebar.collapse')}>
          <PanelLeftIcon aria-hidden="true" />
        </Button>
      </Sheet.Close>
      <aside id={sidebarId} data-slot="sidebar" className="chat-sidebar" aria-label={t('sidebar.title')}>{children}</aside>
    </Sheet.Content>
  </Sheet.Portal>
  return <aside ref={sidebar} id={sidebarId} data-slot="sidebar" className="chat-sidebar" aria-label={t('sidebar.title')} hidden={!open}>
    {children}
    {open && <ResizeDivider label={t('sidebar.resize')} side="left" size={size} />}
  </aside>
}

export function SidebarTrigger({ ref }: { ref?: Ref<HTMLButtonElement> }) {
  const { t } = useTranslation()
  const { mobile, open, toggle } = useSidebar()
  const label = t(open ? 'sidebar.collapse' : 'sidebar.expand')
  const button = <Button ref={ref} className="sidebar-toggle" type="button" variant="ghost" size="icon" aria-label={label} title={label}
    aria-expanded={open} aria-controls={sidebarId} onClick={mobile ? undefined : toggle}>
    <PanelLeftIcon aria-hidden="true" />
  </Button>
  return mobile ? <Sheet.Trigger asChild>{button}</Sheet.Trigger> : button
}

export function SidebarDismiss({ children }: { children: ReactElement }) {
  const { mobile } = useSidebar()
  return mobile ? <Sheet.Close asChild>{children}</Sheet.Close> : children
}
