import { expect, it } from 'vitest'
import { clampPreviewWidth, previewDirectories } from './file-preview-layout'

it('starts at the project name and never navigates above it', () => {
  const workspace = '/Users/si/projects/demo'
  expect(previewDirectories(workspace + '/dir1/dir2/report.md', workspace)).toEqual(['demo', 'dir1', 'dir2'])
  expect(previewDirectories(workspace + '/report.md', workspace)).toEqual(['demo'])
  expect(previewDirectories(workspace + '-old/report.md', workspace)).toEqual([])
  expect(previewDirectories(workspace + '/../report.md', workspace)).toEqual([])
  expect(previewDirectories('/README.md', '/')).toEqual(['/'])
})

it('preserves room for the conversation and limits the preview to 65 percent of the viewport', () => {
  expect(clampPreviewWidth(100, 1020, 1280)).toBe(320)
  expect(clampPreviewWidth(1000, 1020, 1280)).toBe(660)
  expect(clampPreviewWidth(1200, 1600, 1600)).toBe(1040)
  expect(clampPreviewWidth(400, 630, 1040)).toBe(270)
})
