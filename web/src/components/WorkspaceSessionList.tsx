import { useId, useMemo, useState } from 'react'
import { AlarmClockIcon, FolderIcon, FolderOpenIcon, LoaderCircleIcon, SquarePenIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { SessionSummary, WorkspaceView } from '@agent-learning/server/protocol'
import { Button } from './ui/button'
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from './ui/collapsible'
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip'
import { SidebarDismiss } from './ui/sidebar'
import './workspace-session-list.css'

const collapsedSessionCount = 5
const statusLabels = {
  running: 'chat.sessionRunning',
  waiting: 'chat.sessionWaiting',
  unread: 'chat.sessionCompletedUnread',
  failed: 'chat.sessionFailedUnread',
} as const

type WorkspaceSessionListProps = {
  workspace: WorkspaceView['workspaces'][number]
  sessions: readonly SessionSummary[] | null
  activeSessionId: string | null
  bound: boolean
  showDraft: boolean
  draftSelected: boolean
  creating: boolean
  onNewSession: (workspaceId?: string) => void
  onOpenSession: (sessionId: string) => void
  isUnread: (session: SessionSummary) => boolean
}

function compareSessions(a: SessionSummary, b: SessionSummary) {
  const activityA = Math.max(Date.parse(a.createdAt), a.lastUserMessageAt ?? -Infinity)
  const activityB = Math.max(Date.parse(b.createdAt), b.lastUserMessageAt ?? -Infinity)
  if (activityA !== activityB) return activityB - activityA
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1
}

export function WorkspaceSessionList({ workspace, sessions, activeSessionId, bound, showDraft, draftSelected, creating, onNewSession, onOpenSession, isUnread }: WorkspaceSessionListProps) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(true)
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const ordered = useMemo(() => (sessions ?? []).filter(item => item.workspaceId === workspace.id).sort(compareSessions), [sessions, workspace.id])
  const visible = expanded ? ordered : ordered.slice(0, collapsedSessionCount)

  const Folder = open ? FolderOpenIcon : FolderIcon
  return <Collapsible open={open} onOpenChange={setOpen} className="sidebar-workspace" role="group" aria-label={workspace.name}>
    <div className="workspace-row" data-bound={bound}>
      <CollapsibleTrigger asChild>
        <Button className="workspace-toggle" variant="ghost" size="sm" title={workspace.path}>
          <Folder aria-hidden="true" /><span>{workspace.name}</span>
        </Button>
      </CollapsibleTrigger>
      <Tooltip>
        <SidebarDismiss>
          <TooltipTrigger asChild>
            <Button className="workspace-add-session" variant="ghost" size="icon-sm" aria-label={t('chat.create')}
              disabled={!workspace.available || creating} onClick={() => onNewSession(workspace.id)}>
              <SquarePenIcon aria-hidden="true" />
            </Button>
          </TooltipTrigger>
        </SidebarDismiss>
        <TooltipContent className="workspace-new-chat-tooltip" side="right" sideOffset={8} collisionPadding={8}>
          {t(workspace.available ? 'chat.newChatTooltip' : 'chat.workspaceUnavailable')}
        </TooltipContent>
      </Tooltip>
    </div>
    <CollapsibleContent>
      <div className="workspace-conversations" id={listId}>
        {showDraft && <SidebarDismiss>
          <Button className="workspace-conversation" variant="ghost" aria-label={t('chat.unsent')} aria-current={draftSelected ? 'page' : undefined} onClick={() => onNewSession()}>{t('chat.new')}</Button>
        </SidebarDismiss>}
        {visible.map(item => {
          const result = item.lastResult && isUnread(item) ? item.lastResult.status : undefined
          const status = item.activity ?? (result === 'completed' ? 'unread' : result)
          const statusDescription = status ? `session-status-${item.id}` : undefined
          const statusLabel = status ? t(statusLabels[status]) : undefined
          const alarmDescription = item.hasScheduledTask ? `schedule-mark-${item.id}` : undefined
          const descriptions = [statusDescription, alarmDescription].filter(Boolean).join(' ') || undefined

          return <SidebarDismiss key={item.id}>
            <Button className="workspace-conversation" variant="ghost" data-session-id={item.id} data-session-status={status}
              aria-current={item.id === activeSessionId ? 'page' : undefined} aria-describedby={descriptions} onClick={() => onOpenSession(item.id)}>
              <span className="sidebar-session-title" title={item.name}>{item.name}</span>
              {status === 'waiting' && <span className="workspace-session-waiting" aria-hidden="true">{statusLabel}</span>}
              {status === 'running' && <LoaderCircleIcon className="workspace-session-spinner size-3.5" aria-hidden="true" />}
              {(status === 'unread' || status === 'failed') && <span className="workspace-session-dot" title={statusLabel} aria-hidden="true" />}
              {statusLabel && <span id={statusDescription} hidden>{statusLabel}</span>}
              {alarmDescription && <>
                <AlarmClockIcon className="workspace-conversation-alarm" aria-hidden="true" />
                <span id={alarmDescription} hidden>{t('schedule.sessionMark')}</span>
              </>}
            </Button>
          </SidebarDismiss>
        })}
      </div>
      {ordered.length > collapsedSessionCount && <Button className="workspace-session-toggle" variant="ghost" size="sm"
        aria-expanded={expanded} aria-controls={listId} onClick={() => setExpanded(value => !value)}>
        {t(expanded ? 'chat.collapseSessions' : 'chat.showAllSessions')}
      </Button>}
    </CollapsibleContent>
  </Collapsible>
}
