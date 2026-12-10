import type { BigIntStats } from 'node:fs'
import { lstat, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { posix } from 'node:path'
import { isDeliverablePathInput } from './presented-files.js'

const messages = {
  invalid_path: 'Invalid file path.',
  not_found: 'File not found.',
  symlink: 'Symbolic links are not supported.',
  not_file: 'Expected a regular file.',
  protected_path: 'This path is protected by SI.',
  unreadable: 'The file cannot be accessed.',
}

export class DeliverablePathError extends Error {
  constructor(readonly code: keyof typeof messages) { super(messages[code]) }
}

const mac = process.platform === 'darwin'
const systemAliases = new Map(mac ? [
  ['/tmp', '/private/tmp'], ['/var', '/private/var'], ['/etc', '/private/etc'],
] : [])

function pathKey(path: string): string {
  return mac ? path.normalize('NFD').toLowerCase() : path
}

function fileKey(stats: BigIntStats): string {
  return `${stats.dev}:${stats.ino}`
}

export async function resolveDeliverablePath(input: string, cwd: string, protectedPaths: readonly string[] = []): Promise<{ path: string; stat: BigIntStats }> {
  if (!isDeliverablePathInput(input)) throw new DeliverablePathError('invalid_path')
  const raw = input.startsWith('/') ? input : input.startsWith('~/') ? `${homedir()}/${input.slice(2)}` : `${cwd}/${input}`
  const protectedRoots = [posix.join(homedir(), '.agent-learning'), ...protectedPaths].map(path => posix.resolve(path))
  const rootKeys = protectedRoots.map(path => {
    const prefix = /^\/[^/]+/.exec(path)?.[0]
    const alias = prefix && systemAliases.get(prefix)
    return pathKey(alias ? alias + path.slice(prefix.length) : path)
  })
  const protectedFiles = new Set(await Promise.all(protectedRoots.map(async path => {
    try { return fileKey(await stat(path, { bigint: true })) } catch { return undefined }
  })))
  const assertPublic = (path: string, entry?: BigIntStats) => {
    const key = pathKey(path)
    if (rootKeys.some(root => key === root || key.startsWith(root === '/' ? root : root + '/')
      || key.startsWith(root + '.') && /^(?:\.lock)?\.[\da-f]{24}\.tmp$/.test(key.slice(root.length)))
      || entry && protectedFiles.has(fileKey(entry))) throw new DeliverablePathError('protected_path')
  }
  const parts = raw.split('/').filter(Boolean)
  let path = '/'
  try {
    assertPublic(path)
    for (const [index, part] of parts.entries()) {
      path = posix.join(path, part)
      assertPublic(path)
      let entry = await lstat(path, { bigint: true })
      if (entry.isSymbolicLink()) {
        const alias = systemAliases.get(path)
        if (!alias || ![alias, alias.slice(1)].includes(await readlink(path))) throw new DeliverablePathError('symlink')
        if (!(await lstat('/private', { bigint: true })).isDirectory()) throw new DeliverablePathError('symlink')
        path = alias
        assertPublic(path)
        entry = await lstat(path, { bigint: true })
        if (entry.isSymbolicLink()) throw new DeliverablePathError('symlink')
      }
      assertPublic(path, entry)
      if (index < parts.length - 1) {
        if (!entry.isDirectory()) throw new DeliverablePathError('not_file')
        continue
      }
      if (!entry.isFile() || input.endsWith('/')) throw new DeliverablePathError('not_file')
      const canonical = await realpath(path)
      if (pathKey(canonical) !== pathKey(path)) throw new DeliverablePathError('symlink')
      assertPublic(canonical)
      if (!isDeliverablePathInput(canonical)) throw new DeliverablePathError('invalid_path')
      return { path: canonical, stat: entry }
    }
    throw new DeliverablePathError('not_file')
  } catch (error) {
    if (error instanceof DeliverablePathError) throw error
    const code = (error as NodeJS.ErrnoException).code
    throw new DeliverablePathError(code === 'ENOENT' ? 'not_found' : code === 'ELOOP' ? 'symlink'
      : code === 'ENAMETOOLONG' ? 'invalid_path' : 'unreadable')
  }
}
