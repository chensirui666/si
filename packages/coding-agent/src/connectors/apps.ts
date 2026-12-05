export const builtInApps = [
  { id: 'gmail', name: 'Gmail', toolkit: 'gmail', auth: 'oauth' },
  { id: 'slack', name: 'Slack', toolkit: 'slack', auth: 'oauth' },
  { id: 'discord', name: 'Discord', toolkit: 'discord', auth: 'oauth' },
  { id: 'googlephotos', name: 'Google Photos', toolkit: 'googlephotos', auth: 'oauth' },
  { id: 'youtube', name: 'YouTube', toolkit: 'youtube', auth: 'oauth' },
  { id: 'googlesheets', name: 'Google Sheets', toolkit: 'googlesheets', auth: 'oauth' },
  { id: 'googledrive', name: 'Google Drive', toolkit: 'googledrive', auth: 'oauth' },
  { id: 'googlecalendar', name: 'Google Calendar', toolkit: 'googlecalendar', auth: 'oauth' },
  { id: 'linkedin', name: 'LinkedIn', toolkit: 'linkedin', auth: 'oauth' },
  { id: 'elevenlabs', name: 'ElevenLabs', toolkit: 'elevenlabs', auth: 'api_key' },
  { id: 'reddit', name: 'Reddit', toolkit: 'reddit', auth: 'oauth' },
] as const

export type BuiltInApp = typeof builtInApps[number]
export type AppId = BuiltInApp['id']
export type AppConnectionError = 'connection_failed' | 'authorization_expired' | 'cleanup_failed' | 'revoke_failed' | 'configuration_required'
export type AppConnectionProgress = { phase: 'starting' | 'preparing' } | { phase: 'authorizing'; expiresAt: number }
export type AppConnectionView = {
  id: string
  name: string
  enabled?: boolean
  status: 'disconnected' | 'connecting' | 'enabled' | 'disabled' | 'disconnect_pending'
  attemptId?: string
  progress?: AppConnectionProgress
  error?: AppConnectionError
  hasAccount: boolean
  cleanupPending: boolean
}
export type AppConnectionStart = { app: AppConnectionView; authorization?: { attemptId: string; url: string } }
export type AppConnectionCancel = { app: AppConnectionView; outcome?: 'already_switched' }
export type ComposioSettingsView = { configured: boolean }
