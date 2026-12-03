import { ChevronDownIcon, DownloadIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { getSessionExport, type SessionExportFormat } from '../chat/client'
import { Button } from './ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from './ui/dropdown-menu'

const formats = [
  { value: 'markdown', label: 'Markdown' },
  { value: 'html', label: 'HTML' },
  { value: 'json', label: 'JSON' },
] as const

export function SessionExport({ sessionId, onFailureChange }: { sessionId: string; onFailureChange(failed: boolean): void }) {
  const { t } = useTranslation()
  const label = t('chat.exportConversation')
  const formatLabel = t('chat.exportFormat')

  async function download(format: SessionExportFormat) {
    onFailureChange(false)
    try {
      const { filename, file } = await getSessionExport(sessionId, format)
      const link = document.createElement('a')
      const url = URL.createObjectURL(file)
      link.href = url
      link.download = filename
      // Give the browser time to begin reading the download before releasing its URL.
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      link.click()
    } catch {
      onFailureChange(true)
    }
  }

  return <div className="session-export">
    <Button type="button" variant="secondary" size="sm" className="rounded-e-none"
      title={label} aria-label={label} onClick={() => void download('markdown')}>
      <DownloadIcon aria-hidden="true" />
      <span className="session-export-label">{label}</span>
    </Button>
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="secondary" size="icon-sm" className="rounded-s-none border-s border-[var(--border)]"
          title={formatLabel} aria-label={formatLabel}>
          <ChevronDownIcon aria-hidden="true" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {formats.map(({ value, label }) => <DropdownMenuItem key={value} onSelect={() => void download(value)}>
          {label}
        </DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu>
  </div>
}
