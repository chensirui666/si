import { spawnSync } from 'node:child_process'
import { globSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { join, sep } from 'node:path'
import { backendPackages } from '../backend-packages.mjs'

const root = realpathSync(new URL('../../', import.meta.url))
const missing = []

for (const directory of backendPackages) {
  const manifest = JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
  for (const entry of Object.values(manifest.exports)) {
    const declaration = typeof entry === 'string' ? entry.replace(/\.js$/, '.d.ts') : entry.types
    const file = join(directory, declaration)
    const absolutePath = join(root, file)
    const dist = join(root, directory, 'dist')
    if (!statSync(absolutePath, { throwIfNoEntry: false })?.isFile() ||
        !realpathSync(absolutePath).startsWith(dist + sep)) {
      missing.push(file)
    }
  }
}

if (missing.length > 0) {
  console.error('Missing backend declarations in this worktree. Run npm run build:packages first.')
  for (const file of missing) console.error(`  ${file}`)
  process.exit(1)
}

const files = globSync([
  'packages/*/src/**/*.ts',
  'packages/*/src/**/*.tsx',
  'web/src/**/*.ts',
  'web/src/**/*.tsx',
], { cwd: root })

if (files.length === 0) {
  console.error('No TypeScript source files found in packages/*/src or web/src.')
  process.exit(1)
}

const cli = join(root, 'node_modules/oxlint/bin/oxlint')
const { status, error, signal } = spawnSync(process.execPath, [cli, ...process.argv.slice(2), ...files], {
  cwd: root,
  stdio: 'inherit',
})
if (error || signal) console.error(error ?? `Oxlint stopped with signal ${signal}.`)
process.exitCode = status ?? 1
