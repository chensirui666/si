import { expect, it } from 'vitest'
import { clampPreviewWidth, previewDirectories } from './file-preview-layout'

it('uses workspace-relative and compact external directories without confusing sibling workspaces', () => {
  const workspace = '/Users/si/projects/demo'
  expect(previewDirectories(workspace + '/dir1/dir2/report.md', workspace)).toEqual(['dir1', 'dir2'])
  expect(previewDirectories(workspace + '/report.md', workspace)).toEqual([])
  expect(previewDirectories('/Users/si/Downloads/report.md', workspace)).toEqual(['~', 'Downloads'])
  expect(previewDirectories(workspace + '-old/report.md', workspace)).toEqual(['~', 'projects', 'demo-old'])
  expect(previewDirectories('/private/tmp/penguin/q1/report.md', workspace)).toEqual(['/tmp', 'penguin', 'q1'])
  expect(previewDirectories('~/Downloads/report.md', '/tmp/workspace')).toEqual(['~', 'Downloads'])
})

it('preserves room for the conversation and limits the preview to 65 percent of the viewport', () => {
  expect(clampPreviewWidth(100, 1020, 1280)).toBe(320)
  expect(clampPreviewWidth(1000, 1020, 1280)).toBe(660)
  expect(clampPreviewWidth(1200, 1600, 1600)).toBe(1040)
  expect(clampPreviewWidth(400, 630, 1040)).toBe(270)
})
