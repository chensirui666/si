export function previewDirectories(path: string, workspace?: string): string[] {
  if (!workspace) return []
  const root = workspace.replace(/\/$/, '')
  if (!path.startsWith(root + '/')) return []
  const folders = path.slice(root.length + 1).split('/').slice(0, -1)
  if (folders.includes('..')) return []
  return [root.split('/').at(-1) || '/', ...folders.filter(name => name && name !== '.')]
}

export function previewWidths(layoutWidth: number, viewportWidth: number) {
  const max = Math.max(0, Math.min(Math.floor(viewportWidth * 0.65), layoutWidth - 360))
  return { min: Math.min(320, max), max, initial: Math.max(560, Math.min(800, viewportWidth * 0.45)) }
}

export function treeWidths(panelWidth: number) {
  return { min: 180, max: Math.max(180, Math.min(360, panelWidth - 340)), initial: 220 }
}
