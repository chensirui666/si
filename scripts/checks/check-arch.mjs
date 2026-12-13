import { globSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { isBuiltin } from 'node:module'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { backendPackages } from '../backend-packages.mjs'
import { moduleReferences } from './module-references.mjs'

const allowedDependencies = {
  credentials: [],
  mcp: [],
  model: ['credentials'],
  agent: ['model'],
  scheduler: ['model'],
  'coding-agent': ['agent', 'credentials', 'mcp', 'model', 'scheduler'],
  server: ['coding-agent', 'credentials', 'model', 'scheduler'],
}

const workspacePrefix = '@agent-learning/'
const modelRoot = workspacePrefix + 'model'
const sharedEntries = new Set([workspacePrefix + 'server/protocol', workspacePrefix + 'model/selection'])
const webEntryGuidance = 'Use @agent-learning/server/protocol, @agent-learning/model/selection, or import type from @agent-learning/model'
const sourceExtension = /\.[cm]?[jt]sx?$/
const testFilename = /\.(test|spec)\./
const resolveExtensions = ['.ts', '.tsx', '.js', '.jsx', '.mts', '.mjs', '.json']

const root = realpathSync(process.cwd())
const packagesDirectory = join(root, 'packages')
const webSource = join(root, 'web/src')
const webTest = join(webSource, 'test')

const workspaces = new Map(backendPackages.map(directory => {
  const manifest = JSON.parse(readFileSync(join(root, directory, 'package.json'), 'utf8'))
  return [manifest.name, { directory: join(root, directory), exports: manifest.exports }]
}))

function inside(file, directory) {
  return file === directory || file.startsWith(directory + sep)
}

function backendPackage(file) {
  if (inside(file, packagesDirectory) && file !== packagesDirectory) {
    return relative(packagesDirectory, file).split(sep)[0]
  }
}

function workspaceReference(specifier) {
  if (!specifier.startsWith(workspacePrefix)) return
  const [name, ...segments] = specifier.slice(workspacePrefix.length).split('/')
  const subpath = segments.length === 0 ? '.' : './' + segments.join('/')
  return { name, subpath, workspace: workspaces.get(workspacePrefix + name) }
}

function localPath(file, specifier) {
  const path = specifier.split(/[?#]/, 1)[0]
  if (path.startsWith('@/')) return resolve(webSource, path.slice(2))
  if (path.startsWith('/src/') && inside(file, webSource)) return resolve(root, 'web', '.' + path)
  if (path === '.' || path === '..' || path.startsWith('./') || path.startsWith('../') || isAbsolute(path)) {
    return resolve(dirname(file), path)
  }
}

function existingFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile()
}

function resolveLocalFile(path) {
  const extension = extname(path)
  // NodeNext source can refer to the emitted .js file before any build exists.
  const substitutions = { '.js': ['.ts', '.tsx'], '.jsx': ['.tsx'], '.mjs': ['.mts'], '.cjs': ['.cts'] }
  for (const replacement of substitutions[extension] ?? []) {
    const candidate = path.slice(0, -extension.length) + replacement
    if (existingFile(candidate)) return candidate
  }
  if (existingFile(path)) return path
  for (const extension of resolveExtensions) {
    const sibling = path + extension
    if (existingFile(sibling)) return sibling
  }
  for (const extension of resolveExtensions) {
    const index = join(path, 'index' + extension)
    if (existingFile(index)) return index
  }
}

function localTargets(file, specifier) {
  const path = localPath(file, specifier)
  if (!path) return []
  const targets = new Set([path, resolveLocalFile(path) ?? path])
  for (const target of [...targets]) {
    try {
      targets.add(realpathSync(target))
    } catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') throw error
    }
  }
  return [...targets]
}

function isWebTest(file) {
  return inside(file, webSource) && (inside(file, webTest) || testFilename.test(basename(file)))
}

function isNodeBuiltin(specifier) {
  return specifier.startsWith('node:') || isBuiltin(specifier)
}

let failures = 0
function report(file, { specifier, line, column }, reason, fix) {
  console.error(`${relative(root, file)}:${line}:${column} ${JSON.stringify(specifier)} — ${reason}. ${fix}.`)
  failures++
}

const parsedFiles = new Map()
function references(file) {
  if (!parsedFiles.has(file)) parsedFiles.set(file, moduleReferences(file, readFileSync(file, 'utf8')))
  return parsedFiles.get(file)
}

function checkBackend(file, owner, reference) {
  const { specifier } = reference
  const targetPackage = localTargets(file, specifier).map(backendPackage).find(name => name && name !== owner)
  if (targetPackage) {
    report(file, reference, 'Cross-package file paths bypass the public package boundary',
      `Use a public ${workspacePrefix}${targetPackage} export if the dependency is allowed`)
    return
  }

  const internal = workspaceReference(specifier)
  if (!internal) return
  const allowed = allowedDependencies[owner]
  if (internal.name !== owner && !allowed.includes(internal.name)) {
    report(file, reference, `${owner} cannot depend on ${internal.name}`,
      allowed.length > 0 ? `Use an allowed dependency (${allowed.join(', ')}) or move the shared code` :
        'Keep this package independent of other backend packages')
  } else if (!internal.workspace || !Object.hasOwn(internal.workspace.exports, internal.subpath)) {
    report(file, reference, 'The target subpath is private', 'Use a public entry from the target package.json exports')
  }
}

function checkWeb(file, reference) {
  const { specifier, typeOnly } = reference
  const targets = localTargets(file, specifier)
  if (isNodeBuiltin(specifier)) {
    report(file, reference, 'Web source cannot import Node built-ins', 'Use a browser API or move the code to the server')
  } else if (targets.some(target => inside(target, packagesDirectory))) {
    report(file, reference, 'Web source cannot reach backend files by path', webEntryGuidance)
  } else if (targets.some(isWebTest)) {
    report(file, reference, 'Web production source cannot import a test file', 'Move the shared code into a production module')
  } else if (specifier === modelRoot && !typeOnly) {
    report(file, reference, 'The model root is type-only in Web', 'Use a whole-statement import type or import values from @agent-learning/model/selection')
  } else if (workspaceReference(specifier) && specifier !== modelRoot && !sharedEntries.has(specifier)) {
    report(file, reference, 'Backend entry is unavailable to Web source', webEntryGuidance)
  }
}

function exportedSource({ workspace, subpath }) {
  const entry = workspace?.exports[subpath]
  const output = typeof entry === 'string' ? entry : entry?.import ?? entry?.default
  if (output?.startsWith('./dist/')) {
    return resolveLocalFile(join(workspace.directory, 'src', output.slice('./dist/'.length)))
  }
}

function checkSharedGraph(entry) {
  const shared = workspaceReference(entry)
  const start = exportedSource(shared)
  if (!start) {
    report(join(shared.workspace.directory, 'package.json'), { specifier: entry, line: 1, column: 1 },
      'Cannot find the shared entry source', 'Point the package export at a built file with a matching source file')
    return
  }

  const visited = new Set()
  const pending = [start]
  while (pending.length > 0) {
    const file = pending.pop()
    if (visited.has(file) || !sourceExtension.test(file)) continue
    visited.add(file)
    for (const reference of references(file)) {
      if (reference.typeOnly) continue
      const { specifier } = reference
      if (isNodeBuiltin(specifier)) {
        report(file, reference, `Shared entry ${entry} reaches a Node built-in`,
          'Keep the shared runtime code browser-safe and move Node-specific code behind a server-only entry')
        continue
      }

      const workspace = workspaceReference(specifier)
      const local = localPath(file, specifier)
      if (!workspace && !local) {
        report(file, reference, `Shared entry ${entry} reaches a third-party runtime dependency`,
          'Keep shared entries free of third-party runtime dependencies for browser safety or register a verified browser-safe dependency in an explicit allowlist')
        continue
      }
      const target = workspace ? exportedSource(workspace) : resolveLocalFile(local)
      if (target) pending.push(target)
      else report(file, reference, `Cannot resolve a runtime dependency of ${entry}`,
        'Use an existing source file or a public workspace export')
    }
  }
}

for (const directory of [...backendPackages.map(directory => directory + '/src'), 'web/src']) {
  const files = globSync(directory + '/**/*', { cwd: root }).filter(file => sourceExtension.test(file)).sort()
  for (const filename of files) {
    const file = join(root, filename)
    if (!existingFile(file) || isWebTest(file)) continue
    const owner = backendPackage(file)
    for (const reference of references(file)) {
      if (owner) checkBackend(file, owner, reference)
      else checkWeb(file, reference)
    }
  }
}

for (const entry of sharedEntries) checkSharedGraph(entry)

if (failures > 0) {
  console.error(`Architecture check found ${failures} violation(s).`)
  process.exitCode = 1
} else {
  console.log('Architecture boundaries passed.')
}
