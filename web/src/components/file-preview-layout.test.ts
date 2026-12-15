import { expect, it } from 'vitest'
import { previewWidths, treeWidths, previewDirectories } from './file-preview-layout'

it('starts at the project name and never navigates above it', () => {
  const workspace = '/Users/si/projects/demo'
  expect(previewDirectories(workspace + '/dir1/dir2/report.md', workspace)).toEqual(['demo', 'dir1', 'dir2'])
  expect(previewDirectories(workspace + '/report.md', workspace)).toEqual(['demo'])
  expect(previewDirectories(workspace + '-old/report.md', workspace)).toEqual([])
  expect(previewDirectories(workspace + '/../report.md', workspace)).toEqual([])
  expect(previewDirectories('/README.md', '/')).toEqual(['/'])
})

it('preserves room for the conversation and limits the preview to 65 percent of the viewport', () => {
  expect(previewWidths(1020, 1280)).toEqual({ min: 320, initial: 576, max: 660 })
  expect(previewWidths(1600, 1600).max).toBe(1040)
  expect(previewWidths(630, 1040)).toMatchObject({ min: 270, max: 270 })
  expect(previewWidths(940, 1200).initial).toBe(560)
  expect(previewWidths(1660, 1920).initial).toBe(800)
  expect(previewWidths(764, 1024).max).toBeLessThan(520)
})

it('reserves 340px for the file even at the split threshold', () => {
  expect(treeWidths(520)).toEqual({ min: 180, initial: 220, max: 180 })
  expect(treeWidths(560).max).toBe(220)
  expect(treeWidths(820).max).toBe(360)
})
