import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import type { RunningState, SessionFileMetadata } from '@agent-learning/server/protocol'
import { type FileScope, getDirectoryListing, actOnSessionFile, getSessionFileContent, getSessionFileMetadata } from './client'
import { RequestError } from '../i18n/messages'
import { useFilePreview } from './file-preview'

vi.mock('./client', () => ({
  getSessionFileMetadata: vi.fn(),
  getDirectoryListing: vi.fn(),
  getSessionFileContent: vi.fn(),
  actOnSessionFile: vi.fn(),
}))

function metadata(path: string, version = '1', kind: SessionFileMetadata['kind'] = 'text'): SessionFileMetadata {
  return { name: path, path: `/work/${path}`, kind, version, size: 100, canOpen: true, desktopAvailable: true }
}

beforeEach(() => { vi.resetAllMocks() })

test('switching files, closing, and switching sessions cancel obsolete requests', async () => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path))
  let finishOldRead: (value: string) => void = () => {}
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name === 'old.txt'
    ? await new Promise<string>(resolve => { finishOldRead = resolve }) : 'new text')
  const { result, rerender } = renderHook(({ session }) => useFilePreview(session as FileScope, null), { initialProps: { session: 'session:session-a' } })
  const trigger = document.createElement('button')
  const open = (path: string) => act(() => result.current.open({ path }, trigger))
  open('old.txt')
  await waitFor(() => expect(getSessionFileContent).toHaveBeenCalledTimes(1))
  const first = vi.mocked(getSessionFileContent).mock.calls[0]?.[2]
  open('new.txt')
  expect(first?.aborted).toBe(true)
  await waitFor(() => expect(result.current.file?.content).toBe('new text'))
  await act(async () => finishOldRead('obsolete text'))
  expect(result.current.file?.content).toBe('new text')
  open('old.txt')
  await waitFor(() => expect(getSessionFileContent).toHaveBeenCalledTimes(3))
  const last = vi.mocked(getSessionFileContent).mock.calls[2]?.[2]
  rerender({ session: 'session:session-b' })
  expect(last?.aborted).toBe(true)
  expect(result.current.file).toBeUndefined()
  open('old.txt')
  await waitFor(() => expect(getSessionFileContent).toHaveBeenCalledTimes(4))
  const pending = vi.mocked(getSessionFileContent).mock.calls[3]?.[2]
  act(() => result.current.close())
  expect(pending?.aborted).toBe(true)
  expect(result.current.panelOpen).toBe(false)
  expect(result.current.file?.target.path).toBe('old.txt')
  vi.mocked(getSessionFileContent).mockResolvedValue('retried')
  await act(async () => result.current.togglePanel(trigger))
  expect(result.current.file?.content).toBe('retried')
})

test('tool batch settlement checks metadata once and reloads content only for a changed version', async () => {
  let version = 1
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path, String(version), 'markdown'))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => `version ${file.version}`)
  const toolBatch: RunningState = {
    kind: 'task', runId: 'run', assistantMessageId: 'round', phase: 'tools',
    activeTools: [{ assistantMessageId: 'round', contentIndex: 0 }, { assistantMessageId: 'round', contentIndex: 1 }],
  }
  const { result, rerender } = renderHook<ReturnType<typeof useFilePreview>, { running: RunningState }>(
    ({ running }) => useFilePreview('session:session-a', running), { initialProps: { running: null } },
  )
  act(() => result.current.open({ path: 'report.md' }, document.createElement('button')))
  await waitFor(() => expect(result.current.file?.content).toBe('version 1'))
  const initialImageRevision = result.current.imageRevision
  rerender({ running: toolBatch })
  rerender({ running: { ...toolBatch, activeTools: [toolBatch.activeTools[1]!] } })
  expect(getSessionFileMetadata).toHaveBeenCalledTimes(1)
  rerender({ running: null })
  await waitFor(() => expect(getSessionFileMetadata).toHaveBeenCalledTimes(2))
  expect(getSessionFileContent).toHaveBeenCalledTimes(1)
  expect(result.current.imageRevision).toBe(initialImageRevision + 1)
  rerender({ running: { ...toolBatch, assistantMessageId: 'next' } })
  version = 2
  rerender({ running: null })
  await waitFor(() => expect(result.current.file?.content).toBe('version 2'))
  expect(getSessionFileMetadata).toHaveBeenCalledTimes(3)
  expect(getSessionFileContent).toHaveBeenCalledTimes(2)
})

test('document formats open through the desktop action without fetching content', async () => {
  vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('report.pdf', '1', 'external'))
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  const { result } = renderHook(() => useFilePreview('session:session-a', null))
  await act(async () => result.current.open({ path: 'report.pdf' }, document.createElement('button')))
  expect(actOnSessionFile).toHaveBeenCalledWith('session:session-a', 'open', 'report.pdf', expect.any(AbortSignal))
  expect(getSessionFileContent).not.toHaveBeenCalled()
  expect(result.current.file).toBeUndefined()
})

const batch: RunningState = { kind: 'task', runId: 'run', assistantMessageId: 'round', phase: 'tools', activeTools: [] }

test('a settling batch does not interrupt the active open of an external file', async () => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path, '1', path.endsWith('.pdf') ? 'external' : 'text'))
  vi.mocked(getSessionFileContent).mockResolvedValue('existing text')
  let finishOpen!: () => void
  vi.mocked(actOnSessionFile).mockImplementation(() => new Promise(resolve => {
    finishOpen = () => resolve({ status: 'opened' })
  }))
  const { result, rerender } = renderHook<ReturnType<typeof useFilePreview>, { running: RunningState }>(
    ({ running }) => useFilePreview('session:session-a', running), { initialProps: { running: batch } },
  )
  const trigger = document.createElement('button')
  act(() => result.current.open({ path: 'prior.txt' }, trigger))
  await waitFor(() => expect(result.current.file?.content).toBe('existing text'))
  act(() => result.current.open({ path: 'report.pdf' }, trigger))
  await waitFor(() => expect(actOnSessionFile).toHaveBeenCalledTimes(1))
  const signal = vi.mocked(actOnSessionFile).mock.calls[0]![3]
  rerender({ running: null })
  expect(signal.aborted).toBe(false)
  expect(getSessionFileMetadata).toHaveBeenCalledTimes(2)
  await act(async () => finishOpen())
  expect(result.current.file?.content).toBe('existing text')
})

test('switching files discards the result of an in-flight background check', async () => {
  const readMetadata = vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name)
  const { result, rerender } = renderHook<ReturnType<typeof useFilePreview>, { running: RunningState }>(
    ({ running }) => useFilePreview('session:session-a', running), { initialProps: { running: batch } },
  )
  const trigger = document.createElement('button')
  act(() => result.current.open({ path: 'prior.txt' }, trigger))
  await waitFor(() => expect(result.current.file?.content).toBe('prior.txt'))
  let finishCheck!: (file: SessionFileMetadata) => void
  readMetadata.mockImplementationOnce(() => new Promise(resolve => { finishCheck = resolve }))
  rerender({ running: null })
  const signal = readMetadata.mock.calls[1]![2]
  act(() => result.current.open({ path: 'next.txt' }, trigger))
  expect(signal.aborted).toBe(true)
  await waitFor(() => expect(result.current.file?.content).toBe('next.txt'))
  await act(async () => finishCheck(metadata('prior.txt', '2')))
  expect(result.current.file?.content).toBe('next.txt')
  expect(getSessionFileContent).toHaveBeenCalledTimes(2)
})

test('keeps the browser open for PDF and revalidates a draft only for its confirmed session', async () => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path, '1', path.endsWith('.pdf') ? 'external' : 'text'))
  vi.mocked(getSessionFileContent).mockImplementation(async scope => String(scope))
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  vi.mocked(getDirectoryListing).mockImplementation(() => new Promise(() => {}))
  const { result, rerender } = renderHook((scope: FileScope) => useFilePreview(scope, null), { initialProps: 'workspace:a' as FileScope })
  const trigger = document.createElement('button')
  act(() => {
    result.current.togglePanel(trigger)
  })
  act(() => {
    result.current.browse()
    result.current.toggleDirectory('./src')
    result.current.directories.load('.')
    result.current.directories.load('.')
  })
  expect(getDirectoryListing).toHaveBeenCalledTimes(1)
  const signal = vi.mocked(getDirectoryListing).mock.calls[0]![2]
  await act(async () => result.current.open({ path: './manual.pdf' }, trigger))
  expect(result.current.treeOpen).toBe(true)
  expect(result.current.file).toBeUndefined()
  await act(async () => result.current.open({ path: './src/a.ts' }, trigger))
  expect(result.current.file?.content).toBe('workspace:a')
  act(() => result.current.newTab())
  await act(async () => result.current.activate(result.current.tabs[0]))
  const ids = result.current.tabs.map(tab => tab.id)
  expect(ids).toHaveLength(2)
  result.current.promote('a', 'new')
  rerender('session:new')
  expect(result.current.tabs.map(tab => tab.id)).toEqual(ids)
  expect(result.current.activeTabId).toBe(ids[0])
  expect(signal.aborted).toBe(true)
  expect(result.current.expanded.has('./src')).toBe(true)
  await waitFor(() => expect(result.current.file?.content).toBe('session:new'))
  rerender('session:other')
  expect(result.current.panelOpen).toBe(false)
  expect(result.current.tabs).toHaveLength(0)
  expect(result.current.treeOpen).toBe(true)
  expect(result.current.file).toBeUndefined()
  expect(result.current.expanded.size).toBe(0)
})

test('a workspace change clears cached directories and never promotes a different project', async () => {
  vi.mocked(getDirectoryListing).mockResolvedValue({ path: '/a', entries: [], truncated: false })
  const { result, rerender } = renderHook((scope: FileScope) => useFilePreview(scope, null), { initialProps: 'workspace:a' as FileScope })
  await act(async () => {
    result.current.togglePanel(document.createElement('button'))
    result.current.directories.load('.')
  })
  expect(result.current.directories.cache.size).toBe(1)
  rerender('workspace:b')
  expect(result.current.directories.cache.size).toBe(0)
  act(() => result.current.togglePanel(document.createElement('button')))
  result.current.promote('a', 'new')
  rerender('session:new')
  expect(result.current.panelOpen).toBe(false)
  expect(result.current.tabs).toHaveLength(0)
  expect(result.current.treeOpen).toBe(true)
})

test('drops previous metadata and content if a subsequent request crosses the boundary', async () => {
  const error = new RequestError({ key: 'file.error.outside_workspace' })
  vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('guide.md'))
  vi.mocked(getSessionFileContent).mockRejectedValueOnce(error).mockResolvedValue('guide')
  vi.mocked(actOnSessionFile).mockRejectedValue(error)
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const trigger = document.createElement('button')
  await act(async () => result.current.open({ path: 'guide.md' }, trigger))
  expect(result.current.file?.metadata).toBeUndefined()
  await act(async () => result.current.refresh())
  expect(result.current.file?.content).toBe('guide')
  await act(async () => result.current.runAction('open'))
  expect(result.current.file?.metadata).toBeUndefined()
  expect(result.current.file?.content).toBeUndefined()
  expect(result.current.file?.error?.key).toBe('file.error.outside_workspace')
})

test('retains the last complete preview across transient metadata and content refresh failures', async () => {
  const first = metadata('guide.md')
  const next = metadata('guide.md', '2')
  vi.mocked(getSessionFileMetadata).mockResolvedValueOnce(first).mockRejectedValueOnce(new Error('offline')).mockResolvedValue(next)
  vi.mocked(getSessionFileContent).mockResolvedValueOnce('original').mockRejectedValueOnce(new RequestError({ key: 'file.error.changed' }))
    .mockResolvedValue('updated')
  const { result } = renderHook(() => useFilePreview('workspace:a', null))
  await act(async () => result.current.open({ path: 'guide.md' }, document.createElement('button')))
  for (const key of ['file.error.request_failed', 'file.error.changed']) {
    await act(async () => result.current.refresh())
    expect(result.current.file).toMatchObject({ loading: false, content: 'original', metadata: first, error: { key } })
  }
  await act(async () => result.current.refresh())
  expect(result.current.file).toMatchObject({ loading: false, content: 'updated', metadata: next })
  expect(result.current.file?.error).toBeUndefined()
})

test.each(['outside_workspace', 'not_found', 'protected_path', 'symlink', 'not_file'] as const)(
  'discards stale files and directory listings after %s', async code => {
    const error = new RequestError({ key: `file.error.${code}` })
    vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('guide.md'))
    vi.mocked(getSessionFileContent).mockResolvedValueOnce('guide').mockRejectedValueOnce(error)
    vi.mocked(getDirectoryListing).mockResolvedValueOnce({ path: '/work', entries: [], truncated: false }).mockRejectedValueOnce(error)
    const { result } = renderHook(() => useFilePreview('session:a', null))
    await act(async () => {
      result.current.directories.load('.')
      result.current.open({ path: 'guide.md' }, document.createElement('button'))
    })
    expect(result.current.file?.content).toBe('guide')
    expect(result.current.directories.cache.get('.')?.listing).toBeDefined()
    await act(async () => {
      result.current.directories.refresh()
      result.current.refresh()
    })
    expect(result.current.directories.cache.get('.')).toEqual({ error: error.notice })
    expect(result.current.file?.content).toBeUndefined()
    expect(result.current.file?.metadata).toBeUndefined()
    expect(result.current.file?.error).toEqual(error.notice)
  },
)

test.each(['initial', 'refresh'])('opening a PDF during a slow %s read leaves no loading preview', async phase => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) =>
    metadata(path, '1', path.endsWith('.pdf') ? 'external' : 'text'))
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  const content = vi.mocked(getSessionFileContent)
  if (phase === 'refresh') content.mockResolvedValueOnce('existing')
  let finish!: (text: string) => void
  content.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  const { result } = renderHook(() => useFilePreview('workspace:a', null))
  const trigger = document.createElement('button')
  act(() => result.current.togglePanel(trigger))
  act(() => { result.current.browse(); result.current.setPanelWidth(560) })
  await act(async () => result.current.open({ path: 'slow.txt' }, trigger))
  if (phase === 'refresh') await act(async () => result.current.refresh())
  expect(result.current.file?.loading).toBe(true)
  const signal = content.mock.calls.at(-1)![2]
  content.mockResolvedValueOnce('resumed')
  await act(async () => result.current.open({ path: 'report.pdf' }, trigger))
  expect(signal.aborted).toBe(true)
  expect(actOnSessionFile).toHaveBeenCalledOnce()
  await act(async () => finish('obsolete'))
  expect(result.current.treeVisible).toBe(true)
  expect(result.current.tabs).toHaveLength(1)
  expect(result.current.file).toMatchObject({ loading: false, content: 'resumed', target: { path: 'slow.txt' } })
})

test('restores the view, file and expanded folders without overriding a hidden tree', async () => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name)
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  act(() => result.current.togglePanel(button))
  expect(result.current).toMatchObject({ panelOpen: true, activeTab: { kind: 'home' }, treeOpen: true, treeVisible: false })
  act(() => {
    result.current.browse()
    result.current.toggleDirectory('./src')
    result.current.hideTree()
  })
  await act(async () => result.current.open({ path: 'first.txt' }, button))
  act(() => result.current.close())
  expect(result.current.panelOpen).toBe(false)
  act(() => result.current.togglePanel(button))
  expect(result.current).toMatchObject({ panelOpen: true, activeTab: { kind: 'file' }, treeOpen: false, file: { content: 'first.txt' } })
  expect(result.current.expanded.has('./src')).toBe(true)
  act(() => result.current.newTab())
  await act(async () => result.current.open({ path: 'second.txt' }, button))
  expect(result.current).toMatchObject({ activeTab: { kind: 'file' }, treeOpen: false, file: { content: 'second.txt' } })
})

test.each(['panel', 'home'])('checks the file version when returning from %s and only reloads changed content', async from => {
  const read = vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('guide.txt'))
  const content = vi.mocked(getSessionFileContent).mockResolvedValueOnce('first').mockResolvedValueOnce('second')
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  const leave = () => act(() => from === 'panel' ? result.current.close() : result.current.newTab())
  const resume = () => act(async () => from === 'panel' ? result.current.togglePanel(button) : result.current.activate(result.current.tabs[0]))
  await act(async () => result.current.open({ path: 'guide.txt' }, button))
  const original = result.current.file
  leave()
  await resume()
  expect(result.current.file).toBe(original)
  expect(read).toHaveBeenCalledTimes(2)
  expect(content).toHaveBeenCalledTimes(1)
  leave()
  read.mockResolvedValue(metadata('guide.txt', '2'))
  await resume()
  expect(result.current.file?.content).toBe('second')
  expect(read).toHaveBeenCalledTimes(3)
  expect(content).toHaveBeenCalledTimes(2)
})

test('failed desktop opens leave the active tab intact, with a local retry', async () => {
  vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('report.pdf', '1', 'external'))
  const error = new RequestError({ key: 'file.error.open_failed' })
  vi.mocked(actOnSessionFile).mockRejectedValueOnce(error).mockResolvedValue({ status: 'opened' })
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const trigger = document.createElement('button')
  act(() => result.current.togglePanel(trigger))
  const original = result.current.tabs
  await act(async () => result.current.open({ path: 'report.pdf' }, trigger))
  expect(result.current.tabs).toBe(original)
  expect(result.current.externalError?.notice).toEqual(error.notice)
  await act(async () => result.current.runAction('open', 'report.pdf'))
  expect(result.current.externalError).toBeUndefined()
  expect(getSessionFileContent).not.toHaveBeenCalled()
})

test('reuses the empty tab, resolves aliases and line links, and closes to the nearest tab', async () => {
  vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path.replace(/^\.\//, ''), '1', 'markdown'))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name)
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const trigger = document.createElement('button')
  const open = (path: string, line?: number) => act(async () => result.current.open({ path, line }, trigger))
  act(() => result.current.togglePanel(trigger))
  const first = result.current.activeTabId!
  act(() => result.current.browse())
  expect(result.current.activeTab).toEqual({ kind: 'files-empty', id: first })
  await open('./one.md')
  expect(result.current.activeTabId).toBe(first)
  await open('two.md')
  const second = result.current.activeTabId!
  await open('one.md', 10)
  expect(result.current.tabs).toHaveLength(2)
  expect(result.current.activeTab).toMatchObject({ id: first, source: true, file: { target: { line: 10 } } })
  expect(getSessionFileContent).toHaveBeenCalledTimes(2)
  act(() => result.current.newTab())
  const third = result.current.activeTabId!
  await act(async () => result.current.activate(result.current.tabs[1]))
  act(() => result.current.closeTab(second))
  expect(result.current.activeTabId).toBe(third)
  await act(async () => result.current.closeTab(third))
  expect(result.current.activeTabId).toBe(first)
  act(() => result.current.closeTab(first))
  expect(result.current).toMatchObject({ tabs: [], panelOpen: false, activeTabId: undefined })
  act(() => result.current.togglePanel(trigger))
  expect(result.current.activeTab?.kind).toBe('home')
})

test('an alias resolved after its tab closed cannot select the removed id', async () => {
  const read = vi.mocked(getSessionFileMetadata).mockResolvedValue(metadata('a.ts'))
  vi.mocked(getSessionFileContent).mockResolvedValue('a')
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  await act(async () => result.current.open({ path: 'a.ts' }, button))
  const removed = result.current.activeTabId!
  act(() => result.current.newTab())
  let resolve!: (file: SessionFileMetadata) => void
  read.mockImplementationOnce(() => new Promise(done => { resolve = done }))
  act(() => result.current.open({ path: './a.ts' }, button))
  act(() => result.current.closeTab(removed))
  await act(async () => resolve(metadata('a.ts')))
  expect(result.current.activeTabId).not.toBe(removed)
  expect(result.current.activeTab).toMatchObject({ kind: 'file', file: { content: 'a' } })
})

test('concurrent probes preserve click order, skip external files and never steal focus', async () => {
  const pending = new Map<string, (value: SessionFileMetadata) => void>()
  const read = vi.mocked(getSessionFileMetadata).mockImplementation((_, path) =>
    new Promise(resolve => pending.set(path, resolve)))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name)
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  act(() => result.current.togglePanel(button))
  act(() => result.current.browse())
  act(() => {
    for (const path of ['a.ts', 'report.pdf', 'b.ts']) result.current.open({ path }, button)
  })
  expect(read.mock.calls.every(call => !call[2].aborted)).toBe(true)
  await act(async () => pending.get('b.ts')!(metadata('b.ts')))
  expect(result.current.file?.content).toBe('b.ts')
  await act(async () => {
    pending.get('a.ts')!(metadata('a.ts'))
    pending.get('report.pdf')!(metadata('report.pdf', '1', 'external'))
  })
  expect(result.current.tabs.map(tab => tab.kind === 'file' && tab.file.target.path)).toEqual(['a.ts', 'b.ts'])
  expect(result.current.activeTabId).toBe(result.current.tabs[1].id)
  expect(actOnSessionFile).toHaveBeenCalledOnce()
  expect(getSessionFileContent).toHaveBeenCalledOnce()
})

test('only an explicit retry opens an external file after metadata failed', async () => {
  vi.mocked(getSessionFileMetadata).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue(metadata('book.xlsx', '1', 'external'))
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  await act(async () => result.current.open({ path: 'book.xlsx' }, button))
  expect(result.current.file?.error).toBeDefined()
  act(() => result.current.close())
  await act(async () => result.current.togglePanel(button))
  expect(getSessionFileMetadata).toHaveBeenCalledTimes(2)
  expect(actOnSessionFile).not.toHaveBeenCalled()
  await act(async () => result.current.activate(result.current.tabs[0]))
  expect(actOnSessionFile).toHaveBeenCalledExactlyOnceWith('session:a', 'open', 'book.xlsx', expect.any(AbortSignal))
  expect(result.current.tabs).toHaveLength(0)
  expect(result.current.panelOpen).toBe(false)
  expect(getSessionFileContent).not.toHaveBeenCalled()
})

test('removing the last external error does not cancel the next file probe', async () => {
  let finish!: (value: SessionFileMetadata) => void
  vi.mocked(getSessionFileMetadata).mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce(metadata('doc.pdf', '1', 'external'))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
  vi.mocked(actOnSessionFile).mockResolvedValue({ status: 'opened' })
  vi.mocked(getSessionFileContent).mockResolvedValue('next')
  const { result } = renderHook(() => useFilePreview('session:a', null))
  const button = document.createElement('button')
  await act(async () => result.current.open({ path: 'doc.pdf' }, button))
  await act(async () => {
    result.current.open({ path: 'doc.pdf' }, button)
    result.current.open({ path: 'next.ts' }, button)
  })
  await act(async () => finish(metadata('next.ts')))
  expect(result.current.tabs).toHaveLength(1)
  expect(result.current.file?.content).toBe('next')
})
