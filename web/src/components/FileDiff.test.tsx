import type { FileChange } from '@agent-learning/server/protocol'
import { fireEvent, render, screen, within } from '@testing-library/react'
import { expect, it, vi } from 'vitest'
import { FileChangesSummary } from './FileChangesSummary'
import { FileChangeIcon, FileChangeStats, FileDiff } from './FileDiff'

it.each([
  [3, 0, '+3'],
  [0, 2, '-2'],
  [3, 2, '+3 -2'],
  [0, 0, ''],
])('hides zero counts for +%i -%i', (added, removed, text) => {
  const { container } = render(<FileChangeStats added={added} removed={removed} />)
  expect(container.textContent).toBe(text)
  if (!text) expect(container.firstChild).toBeNull()
})

it('shows 20 rows in full and folds previews longer than 20 to 16 rows', () => {
  const create = (count: number): FileChange => ({
    operation: 'create', displayPath: 'src/note.txt', key: 'note', added: count, removed: 0, truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, lines: Array.from({ length: count }, (_, index) => '+row-' + index) }],
  })
  const view = render(<FileDiff change={create(20)} />)
  expect(view.container.querySelectorAll('.file-diff-row')).toHaveLength(20)
  expect(screen.queryByRole('button', { name: /展开其余/ })).toBeNull()
  view.rerender(<FileDiff change={create(21)} />)
  expect(view.container.querySelectorAll('.file-diff-row')).toHaveLength(16)
  const toggle = screen.getByRole('button', { name: '展开其余 5 行' })
  expect(toggle).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(toggle)
  expect(view.container.querySelectorAll('.file-diff-row')).toHaveLength(21)
  expect(screen.getByRole('button', { name: '收起' })).toHaveAttribute('aria-expanded', 'true')
})

it('shows a total only when every file has complete counts', () => {
  const change = { operation: 'create', displayPath: 'src/a', key: 'a', added: 2, removed: 0, truncated: true, hunks: [] } satisfies FileChange
  const first = { ...change, hasTotals: true, changes: [{ id: 'a', change }] }
  const second = { ...first, key: 'b', displayPath: 'src/b', added: 4 }
  const view = render(<FileChangesSummary files={[first, second]} />)
  const region = screen.getByRole('region', { name: '已编辑 2 个文件' })
  expect(within(region).getByText('+6', { exact: true })).toBeVisible()
  expect(within(region).queryByText('-0')).toBeNull()
  view.rerender(<FileChangesSummary files={[first, { ...second, hasTotals: false }]} />)
  expect(within(region).queryByText('+6', { exact: true })).toBeNull()
  expect(within(region).getByText('+2', { exact: true })).toBeVisible()
})

it('opens the changed file from its name and lets the remaining row toggle the diff', () => {
  const change = { operation: 'create', displayPath: 'src/note.txt', key: 'a', added: 1, removed: 0, truncated: false,
    hunks: [{ oldStart: 1, newStart: 1, lines: ['+new line'] }] } satisfies FileChange
  const onOpenFile = vi.fn()
  const { container } = render(<FileChangesSummary files={[{ ...change, hasTotals: true, changes: [{ id: 'a', change }] }]} onOpenFile={onOpenFile} />)
  const name = screen.getByRole('button', { name: 'note.txt' })
  const details = container.querySelector('details')!
  fireEvent.click(name)
  expect(onOpenFile).toHaveBeenCalledWith({ path: 'src/note.txt' }, name)
  expect(details).not.toHaveAttribute('open')
  fireEvent.click(container.querySelector('summary')!)
  expect(details).toHaveAttribute('open')
})

const editWithGap = {
  operation: 'edit', displayPath: 'src/note.txt', key: 'note', added: 3, removed: 2, truncated: false,
  hunks: [
    { oldStart: 3, newStart: 3, lines: [' before', '-old', '+new one', '+new two', ' after'] },
    { oldStart: 12, newStart: 13, lines: ['-old tail', '+new tail'] },
  ],
} satisfies FileChange

it('counts the omitted context after the preceding hunk on both sides', () => {
  const view = render(<FileDiff change={editWithGap} />)
  expect(screen.getByText('已省略 6 行未改动代码')).toBeVisible()
  expect(screen.queryByText(/第 1 次修改/)).toBeNull()
  const [first, last] = editWithGap.hunks
  view.rerender(<FileDiff change={{ ...editWithGap, hunks: [first, { ...last, newStart: 14 }] }} />)
  expect(screen.getByText('已省略未改动代码', { exact: true })).toBeVisible()
  expect(screen.queryByText('已省略 6 行未改动代码')).toBeNull()
})

it('labels each operation in a multi-change preview without treating it as omitted context', () => {
  const write: FileChange = { ...editWithGap, operation: 'overwrite', added: 1, removed: 1, hunks: [editWithGap.hunks[1]] }
  render(<FileDiff embedded changes={[editWithGap, write]} />)
  expect(screen.getByText('第 1 次修改 · 编辑')).toBeVisible()
  expect(screen.getByText('第 2 次修改 · 写入')).toBeVisible()
  expect(screen.getAllByText(/已省略/)).toHaveLength(1)
})

it.each([
  ['edit', 'lucide-file-pen-line'],
  ['create', 'lucide-file-plus'],
  ['overwrite', 'lucide-file-plus'],
] as const)('uses the matching icon for %s', (operation, icon) => {
  const { container } = render(<FileChangeIcon operation={operation} />)
  expect(container.querySelector('svg')?.getAttribute('class')).toContain(icon)
})
