import { readFileSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { backendPackages } from '../backend-packages.mjs'
import { copyFixture, copyManifests, createFixture, repository, runFixture, writeFixture } from './fixture.mjs'

let root

function write(file, contents) {
  writeFixture(root, file, contents)
}

function lint() {
  return runFixture(root, process.execPath, ['scripts/checks/check-lint.mjs', '--format', 'unix'])
}

beforeEach(() => {
  root = createFixture()
  copyFixture(root, [
    '.oxlintrc.json',
    'scripts/backend-packages.mjs',
    'scripts/checks/check-lint.mjs',
    'scripts/lint-rules/index.mjs',
  ])
  copyManifests(root)
  symlinkSync(join(repository, 'node_modules'), join(root, 'node_modules'), 'junction')

  for (const directory of backendPackages) {
    const manifest = JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
    for (const entry of Object.values(manifest.exports)) {
      const declaration = typeof entry === 'string' ? entry.replace(/\.js$/, '.d.ts') : entry.types
      write(join(directory, declaration), 'export {}')
    }
  }

  const project = JSON.stringify({
    compilerOptions: { target: 'ES2022', types: [], strict: true },
    include: ['src'],
  })
  write('packages/model/tsconfig.json', project)
  write('web/tsconfig.json', project)
  write('packages/model/src/task.ts', 'export async function task(): Promise<void> {}')
  write('packages/model/src/probe.ts', "import { task } from './task.js'; void task()")
  write('web/src/probe.tsx', 'export function View() { return null }')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

it('uses the real root configuration and only scans the intended TypeScript source files', () => {
  write('packages/model/src/conditional.ts', 'declare function useThing(): void; export function View(flag: boolean) { if (flag) useThing() }')
  write('packages/model/src/probe.js', 'debugger')
  write('packages/model/test/probe.ts', 'debugger')
  write('packages/model/dist/probe.ts', 'debugger')
  write('deepseek-harness/packages/model/src/probe.ts', 'debugger')
  write('web/src/unused.ts', 'const _ignored = 1; export {}')
  const clean = lint()
  expect(clean.status, clean.output).toBe(0)

  write('packages/model/src/probe.ts', [
    "import { task } from './task.js'",
    'var count = 1',
    'debugger',
    'task()',
    'export async function probe(value: any) {',
    '  const unused = value',
    '  if (task()) await count',
    '}',
  ].join('\n'))
  write('web/src/probe.tsx', [
    'declare function useThing(): void',
    'export function View(flag: boolean) { if (flag) useThing(); return null }',
    'async function task(): Promise<void> {}',
    'task()',
  ].join('\n'))
  const result = lint()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:2:.*no-var/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:3:.*no-debugger/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:4:.*no-floating-promises/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:5:.*no-explicit-any/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:6:.*no-unused-vars/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:7:.*no-misused-promises/)
  expect(result.output).toMatch(/packages[\\/]model[\\/]src[\\/]probe\.ts:7:.*await-thenable/)
  expect(result.output).toMatch(/web[\\/]src[\\/]probe\.tsx:2:.*rules-of-hooks/)
  expect(result.output).toMatch(/web[\\/]src[\\/]probe\.tsx:4:.*no-floating-promises/)
})

it('fails if the local plugin named by the root configuration cannot load', () => {
  rmSync(join(root, 'scripts/lint-rules/index.mjs'))
  const result = lint()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toMatch(/scripts[\\/]lint-rules[\\/]index\.mjs/)
  expect(result.output).toMatch(/cannot find|could not|failed to load/i)
})

it('requires local declaration files before launching Oxlint', () => {
  const declaration = 'packages/server/dist/webserver/protocol.d.ts'
  rmSync(join(root, declaration))
  write('other-checkout/packages/server/dist/webserver/protocol.d.ts', 'export {}')
  symlinkSync(join(root, 'other-checkout', declaration), join(root, declaration))
  rmSync(join(root, 'packages/model/dist/index.d.ts'))
  rmSync(join(root, 'scripts/lint-rules/index.mjs'))

  const result = lint()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toContain('Missing backend declarations in this worktree. Run npm run build:packages first.')
  expect(result.output.replaceAll('\\', '/')).toContain(declaration)
  expect(result.output.replaceAll('\\', '/')).toContain('packages/model/dist/index.d.ts')
  expect(result.output).not.toContain('lint-rules')
})
