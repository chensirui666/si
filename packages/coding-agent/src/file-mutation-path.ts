import { lstat, opendir, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { errorCode } from './regular-file.js'

function requiresDirectory(path: string) {
  return (sep === '\\' ? /[\\/]\.?$/ : /\/\.?$/).test(path)
}

export function physicalPath(cwd: string, path: string): string {
  if (sep === '\\') {
    const absolute = resolve(cwd, path)
    return requiresDirectory(path) && !absolute.endsWith(sep) ? absolute + sep : absolute
  }
  const absolute = isAbsolute(path) ? path : `${isAbsolute(cwd) ? cwd : resolve(cwd)}/${path}`
  return requiresDirectory(absolute) || /(?:^|\/)\.\.(?:\/|$)/.test(absolute) ? absolute : resolve(absolute)
}

async function resolveTarget(path: string, signal: AbortSignal): Promise<{ actual: string; directory: string; exists: boolean }> {
  signal.throwIfAborted()
  let actual: string
  try {
    actual = await realpath(path)
  } catch (error) {
    signal.throwIfAborted()
    const parent = dirname(path)
    const name = basename(path)
    if (errorCode(error) !== 'ENOENT' || parent === path || name === '..' || requiresDirectory(path)) throw error
    const link = await readlink(path).catch(error => {
      const code = errorCode(error)
      if (code === 'ENOENT' || code === 'EINVAL') return undefined
      throw error
    })
    if (link !== undefined) return resolveTarget(physicalPath(parent, link), signal)
    const containing = await resolveTarget(parent, signal)
    return { actual: join(containing.actual, name), directory: containing.exists ? containing.actual : containing.directory, exists: false }
  }
  // realpath can erase a directory-only suffix, including one inside a link.
  if (actual !== path) await stat(path)
  return { actual, directory: dirname(actual), exists: true }
}

async function probeCase(path: string): Promise<boolean | undefined> {
  const name = basename(path)
  const alternate = name.replace(/[a-z]/i, letter => letter === letter.toLowerCase() ? letter.toUpperCase() : letter.toLowerCase())
  if (name === alternate) return undefined
  const alternatePath = join(dirname(path), alternate)
  const original = await lstat(path, { bigint: true })
  const variant = await lstat(alternatePath, { bigint: true }).catch(error => {
    if (errorCode(error) === 'ENOENT') return undefined
    throw error
  })
  return variant?.dev === original.dev && variant.ino === original.ino &&
    (original.isDirectory() || await realpath(alternatePath) === await realpath(path))
}

async function volumeCase(directory: string, device: bigint, signal: AbortSignal): Promise<boolean | undefined> {
  // Probe a real directory entry on the same volume without creating files.
  for (let child = directory; dirname(child) !== child; child = dirname(child)) {
    signal.throwIfAborted()
    if ((await lstat(dirname(child), { bigint: true })).dev !== device) break
    const folds = await probeCase(child)
    if (folds !== undefined) return folds
  }
  const entries = await opendir(directory).catch(error => {
    if (errorCode(error) === 'EACCES' || errorCode(error) === 'EPERM') return undefined
    throw error
  })
  if (entries) {
    for await (const entry of entries) {
      signal.throwIfAborted()
      const folds = await probeCase(join(directory, entry.name))
      if (folds !== undefined) return folds
    }
  }
}

export type FileMutationPath = Awaited<ReturnType<typeof resolveFileMutationPath>>

export async function resolveFileMutationPath(path: string, signal: AbortSignal) {
  const { actual, directory, exists } = await resolveTarget(path, signal)
  signal.throwIfAborted()
  const device = (await lstat(directory, { bigint: true })).dev
  const folds = await volumeCase(directory, device, signal)
  const exact = `${device}:exact:${actual}`
  const canonicalSpelling = actual.normalize('NFC')
  const folded = `${device}:folded:${canonicalSpelling.toLowerCase().toUpperCase().normalize('NFC')}`
  const key = folds === false ? `${device}:exact:${canonicalSpelling}` : folded
  // Unicode normalization groups potential aliases for scheduling only.
  const versionKey = folds === true ? `${device}:folded:${actual.replace(/[A-Z]/g, letter => letter.toLowerCase())}` : exact
  return { actual, exact, folded, key, versionKey, exists }
}

export async function isNewFileAlias(before: FileMutationPath, after: FileMutationPath) {
  if (before.exists || !after.exists || before.key !== after.key) return false
  try {
    return !(await lstat(before.actual)).isSymbolicLink() && await realpath(before.actual) === after.actual
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false
    throw error
  }
}
