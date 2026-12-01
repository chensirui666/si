import { afterEach, describe, expect, it, vi } from 'vitest'
import { AgentSession } from '../src/agent-session.js'
import { Sessions } from '../src/sessions.js'
import { SessionStore } from '../src/session-store.js'

afterEach(() => vi.useRealTimers())

describe('Sessions', () => {
  it('allocates independent session IDs with an empty-session title', async () => {
    const sessions = new Sessions({
      resolveDirectory: async id => `/project/${id}`,
      createSession: resolveDirectory => ({ resolveDirectory, close: async () => {} }),
    })
    const [a1, b1, a2] = await Promise.all([sessions.create('a'), sessions.create('b'), sessions.create('a')])
    expect(sessions.list()).toEqual([a1, b1, a2])
    expect(new Set([a1.id, b1.id, a2.id]).size).toBe(3)
    expect([a1.name, b1.name, a2.name]).toEqual(['新会话', '新会话', '新会话'])
    expect(await sessions.get(a2.id)?.resolveDirectory()).toBe('/project/a')
    expect(sessions.get('missing')).toBeUndefined()
    await sessions.close()
  })

  it('blocks a creation that is waiting on directory validation when shutdown begins', async () => {
    const directory = Promise.withResolvers<string>()
    const sessions = new Sessions({
      resolveDirectory: () => directory.promise,
      createSession: () => ({ close: async () => { throw new Error('unexpected session') } }),
    })
    const opening = sessions.create('a')
    const closing = sessions.close()
    directory.resolve('/project/a')
    await expect(opening).rejects.toMatchObject({ code: 'closed' })
    await closing
    expect(sessions.list()).toEqual([])
  })

  it('keeps one instance for concurrent viewers and restores only after cleanup', async () => {
    vi.useFakeTimers()
    const store = SessionStore.open(':memory:')
    const exited = Promise.withResolvers<void>()
    const onReleased = vi.fn()
    const releaseTools = vi.fn(() => exited.promise)
    const close = vi.fn(async () => {})
    const createSession = vi.fn(() => ({ close }))
    const sessions = new Sessions({ store, resolveDirectory: async () => '/project', createSession, releaseTools, onReleased })
    const { id } = await sessions.create('workspace')
    const first = sessions.tryAcquirePublic(id)!
    const second = sessions.tryAcquirePublic(id)!
    first.release()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(close).not.toHaveBeenCalled()
    second.release()
    await vi.advanceTimersByTimeAsync(299_999)
    const revisited = sessions.tryAcquirePublic(id)!
    expect(revisited.session).toBe(first.session)
    await vi.advanceTimersByTimeAsync(1)
    revisited.release()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(close).toHaveBeenCalledWith('idle')
    expect(releaseTools).toHaveBeenCalledTimes(1)
    expect(sessions.tryAcquirePublic(id)).toBeNull()
    const waiting = vi.fn()
    const cancelled = new AbortController()
    const abandoned = sessions.acquirePublic(id, cancelled.signal, waiting)
    const rejected = expect(abandoned).rejects.toMatchObject({ name: 'AbortError' })
    const alive = sessions.acquirePublic(id, new AbortController().signal, waiting)
    cancelled.abort()
    await rejected
    expect(waiting).toHaveBeenCalledTimes(2)
    expect(createSession).toHaveBeenCalledTimes(1)
    exited.resolve()
    const restored = await alive
    expect(onReleased).toHaveBeenCalledWith(id)
    expect(createSession).toHaveBeenCalledTimes(2)
    expect(restored?.session).not.toBe(first.session)
    expect(sessions.list().map(item => item.id)).toEqual([id])
    restored?.release()
    await sessions.close()
    store.close()
  })

  it('starts the idle window after the last background job ends', async () => {
    vi.useFakeTimers()
    const store = SessionStore.open(':memory:')
    let running = true
    const close = vi.fn(async () => {})
    const sessions = new Sessions({
      store, resolveDirectory: async () => '/project', createSession: () => ({ close }),
      hasBackgroundJobs: () => running,
    })
    const { id } = await sessions.create('workspace')
    await vi.advanceTimersByTimeAsync(600_000)
    expect(close).not.toHaveBeenCalled()
    running = false
    sessions.activityChanged(id)
    await vi.advanceTimersByTimeAsync(299_999)
    expect(close).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(close).toHaveBeenCalledExactlyOnceWith('idle')
    await sessions.close()
    store.close()
  })

  it('restores a saved paused queue after idle cleanup', async () => {
    vi.useFakeTimers()
    const store = SessionStore.open(':memory:')
    const summary = { id: 'saved-chat', workspaceId: 'workspace', createdAt: '2026-12-01T00:00:00.000Z', name: 'Saved chat' }
    store.save(summary.id, { summary, pending: [{
      input: { clientMessageId: 'queued', modelId: 'deepseek-flash', text: '留待下次运行' },
      text: '留待下次运行', status: 'queued', acceptedSeq: 1,
    }] })
    const sessions = new Sessions({
      store, resolveDirectory: async () => '/project',
      createSession: (resolveDirectory, persistence) => new AgentSession({ resolveDirectory, persistence }),
    })
    const first = sessions.tryAcquirePublic(summary.id)!
    expect(first.session.hasActiveWork()).toBe(false)
    first.release()
    await vi.advanceTimersByTimeAsync(300_000)
    expect(store.loadSession(summary.id)?.pending).toMatchObject([{ status: 'queued', text: '留待下次运行' }])
    const reopened = sessions.tryAcquirePublic(summary.id)!
    expect(reopened.session).not.toBe(first.session)
    const subscription = reopened.session.subscribe(new AbortController().signal)
    expect((await subscription.next()).value).toMatchObject({
      type: 'snapshot', snapshot: { interaction: { queue: { paused: expect.any(String), items: [{ text: '留待下次运行' }] } } },
    })
    await subscription.return?.()
    reopened.release()
    await sessions.close()
    store.close()
  })
})
