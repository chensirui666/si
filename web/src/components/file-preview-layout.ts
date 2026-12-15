export function previewDirectories(path: string, workspace?: string): string[] {
  if (!workspace) return []
  const root = workspace.replace(/\/$/, '')
  if (!path.startsWith(root + '/')) return []
  const folders = path.slice(root.length + 1).split('/').slice(0, -1)
  if (folders.includes('..')) return []
  return [root.split('/').at(-1) || '/', ...folders.filter(name => name && name !== '.')]
}

export function clampPreviewWidth(width: number, layoutWidth: number, viewportWidth: number) {
  const max = Math.max(0, Math.min(viewportWidth * 0.65, layoutWidth - 360))
  return Math.round(Math.min(max, Math.max(Math.min(320, max), width)))
}
