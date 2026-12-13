import { mkdirSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { copyManifests, createFixture, repository, runFixture, writeFixture } from './fixture.mjs'

let root

function write(file, contents) {
  writeFixture(root, file, contents)
}

function check() {
  return runFixture(root, process.execPath, [join(repository, 'scripts/checks/check-arch.mjs')])
}

function expectPass() {
  const result = check()
  expect(result.status, result.output).toBe(0)
  expect(result.output).toContain('Architecture boundaries passed.')
}

beforeEach(() => {
  root = createFixture()
  copyManifests(root)
  write('packages/server/src/webserver/protocol.ts', 'export const protocol = 1')
  write('packages/model/src/selection.ts', 'export const selection = 1')
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

it('enforces every pair in the seven-package matrix, including type dependencies', () => {
  const allowed = {
    credentials: [],
    mcp: [],
    model: ['credentials'],
    agent: ['model'],
    scheduler: ['model'],
    'coding-agent': ['agent', 'credentials', 'mcp', 'model', 'scheduler'],
    server: ['coding-agent', 'credentials', 'model', 'scheduler'],
  }
  for (const [owner, dependencies] of Object.entries(allowed)) {
    write('packages/' + owner + '/src/allowed.ts', dependencies
      .map(target => "import type {} from '@agent-learning/" + target + "'").join('\n'))
  }
  expectPass()

  const blocked = []
  for (const [owner, dependencies] of Object.entries(allowed)) {
    for (const target of Object.keys(allowed)) {
      if (target === owner || dependencies.includes(target)) continue
      write('packages/' + owner + '/src/to-' + target + '.ts',
        "type Probe = import('@agent-learning/" + target + "').Probe")
      blocked.push(owner + ' cannot depend on ' + target)
    }
  }
  const result = check()
  expect(result.status, result.output).toBe(1)
  for (const message of blocked) expect(result.output).toContain(message)
  expect(result.output).toContain('Architecture check found ' + blocked.length + ' violation(s).')
  expect(result.output).toContain('packages/server/src/to-mcp.ts:1:')
  expect(result.output).toContain('Use an allowed dependency')
})

it('rejects file paths across packages and accepts only public package subpaths', () => {
  write('packages/model/src/allowed.ts', "export { value } from '@agent-learning/credentials/endpoint'")
  write('packages/credentials/src/private.ts', 'export const value = 1')
  expectPass()

  write('packages/model/src/blocked.ts', [
    "import type { Private } from '../../credentials/src/private.js'",
    "export * from '@agent-learning/credentials/private'",
    "import '@agent-learning/server'",
    "void import('@agent-learning/agent')",
  ].join('\n'))
  const result = check()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toContain('"../../credentials/src/private.js" — Cross-package file paths')
  expect(result.output).toContain('"@agent-learning/credentials/private" — The target subpath is private')
  expect(result.output).toContain('model cannot depend on server')
  expect(result.output).toContain('model cannot depend on agent')
})

it('rejects backend file paths through workspace symlinks from both backend and Web', () => {
  const scope = join(root, 'node_modules/@agent-learning')
  mkdirSync(scope, { recursive: true })
  symlinkSync(join(root, 'packages/credentials'), join(scope, 'credentials'), 'junction')
  write('packages/credentials/dist/credential-endpoint.js', 'export const value = 1')
  write('packages/credentials/src/credential-endpoint.ts', 'export const value = 1')
  write('packages/model/src/blocked.ts', [
    "import '../../../node_modules/@agent-learning/credentials/dist/credential-endpoint.js'",
    "import type { Value } from '../../../node_modules/@agent-learning/credentials/src/credential-endpoint.js'",
  ].join('\n'))
  write('web/src/blocked.ts', "import '@/../../node_modules/@agent-learning/credentials/src/credential-endpoint'")

  const result = check()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toMatch(/packages\/model\/src\/blocked\.ts:1:.*Cross-package file paths/)
  expect(result.output).toMatch(/packages\/model\/src\/blocked\.ts:2:.*Cross-package file paths/)
  expect(result.output).toMatch(/web\/src\/blocked\.ts:1:.*Web source cannot reach backend files by path/)
  expect(result.output).toContain('Architecture check found 3 violation(s).')
})

it('allows browser-safe workspace entries, explicit model types, and Web-only test exceptions', () => {
  write('web/src/sub/page.tsx', [
    "import { protocol } from '@agent-learning/server/protocol'",
    "import { selection } from '@agent-learning/model/selection'",
    "import type Model from '@agent-learning/model'",
    "import { type ModelA, type ModelB as Other } from '@agent-learning/model'",
    "export type { ModelA } from '@agent-learning/model'",
    "export type * from '@agent-learning/model'",
    "type ModelC = import('@agent-learning/model').ModelC",
    "type ModelD = typeof import('@agent-learning/model')",
    "import './browser.js'",
    "void import('./browser.js')",
    "import { external } from 'external-library'",
    "const text = \"import '@agent-learning/coding-agent'\"",
    "// import 'node:fs'",
  ].join('\n'))
  write('web/src/sub/browser.ts', 'export const browser = 1')
  for (const file of ['web/src/test/helpers.ts', 'web/src/sub/page.test.tsx', 'web/src/sub/page.spec.ts']) {
    write(file, "import 'node:fs'; import '@agent-learning/coding-agent'")
  }
  expectPass()
})

it('flags runtime model forms, private workspace imports, Node built-ins and paths into tests or backend', () => {
  const invalid = [
    ["import Model from '@agent-learning/model'", 'type-only in Web'],
    ["import { type A, B } from '@agent-learning/model'", 'type-only in Web'],
    ["import Model, { type A } from '@agent-learning/model'", 'type-only in Web'],
    ["import {} from '@agent-learning/model'", 'type-only in Web'],
    ["export {} from '@agent-learning/model'", 'type-only in Web'],
    ["import '@agent-learning/model'", 'type-only in Web'],
    ["export * from '@agent-learning/model'", 'type-only in Web'],
    ['void import(`@agent-learning/model`)', 'type-only in Web'],
    ["import type { Tool } from '@agent-learning/coding-agent'", 'unavailable to Web'],
    ["import { f } from '@agent-learning/server/protocol/internal'", 'unavailable to Web'],
    ["import 'fs/promises'", 'Node built-ins'],
    ["import type { Stats } from 'node:fs'", 'Node built-ins'],
    ["import io = require('node:fs')", 'Node built-ins'],
    ["import '@/../../packages/model/src/selection'", 'cannot reach backend files by path'],
    ["import '../../packages/model/src/selection.js'", 'cannot reach backend files by path'],
    ["import './test/mock.js'", 'cannot import a test file'],
    ["export * from '@/example.test'", 'cannot import a test file'],
    ["void import('./example.spec.ts?raw')", 'cannot import a test file'],
  ]
  write('web/src/example.test.tsx', 'export {}')
  write('web/src/example.spec.ts', 'export {}')
  write('web/src/test/mock.ts', 'export {}')
  write('web/src/main.ts', invalid.map(([statement]) => statement).join('\n'))
  const result = check()
  expect(result.status, result.output).toBe(1)
  const diagnostics = result.output.split('\n')
  for (const [index, [, message]] of invalid.entries()) {
    expect(diagnostics[index]).toContain('web/src/main.ts:' + (index + 1) + ':')
    expect(diagnostics[index]).toContain(message)
  }
  expect(result.output).toContain('whole-statement import type')
  expect(result.output).toContain('Architecture check found ' + invalid.length + ' violation(s).')
})

it('resolves Vite /src imports and rejects imports of Web test files', () => {
  write('web/src/browser.ts', 'export const browser = 1')
  write('web/src/test/setup.ts', 'export {}')
  write('web/src/main.ts', "import '/src/browser.ts'")
  expectPass()

  write('web/src/main.ts', [
    "import '/src/browser.ts'",
    "import '/src/test/setup.ts'",
  ].join('\n'))
  const result = check()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toContain('web/src/main.ts:2:8 "/src/test/setup.ts" — Web production source cannot import a test file')
  expect(result.output).toContain('Architecture check found 1 violation(s).')
})

it('checks both shared entry graphs through source re-exports, cycles and dynamic imports', () => {
  write('packages/server/src/webserver/protocol.ts', "export * from '@agent-learning/coding-agent/file-change'")
  write('packages/coding-agent/src/file-change.ts', "export * from './helpers.js'")
  write('packages/coding-agent/src/helpers.ts', [
    "export type { Stats } from 'node:fs'",
    "import { type PathLike } from 'fs'",
    "export type NodeType = import('node:net').AddressInfo",
    "export * from './file-change.js'",
  ].join('\n'))
  write('packages/model/src/selection.ts', "export * from '@agent-learning/credentials/endpoint'")
  write('packages/credentials/src/credential-endpoint.ts', "export type { Socket } from 'node:net'")
  expectPass()

  write('packages/coding-agent/src/helpers.ts', [
    "export * from './file-change.js'",
    "void import('node:fs')",
  ].join('\n'))
  write('packages/credentials/src/credential-endpoint.ts', "import 'fs/promises'")
  const result = check()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toContain('packages/coding-agent/src/helpers.ts:2:13 "node:fs"')
  expect(result.output).toContain('Shared entry @agent-learning/server/protocol reaches a Node built-in')
  expect(result.output).toContain('packages/credentials/src/credential-endpoint.ts:1:8 "fs/promises"')
  expect(result.output).toContain('Shared entry @agent-learning/model/selection reaches a Node built-in')
  expect(result.output).toContain('move Node-specific code behind a server-only entry')
})

it('rejects third-party runtime dependencies anywhere in the shared entry graphs', () => {
  write('packages/server/src/webserver/protocol.ts', "export * from './shared.js'")
  write('packages/server/src/webserver/shared.ts', "export type { Options } from 'external-library'")
  write('packages/model/src/selection.ts', "import type { Options } from 'external-library'")
  expectPass()

  write('packages/server/src/webserver/shared.ts', "export { option } from 'external-library'")
  write('packages/model/src/selection.ts', "void import('@vendor/library/runtime')")
  const result = check()
  expect(result.status, result.output).toBe(1)
  expect(result.output).toMatch(/packages\/server\/src\/webserver\/shared\.ts:1:.*"external-library".*server\/protocol.*third-party runtime dependency/)
  expect(result.output).toMatch(/packages\/model\/src\/selection\.ts:1:.*"@vendor\/library\/runtime".*model\/selection.*third-party runtime dependency/)
  expect(result.output).toContain('Keep shared entries free of third-party runtime dependencies')
  expect(result.output).toContain('explicit allowlist')
  expect(result.output).toContain('Architecture check found 2 violation(s).')
})
