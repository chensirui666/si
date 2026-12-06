import { readFirstSend, recentSessionKey } from '../chat/drafts'

export type MainSection = 'home' | 'scheduled' | 'plugins'
export type PageLocation = { section: MainSection; homeSessionId: string | null; scheduleId?: string }

const pageLocationKey = 'agent-learning:page-location'

export function readPageLocation(): PageLocation {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pageLocationKey) ?? 'null')
    if (saved && (saved.section === 'home' || saved.section === 'scheduled' || saved.section === 'plugins')
      && (saved.homeSessionId === null || typeof saved.homeSessionId === 'string' && saved.homeSessionId !== '')
      && (saved.scheduleId === undefined || typeof saved.scheduleId === 'string' && saved.scheduleId !== '')) {
      return { section: saved.section, homeSessionId: saved.homeSessionId, scheduleId: saved.scheduleId }
    }
  } catch { /* Use the usual startup location when browser storage is unavailable. */ }

  let homeSessionId = null
  try {
    if (!readFirstSend()) homeSessionId = localStorage.getItem(recentSessionKey) || null
  } catch { /* The new-session page is still usable. */ }
  return { section: readFirstSend('schedule') ? 'scheduled' : 'home', homeSessionId }
}

export function writePageLocation(location: PageLocation) {
  try { sessionStorage.setItem(pageLocationKey, JSON.stringify(location)) }
  catch { /* Navigation continues in memory. */ }
}
