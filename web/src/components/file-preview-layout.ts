export function previewDirectories(path: string, workspace?: string): string[] {
  const folder = path.slice(0, path.lastIndexOf('/') + 1).replace(/\/$/, '')
  if (!folder) return []
  const root = workspace?.replace(/\/$/, '')
  if (root !== undefined && (folder === root || folder.startsWith(root + '/'))) {
    return folder.slice(root.length).split('/').filter(Boolean)
  }
  const home = root?.match(/^\/(?:Users|home)\/[^/]+(?=\/|$)/)?.[0]
  if (home && (folder === home || folder.startsWith(home + '/'))) {
    return ['~', ...folder.slice(home.length).split('/').filter(Boolean)]
  }
  const parts = folder.replace(/^\/private\/(tmp|var|etc)(?=\/|$)/, '/$1').split('/').filter(Boolean)
  if (folder.startsWith('/') && parts.length) parts[0] = '/' + parts[0]
  return parts
}

export function clampPreviewWidth(width: number, layoutWidth: number, viewportWidth: number) {
  const max = Math.max(0, Math.min(viewportWidth * 0.65, layoutWidth - 360))
  return Math.round(Math.min(max, Math.max(Math.min(320, max), width)))
}
