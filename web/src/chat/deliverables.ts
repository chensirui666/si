import type { ConversationMessage, PresentedFile } from '@agent-learning/server/protocol'

export type FileTarget = { path: string; line?: number; endLine?: number }
export type OpenFile = (target: FileTarget, trigger: HTMLElement) => void
export type MarkdownFiles = {
  open: OpenFile
  link: (destination: string) => FileTarget | undefined
  url: (path: string, image?: boolean) => string
  match?: (value: string) => string | undefined
}

export function parseFileLink(value: string): FileTarget | undefined {
  const hash = value.indexOf('#')
  const destination = hash < 0 ? value : value.slice(0, hash)
  if (!destination || destination.includes('?')) return
  const local = /^file:\/\/(?:localhost)?(?=\/)/i.exec(destination)
  let path: string
  try { path = decodeURIComponent(local ? destination.slice(local[0].length) : destination) }
  catch { return }
  if (!path.trim() || /[\u0000-\u001f\u007f]/.test(path) || path.startsWith('//') || /^[a-z][a-z\d+.-]*:/i.test(path)) return
  const range = hash < 0 ? null : /^L(\d+)(?:-L(\d+))?$/.exec(value.slice(hash + 1))
  if (range) {
    const line = Number(range[1])
    const endLine = range[2] === undefined ? line : Number(range[2])
    if (line > 0 && endLine >= line && Number.isSafeInteger(line) && Number.isSafeInteger(endLine)) return { path, line, endLine }
  }
  return { path }
}

export function resolveFileLink(path: string, directory?: string) {
  return directory === undefined || path.startsWith('/') || path.startsWith('~/') ? path : `${directory.replace(/\/$/, '')}/${path}`
}

export const fileName = (path: string) => path.slice(path.lastIndexOf('/') + 1) || path

type TurnDeliverables = { files: PresentedFile[]; candidates: Map<string, Set<string>> }

function resolveChangePath(displayPath: string, directory?: string) {
  // The server computed displayPath from the file it wrote. Restore that absolute path
  // so an external file reported by both write and present has one identity.
  const absolute = resolveFileLink(displayPath, directory)
  if (!absolute.startsWith('/')) return absolute
  const parts: string[] = []
  for (const part of absolute.split('/')) {
    if (part === '..') parts.pop()
    else if (part && part !== '.') parts.push(part)
  }
  return '/' + parts.join('/')
}

export function outsideWorkspace(path: string, workspace?: string) {
  if (!workspace?.startsWith('/')) return false
  const canonical = (value: string) => value.replace(/^\/(tmp|var|etc)(?=\/|$)/, '/private/$1')
  const root = canonical(resolveChangePath(workspace))
  const file = canonical(resolveChangePath(path, workspace))
  return file.startsWith('/') && root !== '/' && file !== root && !file.startsWith(root + '/')
}

export function collectDeliverables(results: Iterable<ConversationMessage>, assistantRuns: ReadonlyMap<string, string>,
  argumentPaths?: ReadonlyMap<string, string>, directory?: string): Map<string, TurnDeliverables> {
  const turns = new Map<string, TurnDeliverables>()
  for (const entry of results) {
    const { message, toolCall, fileChange, fileOperation } = entry
    if (message.role !== 'toolResult' || message.isError || entry.toolErrorCode || !toolCall) continue
    const runId = entry.runId ?? assistantRuns.get(toolCall.assistantMessageId)
    if (!runId) continue
    const presented = message.toolName === 'present' ? entry.presentedFiles : undefined
    const argument = toolCall.actualArguments?.path ?? argumentPaths?.get(`${toolCall.assistantMessageId}:${toolCall.contentIndex}`)
    const path = message.toolName === 'write' || message.toolName === 'edit'
      ? fileChange ? resolveChangePath(fileChange.displayPath, directory)
        : (fileOperation?.kind === 'modified' ? fileOperation.path : undefined) ?? (typeof argument === 'string' ? argument : undefined)
      : undefined
    if (!presented?.length && !path) continue
    const turn = turns.get(runId) ?? { files: [], candidates: new Map<string, Set<string>>() }
    turns.set(runId, turn)
    if (path) {
      const aliases = turn.candidates.get(path) ?? new Set<string>()
      if (fileChange?.displayPath) aliases.add(fileChange.displayPath)
      if (typeof argument === 'string') aliases.add(argument)
      turn.candidates.set(path, aliases)
    }
    for (const file of presented ?? []) {
      if (!turn.files.some(item => item.path === file.path)) turn.files.push(file)
      if (!turn.candidates.has(file.path)) turn.candidates.set(file.path, new Set())
    }
  }
  return turns
}

export function matchDeliverable(value: string, turn?: TurnDeliverables, directory?: string,
  macAliases = globalThis.navigator?.platform.startsWith('Mac') ?? false) {
  if (!turn) return
  const token = value.trim()
  const explicit = token.includes('/')
  const identity = (path: string) => {
    const resolved = resolveFileLink(path.replace(/^\.\//, ''), directory)
    return macAliases ? resolved.replace(/^\/(tmp|var|etc)\//, '/private/$1/') : resolved
  }
  const requestedPath = explicit ? identity(token) : undefined
  const matches = new Map<string, string>()
  const aliasMatches = new Map<string, string>()
  for (const [path, aliases] of turn.candidates) {
    const key = identity(path)
    if (explicit) {
      if (key === requestedPath) matches.set(key, path)
      else if ([...aliases].some(alias => identity(alias) === requestedPath)) aliasMatches.set(key, path)
    } else if (token === fileName(path) || [...aliases].some(alias => token === alias.replace(/^\.\//, ''))) {
      matches.set(key, path)
    }
  }
  const candidates = matches.size ? matches : aliasMatches
  if (candidates.size === 1) return candidates.values().next().value
}
