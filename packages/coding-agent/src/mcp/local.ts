import { createHash } from 'node:crypto'
import { mkdtempSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { arch, platform, tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCredentialFile, withCredentialFileLock, writeCredentialFile } from '@agent-learning/credentials'
import { StdioMcpClient, validMcpToolList, validateMcpArguments, type Tool } from '@agent-learning/mcp'
import { abortable, interrupted } from './oauth.js'
import type { StoredStdioMcpServer } from './settings.js'

export function localMcpEnvironment(): Record<string, string> {
  const names = ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT', 'TMPDIR', 'TEMP', 'TMP',
    'LANG', 'LC_ALL', 'XDG_CACHE_HOME', 'LOCALAPPDATA', 'APPDATA', 'PLAYWRIGHT_BROWSERS_PATH', 'NPM_CONFIG_CACHE']
  return Object.fromEntries(names.flatMap(name => process.env[name] === undefined ? [] : [[name, process.env[name]!]]))
}

interface Entry {
  serverId: string
  configFingerprint: string
  environmentKey: string
  tools: Tool[]
  instructions?: string
}

function environmentKey(cwd: string, env: Record<string, string>): string {
  return createHash('sha256').update(JSON.stringify([platform(), arch(), cwd, env])).digest('hex')
}

function validEntry(entry: Entry): boolean {
  try {
    if (typeof entry.serverId !== 'string' || typeof entry.configFingerprint !== 'string' ||
        typeof entry.environmentKey !== 'string' || !Array.isArray(entry.tools) ||
        (entry.instructions !== undefined && typeof entry.instructions !== 'string')) return false
    validMcpToolList(entry.tools)
    return true
  } catch { return false }
}

export class LocalMcpCatalog {
  private readonly filename: string
  private readonly env = localMcpEnvironment()
  private entries: Entry[] = []

  constructor(directory: string) { this.filename = join(directory, 'cache', 'mcp-tools.json') }

  async load(): Promise<void> { this.entries = await this.read() }

  get(config: StoredStdioMcpServer): Entry | undefined {
    return this.entries.find(entry => entry.serverId === config.id && entry.configFingerprint === config.credentialRef
      && entry.environmentKey === environmentKey(config.cwd, this.env))
  }

  set(config: StoredStdioMcpServer, tools: Tool[], instructions?: string): Promise<void> {
    return this.update(entries => [
      ...entries.filter(entry => entry.serverId !== config.id),
      { serverId: config.id, configFingerprint: config.credentialRef, environmentKey: environmentKey(config.cwd, this.env), tools, instructions },
    ])
  }

  remove(id: string, fingerprint?: string): Promise<void> {
    return this.update(entries => entries.filter(entry => entry.serverId !== id
      || fingerprint !== undefined && entry.configFingerprint !== fingerprint))
  }

  prune(ids: ReadonlySet<string>): Promise<void> {
    return this.update(entries => entries.filter(entry => ids.has(entry.serverId)))
  }

  private async read(): Promise<Entry[]> {
    try {
      const text = await readCredentialFile(this.filename)
      if (!text) return []
      const parsed: { entries?: Entry[] } = JSON.parse(text)
      return Array.isArray(parsed.entries) ? parsed.entries.filter(validEntry) : []
    } catch { return [] }
  }

  private async update(change: (entries: Entry[]) => Entry[]): Promise<void> {
    await withCredentialFileLock(this.filename, async () => {
      const previous = await this.read()
      const next = change(previous)
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        await writeCredentialFile(this.filename, JSON.stringify({ entries: next }, null, 2) + '\n')
      }
      this.entries = next
    })
  }

  client(config: StoredStdioMcpServer): StdioMcpClient {
    const options = { command: config.command, args: config.args, cwd: config.cwd, env: this.env, inheritEnv: false }
    if (config.pluginId !== 'browser') return new StdioMcpClient(options)
    const directory = mkdtempSync(join(tmpdir(), 'si-browser-'))
    return new BrowserClient(directory, options)
  }
}

class BrowserClient extends StdioMcpClient {
  private disposing?: Promise<void>

  constructor(private readonly directory: string, options: ConstructorParameters<typeof StdioMcpClient>[0]) {
    super({ ...options, args: [...(options.args ?? []), '--output-dir', directory, '--file-paths', 'absolute'] })
  }

  override close(): Promise<void> {
    if (!this.disposing) {
      this.disposing = super.close().then(() => rm(this.directory, { recursive: true, force: true, maxRetries: 3 }))
      void this.disposing.catch(() => { this.disposing = undefined })
    }
    return this.disposing
  }
}

export interface LocalTool {
  tool: Tool
  lifetime: symbol
}

export function localTools(tools: Tool[], previous?: Map<string, LocalTool>): Map<string, LocalTool> {
  return new Map(tools.map(tool => [tool.name, { tool, lifetime: previous?.get(tool.name)?.lifetime ?? Symbol() }]))
}

interface LocalConnection {
  client: StdioMcpClient
  controller: AbortController
  pending: Promise<void>
  waiters: number
  released(): void
  tools?: Map<string, LocalTool>
  refreshing?: boolean
  refreshPending?: boolean
  closing?: Promise<void>
}

const openTimeout = 45_000

export class LocalMcpRuntime {
  private readonly sessions = new Map<object, Map<string, LocalConnection>>()
  private readonly released = new WeakSet<object>()
  private readonly probes = new Map<string, { client: StdioMcpClient; result: Promise<{ tools: Tool[]; instructions?: string }> }>()

  constructor(private readonly catalog: LocalMcpCatalog) {}

  probe(config: StoredStdioMcpServer, signal: AbortSignal): Promise<{ tools: Tool[]; instructions?: string }> {
    const key = JSON.stringify([config.id, config.credentialRef])
    const existing = this.probes.get(key)
    if (existing) return abortable(existing.result, signal)
    const client = this.catalog.client(config)
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(openTimeout)])
    const result = (async () => {
      let stage = 'start'
      try {
        await abortable(client.connect(), deadline)
        stage = 'list tools for'
        const tools = await client.listTools(deadline)
        return { tools, instructions: client.instructions }
      } catch {
        throw signal.aborted ? interrupted() : new Error(`Unable to ${stage} the local MCP service.`)
      } finally {
        await abortable(this.closeProbe(key, client), AbortSignal.timeout(5_000))
      }
    })()
    this.probes.set(key, { client, result })
    return result
  }

  canUse(owner: object): boolean { return !this.released.has(owner) }

  tools(owner: object, config: StoredStdioMcpServer): Map<string, LocalTool> | undefined {
    const instance = this.sessions.get(owner)?.get(config.id)
    return instance?.controller.signal.aborted ? undefined : instance?.tools
  }

  async call(owner: object, config: StoredStdioMcpServer, name: string, args: Record<string, unknown>,
    signal: AbortSignal, check: () => void, shared: Map<string, LocalTool>): Promise<Awaited<ReturnType<StdioMcpClient['callTool']>>> {
    check()
    if (!this.canUse(owner)) throw new Error('The session has released its MCP resources.')
    let instances = this.sessions.get(owner)
    if (!instances) this.sessions.set(owner, instances = new Map())
    let instance = instances.get(config.id)
    if (instance?.controller.signal.aborted) {
      await abortable(this.closeConnection(instance), signal)
      check()
      return this.call(owner, config, name, args, signal, check, shared)
    }
    if (!instance) instance = this.connect(owner, instances, config, shared)
    const connection = instance
    connection.waiters++
    try {
      await abortable(connection.pending, signal)
    } finally {
      if (--connection.waiters === 0 && !connection.tools) void this.closeConnection(connection)
    }
    return connection.client.callTool(name, args, {
      signal,
      beforeSend: () => {
        check()
        const tool = connection.tools?.get(name)?.tool
        if (connection.closing || !tool) throw new Error('MCP tool unavailable. Search for it again.')
        if (!validateMcpArguments(tool.inputSchema, args)) throw new Error('MCP arguments do not match the current tool schema.')
      },
    })
  }

  private connect(owner: object, instances: Map<string, LocalConnection>, config: StoredStdioMcpServer, shared: Map<string, LocalTool>): LocalConnection {
    const client = this.catalog.client(config)
    const controller = new AbortController()
    const connection: LocalConnection = {
      client, controller, waiters: 0, pending: Promise.resolve(),
      released: () => {
        if (instances.get(config.id) === connection) instances.delete(config.id)
        if (!instances.size && this.sessions.get(owner) === instances) this.sessions.delete(owner)
      },
    }
    instances.set(config.id, connection)
    client.onClose(() => this.closeConnection(connection))
    client.onToolsChanged(() => {
      connection.refreshPending = true
      if (connection.tools && !connection.refreshing && !connection.closing) void this.refresh(connection)
    })
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(openTimeout)])
    connection.pending = (async () => {
      try {
        await abortable(client.connect(), signal)
        const tools = await client.listTools(signal)
        signal.throwIfAborted()
        connection.tools = localTools(tools, shared)
        if (connection.refreshPending) void this.refresh(connection)
      } catch {
        void this.closeConnection(connection)
        throw new Error('The local MCP service could not connect or discover its tools.')
      }
    })()
    return connection
  }

  private async refresh(connection: LocalConnection): Promise<void> {
    connection.refreshing = true
    try {
      while (connection.refreshPending && !connection.closing) {
        connection.refreshPending = false
        try {
          const tools = await connection.client.listTools(connection.controller.signal)
          if (!connection.closing) connection.tools = localTools(tools, connection.tools)
        } catch {
          // Keep the last successfully read directory for this connection.
        }
      }
    } finally { connection.refreshing = false }
  }

  private closeConnection(connection: LocalConnection): Promise<void> {
    if (!connection.closing) {
      connection.closing = connection.client.close().then(connection.released)
      void connection.closing.catch(() => { connection.closing = undefined })
      connection.controller.abort()
    }
    return connection.closing
  }

  private closeProbe(key: string, client: StdioMcpClient): Promise<void> {
    return client.close().then(() => {
      if (this.probes.get(key)?.client === client) this.probes.delete(key)
    })
  }

  async closeOwner(owner: object): Promise<void> {
    this.released.add(owner)
    await Promise.all([...this.sessions.get(owner)?.values() ?? []].map(connection => this.closeConnection(connection)))
  }

  async closeServer(id: string): Promise<void> {
    const connections = [...this.sessions.values()].flatMap(instances => {
      const connection = instances.get(id)
      return connection ? [this.closeConnection(connection)] : []
    })
    const probes = [...this.probes].flatMap(([key, probe]) => JSON.parse(key)[0] === id ? [this.closeProbe(key, probe.client)] : [])
    await Promise.all([...connections, ...probes])
  }

  async close(): Promise<void> {
    await Promise.all([
      ...[...this.sessions.keys()].map(owner => this.closeOwner(owner)),
      ...[...this.probes].map(([key, probe]) => this.closeProbe(key, probe.client)),
    ])
  }
}
