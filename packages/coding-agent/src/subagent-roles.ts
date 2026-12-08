import { readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { isMap, isScalar, isSeq, parseDocument } from 'yaml'
import { errorCode, readRegularFile, tooLarge } from './regular-file.js'

export type SubagentScope = 'user' | 'project' | 'both'
export type SubagentRoleSummary = {
  name: string
  description: string
  source: 'user' | 'project'
  path: string
}
export type SubagentRole = SubagentRoleSummary & {
  systemPrompt: string
  tools?: string[]
  model?: string
}

type RoleSource = SubagentRoleSummary['source']
type DiscoveryOptions = {
  home?: string
  workspace: string
  projectEnabled: boolean
  scope?: SubagentScope
  onWarning?: (diagnostic: { path: string; reason: string }) => void
}

const maxRoleBytes = 256 * 1024
const projectDisabled = 'Project subagent roles are disabled for this workspace.'

class InvalidRole extends Error {}

function roleDirectory(options: DiscoveryOptions, source: RoleSource) {
  const base = source === 'user' ? options.home ?? homedir() : options.workspace
  return resolve(base, '.si', 'agents')
}

async function projectRoleDirectory(options: DiscoveryOptions, directory: string) {
  const home = options.home ?? homedir()
  const workspace = await realpath(options.workspace)
  if (workspace === await realpath(home).catch(() => resolve(home))) return undefined
  const canonical = await realpath(directory)
  if (canonical !== join(workspace, '.si', 'agents')) {
    throw new InvalidRole('The project role directory must be inside the registered workspace.')
  }
  return canonical
}

async function readRole(path: string, source: RoleSource, projectDirectory?: string): Promise<SubagentRole> {
  const target = projectDirectory === undefined ? path : await realpath(path)
  if (projectDirectory !== undefined && dirname(target) !== projectDirectory) {
    throw new InvalidRole('Role files must be inside the project role directory.')
  }
  const buffer = await readRegularFile(target, maxRoleBytes)
  if (buffer === tooLarge) throw new InvalidRole('Role file exceeds 256 KiB.')
  if (!buffer) throw new InvalidRole('The role file must be a regular file.')
  let text: string
  try { text = new TextDecoder('utf-8', { fatal: true }).decode(buffer) }
  catch { throw new InvalidRole('Role files must use UTF-8.') }
  const header = /^---[ \t]*\r?\n([\s\S]*?)^---[ \t]*(?:\r?\n|$)/m.exec(text)
  if (header?.index !== 0) throw new InvalidRole('The role file has no YAML header.')
  const doc = parseDocument(header[1])
  if (doc.errors.length || !isMap(doc.contents)) throw new InvalidRole('The role file has an invalid YAML header.')

  const name = doc.get('name'), description = doc.get('description'), model = doc.get('model')
  if (typeof name !== 'string' || !name.trim()) throw new InvalidRole('The role file needs a valid name.')
  if (typeof description !== 'string' || !description.trim()) throw new InvalidRole('The role file needs a valid description.')
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) {
    throw new InvalidRole('The role model must be a nonempty string.')
  }

  const toolNode = doc.get('tools', true)
  let tools: string[] | undefined
  if (toolNode !== undefined) {
    const entries = isSeq(toolNode) ? toolNode.items.map(item => isScalar(item) ? item.value : undefined)
      : isScalar(toolNode) && typeof toolNode.value === 'string' ? toolNode.value.split(',') : undefined
    if (!entries || !entries.every((item): item is string => typeof item === 'string' && Boolean(item.trim()))) {
      throw new InvalidRole('Role tools must be a list of tool names.')
    }
    tools = entries.map(item => item.trim())
  }
  return {
    name: name.trim(), description: description.trim(), source, path, systemPrompt: text.slice(header[0].length).trim(),
    ...(tools !== undefined && { tools }),
    ...(model !== undefined && { model: model.trim() }),
  }
}

function failureReason(error: unknown) {
  if (error instanceof InvalidRole) return error.message
  const code = errorCode(error)
  if (code === 'ENOENT') return 'The role file was moved or deleted.'
  if (code === 'EACCES' || code === 'EPERM') return 'Permission denied reading the role file.'
  return 'Could not read the role file.'
}

async function scanRoles(options: DiscoveryOptions, source: RoleSource) {
  const directory = roleDirectory(options, source)
  const roles = new Map<string, SubagentRoleSummary>()
  try {
    const projectDirectory = source === 'project' ? await projectRoleDirectory(options, directory) : undefined
    if (source === 'project' && !projectDirectory) return roles
    const entries = await readdir(projectDirectory ?? directory, { withFileTypes: true })
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
      if (!entry.name.endsWith('.md') || !(entry.isFile() || entry.isSymbolicLink())) continue
      const path = join(directory, entry.name)
      try {
        const { name, description } = await readRole(path, source, projectDirectory)
        if (roles.has(name)) throw new InvalidRole(`Duplicate role name: ${name}.`)
        roles.set(name, { name, description, path, source })
      } catch (error) {
        options.onWarning?.({ path, reason: failureReason(error) })
      }
    }
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') {
      options.onWarning?.({ path: directory, reason: error instanceof InvalidRole ? error.message : 'Could not read the subagent role directory.' })
    }
  }
  return roles
}

export async function discoverSubagentRoles(options: DiscoveryOptions): Promise<SubagentRoleSummary[]> {
  const [user, project] = await Promise.all([
    options.scope !== 'project' ? scanRoles(options, 'user') : undefined,
    options.scope !== 'user' && options.projectEnabled ? scanRoles(options, 'project') : undefined,
  ])
  return [...new Map([...(user ?? []), ...(project ?? [])]).values()]
}

export async function resolveSubagentRole(name: string, options: DiscoveryOptions & { selected?: SubagentRoleSummary }): Promise<SubagentRole> {
  if (options.scope === 'project' && !options.projectEnabled) throw new Error(projectDisabled)
  const { selected, scope = 'both' } = options
  const summary = selected?.name === name && (scope === 'both' || scope === selected.source)
    ? selected : (await discoverSubagentRoles(options)).find(role => role.name === name)
  if (!summary) {
    const authorization = scope !== 'user' && !options.projectEnabled ? projectDisabled : ''
    throw new Error(`Subagent role ${name} was not found. ${authorization}`)
  }
  const { source, path } = summary
  if (source === 'project' && !options.projectEnabled) throw new Error(projectDisabled)
  const directory = roleDirectory(options, source)
  if (dirname(path) !== directory) throw new Error('The subagent role moved outside its role directory.')
  try {
    const projectDirectory = source === 'project' ? await projectRoleDirectory(options, directory) : undefined
    if (source === 'project' && !projectDirectory) throw new InvalidRole('The project role directory is unavailable.')
    const role = await readRole(path, source, projectDirectory)
    if (role.name !== name) throw new InvalidRole('The name in the role file changed.')
    return role
  } catch (error) {
    throw new Error(`Could not start subagent role ${name}. ${failureReason(error)}`)
  }
}
