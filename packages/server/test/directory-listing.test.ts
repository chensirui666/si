import { mkdir, mkdtemp, opendir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { listDirectory } from '../src/webserver/directory-listing.js'

vi.mock('node:fs/promises', { spy: true })

it.each(['replace', 'cancel'] as const)('discards entries and closes the directory on %s during a read', async reason => {
  const cwd = await mkdtemp(join(tmpdir(), 'si-directory-'))
  const path = join(cwd, 'src')
  const controller = new AbortController()
  try {
    await mkdir(path)
    await writeFile(join(path, 'file'), 'content')
    const handle = await opendir(path)
    const read = handle.read.bind(handle)
    const close = vi.spyOn(handle, 'close')
    vi.spyOn(handle, 'read').mockImplementationOnce(async () => {
      const entry = await read()
      if (reason === 'cancel') controller.abort()
      else {
        await rename(path, join(cwd, 'previous'))
        await mkdir(path)
      }
      return entry
    })
    vi.mocked(opendir).mockResolvedValueOnce(handle)
    const result = listDirectory({ cwd, path: 'src', protectedPaths: [], signal: controller.signal })
    if (reason === 'cancel') await expect(result).rejects.toMatchObject({ name: 'AbortError' })
    else await expect(result).rejects.toMatchObject({ code: 'changed' })
    expect(close).toHaveBeenCalledOnce()
  } finally { await rm(cwd, { recursive: true, force: true }) }
})
