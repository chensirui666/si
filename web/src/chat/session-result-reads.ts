import { useEffect, useMemo, useRef, useState } from 'react'
import type { ConversationSnapshot, SessionSummary } from '@agent-learning/server/protocol'

const initializedKey = 'agent-learning:session-results-initialized'
const readPrefix = 'agent-learning:session-result-read:'
type ReadMark = Pick<NonNullable<SessionSummary['lastResult']>, 'runId' | 'finishedAt' | 'goalChecked'>

function hasRead(mark: ReadMark | undefined, result: ReadMark) {
  return mark !== undefined && (mark.finishedAt > result.finishedAt
    || mark.runId === result.runId && (!result.goalChecked || mark.goalChecked))
}

function storedRead(id: string): ReadMark | undefined {
  try {
    const mark: { runId?: unknown; finishedAt?: unknown; goalChecked?: unknown } | null = JSON.parse(localStorage.getItem(readPrefix + id) ?? 'null')
    if (typeof mark?.runId === 'string' && typeof mark.finishedAt === 'number' && Number.isFinite(mark.finishedAt)) {
      return { runId: mark.runId, finishedAt: mark.finishedAt, ...(mark.goalChecked === true && { goalChecked: true }) }
    }
  } catch { /* The current page can still remember what was read. */ }
}

function saveRead(id: string, { runId, finishedAt, goalChecked }: ReadMark): ReadMark {
  const mark = { runId, finishedAt, ...(goalChecked && { goalChecked }) }
  const saved = storedRead(id)
  if (saved && hasRead(saved, mark)) return saved
  try { localStorage.setItem(readPrefix + id, JSON.stringify(mark)) }
  catch { /* The current page can still remember what was read. */ }
  return mark
}

function canReadResult() {
  return document.visibilityState === 'visible' && document.hasFocus()
}

export function useSessionResultReads(sessions: SessionSummary[] | null, active: SessionSummary | undefined,
  snapshot: ConversationSnapshot | null) {
  const initialized = useRef(false)
  const [reads, setReads] = useState<ReadonlyMap<string, ReadMark> | null>(null)
  const [focused, setFocused] = useState(canReadResult)

  useEffect(() => {
    const update = () => setFocused(canReadResult())
    document.addEventListener('visibilitychange', update)
    window.addEventListener('focus', update)
    window.addEventListener('blur', update)
    return () => {
      document.removeEventListener('visibilitychange', update)
      window.removeEventListener('focus', update)
      window.removeEventListener('blur', update)
    }
  }, [])

  useEffect(() => {
    if (!sessions) return
    // Start tracking new results after the first confirmed directory arrives.
    let firstList = !initialized.current
    try { firstList = firstList && localStorage.getItem(initializedKey) === null }
    catch { /* Use a baseline for this page. */ }
    const marks = new Map<string, ReadMark>()
    for (const { id, lastResult } of sessions) {
      if (!lastResult) continue
      const mark = firstList ? saveRead(id, lastResult) : storedRead(id)
      if (mark) marks.set(id, mark)
    }
    if (firstList) {
      try { localStorage.setItem(initializedKey, '1') }
      catch { /* Keep the baseline for this page. */ }
    }
    initialized.current = true
    setReads(previous => {
      const next = new Map(previous)
      for (const [id, mark] of marks) if (!hasRead(next.get(id), mark)) next.set(id, mark)
      return next
    })
  }, [sessions])

  useEffect(() => {
    function syncRead(event: StorageEvent) {
      if (!event.key?.startsWith(readPrefix)) return
      const id = event.key.slice(readPrefix.length)
      const mark = storedRead(id)
      if (mark) setReads(previous => hasRead(previous?.get(id), mark) ? previous : new Map(previous).set(id, mark))
    }
    window.addEventListener('storage', syncRead)
    return () => window.removeEventListener('storage', syncRead)
  }, [])

  const result = active?.lastResult
  const activeId = active?.id
  const runs = snapshot?.runs
  const loaded = useMemo(() => result && runs?.some(run => run.id === result.runId && run.status === result.status
    && (!result.goalChecked || run.goalCheck?.outcome === 'done')), [result, runs])
  const shown = focused && loaded ? result : undefined

  useEffect(() => {
    if (!reads || !activeId || !shown || hasRead(reads.get(activeId), shown)) return
    const frame = requestAnimationFrame(() => {
      if (!canReadResult()) return
      const mark = saveRead(activeId, shown)
      setReads(previous => hasRead(previous?.get(activeId), mark) ? previous : new Map(previous).set(activeId, mark))
    })
    return () => cancelAnimationFrame(frame)
  }, [reads, activeId, shown])

  return ({ id, lastResult }: SessionSummary) => reads !== null && lastResult !== undefined
    && (id !== activeId || shown?.runId !== lastResult.runId) && !hasRead(reads.get(id), lastResult)
}
