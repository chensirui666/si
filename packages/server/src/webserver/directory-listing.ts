import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { DeliverablePathError, resolveDeliverableDirectory } from '@agent-learning/coding-agent'
import type { DirectoryListing } from './protocol.js'
import { fileError, SessionFileError, type FileInput } from './session-files.js'

const limit = 500

export async function listDirectory({ path, cwd, protectedPaths, signal }: FileInput): Promise<DirectoryListing> {
  try {
    signal.throwIfAborted()
    const directory = await resolveDeliverableDirectory(path, cwd, protectedPaths)
    const verify = async () => {
      signal.throwIfAborted()
      const current = await resolveDeliverableDirectory(path, cwd, protectedPaths)
      if (current.path !== directory.path || current.stat.dev !== directory.stat.dev || current.stat.ino !== directory.stat.ino) {
        throw new SessionFileError(409, 'changed')
      }
    }
    const entries: DirectoryListing['entries'] = []
    const handle = await opendir(directory.path)
    let truncated = false
    try {
      await verify()
      for (let index = 0; index <= limit; index++) {
        signal.throwIfAborted()
        const child = await handle.read()
        if (!child) break
        if (index === limit) { truncated = true; break }
        const childPath = join(directory.path, child.name)
        try {
          const stat = await lstat(childPath, { bigint: true })
          if (!stat.isFile() && !stat.isDirectory()) continue
          directory.assertPublic(childPath, stat)
          entries.push({ name: child.name, kind: stat.isDirectory() ? 'directory' : 'file' })
        } catch (error) {
          if (error instanceof DeliverablePathError || (error as NodeJS.ErrnoException).code === 'ENOENT') continue
          throw error
        }
      }
      await verify()
    } finally { await handle.close() }
    entries.sort((a, b) => a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === 'directory' ? -1 : 1)
    return { path: directory.path, entries, truncated }
  } catch (error) {
    signal.throwIfAborted()
    throw fileError(error)
  }
}
