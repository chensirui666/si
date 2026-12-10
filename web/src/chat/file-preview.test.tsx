import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, test, vi } from 'vitest'
import type { RunningState, SessionFileMetadata } from '@agent-learning/server/protocol'
import { actOnSessionFile, getSessionFileContent, getSessionFileMetadata } from './client'
import { useFilePreview } from './file-preview'

vi.mock('./client', () => ({
  getSessionFileMetadata: vi.fn(),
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
  const { result, rerender } = renderHook(({ session }) => useFilePreview(session, null), { initialProps: { session: 'session-a' } })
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
  rerender({ session: 'session-b' })
  expect(last?.aborted).toBe(true)
  expect(result.current.file).toBeUndefined()
  open('old.txt')
  await waitFor(() => expect(getSessionFileContent).toHaveBeenCalledTimes(4))
  const pending = vi.mocked(getSessionFileContent).mock.calls[3]?.[2]
  act(() => result.current.close())
  expect(pending?.aborted).toBe(true)
  expect(result.current.file).toBeUndefined()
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
    ({ running }) => useFilePreview('session-a', running), { initialProps: { running: null } },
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
  const { result } = renderHook(() => useFilePreview('session-a', null))
  await act(async () => result.current.open({ path: 'report.pdf' }, document.createElement('button')))
  expect(actOnSessionFile).toHaveBeenCalledWith('session-a', 'open', 'report.pdf', expect.any(AbortSignal))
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
    ({ running }) => useFilePreview('session-a', running), { initialProps: { running: batch } },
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
  expect(result.current.file).toBeUndefined()
})

test('switching files discards the result of an in-flight background check', async () => {
  const readMetadata = vi.mocked(getSessionFileMetadata).mockImplementation(async (_, path) => metadata(path))
  vi.mocked(getSessionFileContent).mockImplementation(async (_, file) => file.name)
  const { result, rerender } = renderHook<ReturnType<typeof useFilePreview>, { running: RunningState }>(
    ({ running }) => useFilePreview('session-a', running), { initialProps: { running: batch } },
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
