import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { backendPackages } from '../backend-packages.mjs'

export const repository = fileURLToPath(new URL('../../', import.meta.url))

export function createFixture() {
  const scratch = join(repository, '.cache')
  mkdirSync(scratch, { recursive: true })
  return mkdtempSync(join(scratch, 'check-fixture-'))
}

export function writeFixture(root, file, contents) {
  const destination = join(root, file)
  mkdirSync(dirname(destination), { recursive: true })
  writeFileSync(destination, contents)
}

export function copyFixture(root, files) {
  for (const file of files) {
    const destination = join(root, file)
    mkdirSync(dirname(destination), { recursive: true })
    copyFileSync(join(repository, file), destination)
  }
}

export function copyManifests(root) {
  copyFixture(root, backendPackages.map(directory => directory + '/package.json'))
}

export function runFixture(root, command, args) {
  const result = spawnSync(command, args, {
    cwd: root,
    encoding: 'utf8',
    env: { ...process.env, TMPDIR: root, NO_COLOR: '1' },
    timeout: 30_000,
  })
  if (result.error) throw result.error
  return { status: result.status, output: result.stdout + result.stderr }
}
