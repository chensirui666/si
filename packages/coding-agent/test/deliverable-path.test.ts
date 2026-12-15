import { link, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { resolveDeliverableDirectory, resolveDeliverablePath } from '../src/index.js'

it('confines canonical files and directories under a /tmp workspace, including its root', async () => {
  const dir = await mkdtemp('/tmp/si-fence-')
  try {
    const cwd = join(dir, 'project')
    const sibling = cwd + '-old'
    await mkdir(cwd)
    await mkdir(sibling)
    await mkdir(join(cwd, '..valid'))
    const file = join(cwd, '..valid/report.md')
    await writeFile(file, '# Report')
    await writeFile(join(sibling, 'report.md'), 'old')
    expect((await resolveDeliverableDirectory('.', cwd)).path).toBe(await realpath(cwd))
    expect((await resolveDeliverableDirectory('..valid/', cwd)).stat.isDirectory()).toBe(true)
    for (const path of [file, await realpath(file), '..valid/report.md']) {
      expect((await resolveDeliverablePath(path, cwd)).path).toBe(await realpath(file))
    }
    await expect(resolveDeliverableDirectory(file, cwd)).rejects.toMatchObject({ code: 'not_file' })
    await expect(resolveDeliverablePath('.', cwd)).rejects.toMatchObject({ code: 'not_file' })
    await symlink(cwd, join(cwd, 'inside'))
    await symlink(sibling, join(cwd, 'outside'))
    for (const resolve of [resolveDeliverablePath, resolveDeliverableDirectory]) {
      for (const path of ['..', '../project-old/report.md', sibling, '/tmp/other-file']) {
        await expect(resolve(path, cwd)).rejects.toMatchObject({ code: 'outside_workspace' })
      }
      for (const path of ['inside', 'outside', 'inside/../..valid', 'outside/report.md']) {
        await expect(resolve(path, cwd)).rejects.toMatchObject({ code: 'symlink' })
      }
      await expect(resolve('..valid', cwd, [join(cwd, '..valid')])).rejects.toMatchObject({ code: 'protected_path' })
    }
    await link(file, join(cwd, 'alias'))
    await expect(resolveDeliverablePath('alias', cwd, [file])).rejects.toMatchObject({ code: 'protected_path' })
  } finally { await rm(dir, { recursive: true, force: true }) }
})
