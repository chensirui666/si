import { expect, test } from 'vitest'
import type { ConversationMessage } from '@agent-learning/server/protocol'
import { collectDeliverables, matchDeliverable, parseFileLink, resolveFileLink } from './deliverables'

test('recognizes local destinations with line ranges and preserves unchecked path components', () => {
  expect(parseFileLink('file:///tmp/check/../report%20one.md#L10-L12')).toEqual({
    path: '/tmp/check/../report one.md', line: 10, endLine: 12,
  })
  expect(parseFileLink('~/report%23one.md#L2')).toEqual({ path: '~/report#one.md', line: 2, endLine: 2 })
  expect(parseFileLink('../report.md#L20-L2')).toEqual({ path: '../report.md' })
  expect(resolveFileLink('assets/image.png', '/work/docs')).toBe('/work/docs/assets/image.png')
  expect(resolveFileLink('/tmp/image.png', '/work/docs')).toBe('/tmp/image.png')
  for (const url of ['https://example.com/report.md', '//example.com/pic.png', '#fragment', '?query', 'mailto:user@example.com',
    'file://remote/report.md', '%00', 'broken%2', 'javascript:alert(1)']) expect(parseFileLink(url)).toBeUndefined()
})

function result(id: string, runId: string, toolName: string, fields: Partial<ConversationMessage> = {}): ConversationMessage {
  return {
    id, runId, toolCall: { assistantMessageId: 'a', contentIndex: 0, actualArguments: { path: './report.md' } },
    message: { role: 'toolResult', toolCallId: id, toolName, content: [], isError: false, timestamp: 1 }, ...fields,
  }
}

test('scopes successful mutations and presentations to their own run and matches uniquely', () => {
  const groups = collectDeliverables([
    result('a', 'one', 'write', { fileOperation: { kind: 'modified', path: '/work/report.md' } }),
    result('b', 'one', 'present', { presentedFiles: [{ path: '/work/report.md', description: 'Summary' }] }),
    result('c', 'two', 'present', { presentedFiles: [{ path: '/else/report.md' }, { path: '/work/report.md' }] }),
    result('d', 'three', 'read', { fileOperation: { kind: 'read', path: '/work/report.md' } }),
    result('e', 'three', 'edit', { toolErrorCode: 'interrupted', fileOperation: { kind: 'modified', path: '/work/report.md' } }),
  ], new Map())
  expect(groups.get('one')?.files).toEqual([{ path: '/work/report.md', description: 'Summary' }])
  expect(matchDeliverable('report.md', groups.get('one'), '/work')).toBe('/work/report.md')
  expect(matchDeliverable('./report.md', groups.get('one'), '/work')).toBe('/work/report.md')
  expect(matchDeliverable('report.md', groups.get('two'), '/work')).toBeUndefined()
  expect(matchDeliverable('/else/report.md', groups.get('two'), '/work')).toBe('/else/report.md')
  expect(groups.has('three')).toBe(false)
})

test('deduplicates an external mutation and presentation of the same file', () => {
  const groups = collectDeliverables([
    result('a', 'one', 'write', { fileChange: {
      operation: 'create', displayPath: '../tmp/report.md', key: 'change-key', omittedReason: 'budget',
    } }),
    result('b', 'one', 'present', { presentedFiles: [{ path: '/tmp/report.md' }] }),
  ], new Map(), undefined, '/work')
  expect(matchDeliverable('report.md', groups.get('one'), '/work')).toBe('/tmp/report.md')
  expect(matchDeliverable('../tmp/report.md', groups.get('one'), '/work')).toBe('/tmp/report.md')
})

test('matches explicit workspace paths even when bare file names are ambiguous', () => {
  const groups = collectDeliverables([
    result('a', 'one', 'present', { presentedFiles: [{ path: '/work/report.md' }, { path: '/work/docs/report.md' }] }),
  ], new Map())
  const turn = groups.get('one')
  expect(matchDeliverable('report.md', turn, '/work')).toBeUndefined()
  expect(matchDeliverable('./report.md', turn, '/work')).toBe('/work/report.md')
  expect(matchDeliverable('docs/report.md', turn, '/work')).toBe('/work/docs/report.md')
  expect(matchDeliverable('./missing/report.md', turn, '/work')).toBeUndefined()
})

test('matches macOS system aliases to canonical paths and keeps Linux paths distinct', () => {
  const groups = collectDeliverables([
    result('a', 'one', 'present', { presentedFiles: [
      { path: '/private/tmp/report.md' }, { path: '/private/var/task.txt' },
      { path: '/private/etc/example.conf' }, { path: '/tmp-orig/report.md' },
    ] }),
  ], new Map())
  const turn = groups.get('one')
  expect(matchDeliverable('/tmp/report.md', turn, '/work', true)).toBe('/private/tmp/report.md')
  expect(matchDeliverable('/var/task.txt', turn, '/work', true)).toBe('/private/var/task.txt')
  expect(matchDeliverable('/etc/example.conf', turn, '/work', true)).toBe('/private/etc/example.conf')
  expect(matchDeliverable('/tmp-orig/report.md', turn, '/work', true)).toBe('/tmp-orig/report.md')
  expect(matchDeliverable('/tmp/report.md', turn, '/work', false)).toBeUndefined()
})
