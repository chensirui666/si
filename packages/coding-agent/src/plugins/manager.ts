import { randomUUID } from 'node:crypto'
import { realpath, rm } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { installedChrome, prepareBrowserMcp } from '../mcp/browser.js'
import type { McpManager } from '../mcp/manager.js'
import { pluginDisplayCopy, type PluginDisplayCopy } from './display-copy.js'
import {
  McpSettingsError, McpSettingsStore, credentialBinding, stdioConfig,
  type InstalledPlugin, type StoredMcpServer, type StoredStdioMcpServer,
} from '../mcp/settings.js'
import { discoverPersonalSkills, loadSkill, managedSkillId, type PluginSkillSource, type SkillSummary } from '../skills.js'
import { PluginCatalog, type PluginCatalogEntry } from './catalog.js'
import { pluginAssetVersion, type PluginAssetPaths, type PluginAssetVariant } from './icon-paths.js'
import { localImage, localPackageRoot, localPluginIcons, RemotePluginIcons } from './icons.js'
import { finishPackageInstall, recoverPackageInstalls } from './package-installation.js'
import {
  preparePluginPackage, readPluginPackage, PluginPackageError,
  type InstalledPluginPackage, type PluginMcpComponent, type PluginPackageContents,
} from './package.js'

type Operation = { status: 'preparing' } | { status: 'failed'; failure: 'download' | 'install'; error: string }
type PendingComponent = { status: 'preparing' } | { status: 'failed' | 'credential_required'; error: string }
type ComponentView = {
  id: string
  name: string
  serverId?: string
  status?: 'dependency_required' | 'credential_required' | PendingComponent['status']
  error?: string
}
export type ManagedSkillView = {
  id: string
  name: string
  description: string
  source: 'user-si' | 'user-agents' | 'plugin'
  enabled: boolean
  available: boolean
  pluginId?: string
  iconUrl?: string
}
export type PluginView = {
  id: string
  name: string
  description: string
  publisher?: string
  homepage?: string
  examples?: string[]
  capabilities?: string[]
  english?: PluginDisplayCopy['english']
  category?: string
  logoUrl?: string
  logoDarkUrl?: string
  composerIconUrl?: string
  available: boolean
  installed: boolean
  enabled: boolean
  source: PluginCatalogEntry['source']
  package?: Omit<InstalledPluginPackage, 'directory'>
  installation?: Operation
  update?: Operation | { status: 'available' }
  skills: ManagedSkillView[]
  mcp: ComponentView[]
  connectors: string[]
}

export type PluginManagerOptions = {
  applicationRoot: string
  home?: string
  fetch?: typeof fetch
  findChrome?: typeof installedChrome
  onChange?: () => void
}

type SkillEntry = {
  view: ManagedSkillView
  summary: SkillSummary
  componentId?: string
  iconPaths?: string[]
}
type BusyOperation = { kind: 'install' | 'update'; controller: AbortController }
type BusyComponent = { pluginId: string; controller: AbortController }
type Settings = Awaited<ReturnType<McpSettingsStore['loadPluginSettings']>>['value']
type OpenPackage = PluginPackageContents & { root: string }

const legacyCopy = new Map(pluginDisplayCopy.map(plugin => [plugin.id, plugin]))
const notInstalled = () => new McpSettingsError('此插件尚未安装。', 404)
const paused = () => new McpSettingsError('请先启用此插件。', 409)
const noSkill = () => new McpSettingsError('找不到此 Skill。文件可能已移走或不可读。', 404)
const sameSource = (a: PluginCatalogEntry['source'] | undefined, b: PluginCatalogEntry['source']) =>
  a?.kind === b.kind && a.path === b.path && a.revision === b.revision
  && (a.kind !== 'github' || b.kind !== 'github' || a.repository === b.repository)

export class PluginManager {
  private readonly settings: McpSettingsStore
  private readonly catalog: PluginCatalog
  private readonly remoteIcons: RemotePluginIcons
  private readonly packageRoot: string
  private readonly closing = new AbortController()
  private readonly pending = new Set<Promise<unknown>>()
  private readonly active = new Map<string, BusyOperation>()
  private readonly failures = new Map<string, { kind: BusyOperation['kind']; view: Operation }>()
  private readonly components = new Map<string, BusyComponent>()
  private readonly componentViews = new Map<string, PendingComponent>()
  private readonly retired = new Set<string>()
  private recovery?: Promise<void>
  private skillReaders = 0
  private lastDisabledPersonalSkills?: string[]

  constructor(directory: string, private readonly mcp: McpManager, private readonly options: PluginManagerOptions) {
    this.settings = new McpSettingsStore(directory)
    this.packageRoot = resolve(directory, 'plugins')
    this.remoteIcons = new RemotePluginIcons({ fetch: options.fetch, signal: this.closing.signal })
    this.catalog = new PluginCatalog(options.applicationRoot, directory, { fetch: options.fetch, onChange: options.onChange })
  }

  start(): void {
    this.track(this.recoverPackages().then(() => this.refreshAndUpdate()))
  }

  recoverPackages(): Promise<void> {
    this.recovery ??= recoverPackageInstalls(this.packageRoot, async () => {
      const { value, error } = await this.settings.loadPluginSettings()
      if (error) throw new Error(error)
      return value.plugins.flatMap(plugin => plugin.package ? [plugin.package.directory] : [])
    }).catch(() => { console.error('SI could not recover incomplete plugin installations at startup.') })
    return this.recovery
  }

  async close(): Promise<void> {
    this.closing.abort()
    await Promise.allSettled(this.pending)
    await this.cleanRetired()
  }

  private async refreshAndUpdate(): Promise<void> {
    await this.catalog.refresh(this.closing.signal)
    if (this.closing.signal.aborted) return
    const [entries, { plugins }] = await Promise.all([this.catalog.entries(), this.load()])
    for (const entry of entries) {
      const plugin = plugins.find(plugin => plugin.id === entry.id)
      if (plugin && (!sameSource(plugin.package, entry.source) || !await this.contents(plugin))) {
        this.startOperation(entry, plugin)
      }
    }
    await this.prepareExistingBrowser()
  }

  private track<T>(promise: Promise<T>): void {
    this.pending.add(promise)
    const finished = () => this.pending.delete(promise)
    void promise.then(finished, () => {
      finished()
      if (!this.closing.signal.aborted) console.error('SI could not finish a background plugin operation.')
    })
  }

  private async load(): Promise<Settings> {
    return (await this.settings.loadPluginSettings()).value
  }

  async listPlugins(): Promise<PluginView[]> {
    const [entries, state] = await Promise.all([this.catalog.entries(), this.load()])
    const ids = new Set([...entries.map(({ id }) => id), ...state.plugins.map(({ id }) => id)])
    const byId = new Map(entries.map(entry => [entry.id, entry]))
    return Promise.all([...ids].map(id => this.view(id, byId.get(id), state)))
  }

  private async pluginView(id: string): Promise<PluginView> {
    const [entries, state] = await Promise.all([this.catalog.entries(), this.load()])
    return this.view(id, entries.find(entry => entry.id === id), state)
  }

  private async view(id: string, entry: PluginCatalogEntry | undefined, state: Settings): Promise<PluginView> {
    const record = state.plugins.find(plugin => plugin.id === id)
    const contents = record && await this.contents(record)
    const copy = legacyCopy.get(id)
    const active = this.active.get(id)?.kind
    const failed = this.failures.get(id)
    const update = !!record && !!entry && (!sameSource(record.package, entry.source) || !contents)
    const metadata = record?.package && this.publicPackage(record.package)
    const source = entry?.source ?? metadata
    const artwork = await this.iconUrls(id, entry, contents, metadata)
    return {
      id, name: copy?.name ?? entry?.title ?? id, description: copy?.description ?? entry?.description ?? '',
      publisher: copy?.publisher ?? entry?.publisher, homepage: copy?.homepage, examples: copy?.examples,
      capabilities: copy?.capabilities, english: copy?.english, category: entry?.category,
      available: !!entry, installed: !!record, enabled: record?.enabled ?? false,
      source: source ?? { kind: 'local', path: id, revision: '' },
      ...artwork,
      package: metadata,
      installation: !record && active === 'install' ? { status: 'preparing' }
        : !record && failed?.kind === 'install' ? failed.view : undefined,
      update: update ? active === 'update' ? { status: 'preparing' }
        : failed?.kind === 'update' ? failed.view : { status: 'available' } : undefined,
      skills: record && contents ? this.pluginSkillEntries(record, contents).map(({ view }) => view) : [],
      mcp: record ? this.componentViewsFor(record, state, contents) : [],
      connectors: contents?.connectors ?? [],
    }
  }

  private async iconUrls(id: string, entry: PluginCatalogEntry | undefined,
    contents: OpenPackage | undefined, installed: PluginCatalogEntry['source'] | undefined):
    Promise<Pick<PluginView, 'logoUrl' | 'logoDarkUrl' | 'composerIconUrl'>> {
    const source = entry?.source ?? installed
    if (!source) return {}
    const url = (variant: PluginAssetVariant) =>
      `/api/plugins/${id}/assets/${variant}?v=${pluginAssetVersion(source)}`
    let paths: PluginAssetPaths | undefined
    if (source.kind === 'github') {
      const known = this.remoteIcons.knownPaths(id, source) ?? (sameSource(installed, source) ? contents?.iconPaths : undefined)
      paths = known || entry?.iconPaths ? { ...known, ...entry?.iconPaths } : undefined
      if (!paths) return { logoUrl: url('logo'), composerIconUrl: url('composer-icon') }
    } else {
      const root = await localPackageRoot(this.options.applicationRoot, source).catch(() => undefined)
      paths = {
        ...(root ? await localPluginIcons(root, id) : {}),
        ...(installed?.kind === 'local' ? contents?.iconPaths : {}),
      }
    }
    return {
      ...(paths.logo && { logoUrl: url('logo') }),
      ...(paths['logo-dark'] && { logoDarkUrl: url('logo-dark') }),
      ...(paths['composer-icon'] && { composerIconUrl: url('composer-icon') }),
    }
  }

  async pluginImage(id: string, variant: PluginAssetVariant) {
    const [entries, state] = await Promise.all([this.catalog.entries(), this.load()])
    const entry = entries.find(item => item.id === id)
    const installed = state.plugins.find(item => item.id === id)?.package
    const source = entry?.source ?? installed
    if (!source) return
    if (source.kind === 'github') {
      // The URL still belongs to the directory. An installed copy of that exact revision can satisfy it offline.
      if (installed && sameSource(installed, source)) {
        const root = await this.safeDirectory(installed.directory).catch(() => undefined)
        if (root) {
          const path = entry?.iconPaths?.[variant] ?? (await localPluginIcons(root, id))[variant]
          const image = path && await localImage(root, [path])
          if (image) return image
        }
      }
      return this.remoteIcons.read(id, source, variant, entry?.iconPaths)
    }
    const root = installed?.kind === 'local' ? await this.safeDirectory(installed.directory).catch(() => undefined) : undefined
    const bundledRoot = await localPackageRoot(this.options.applicationRoot, source).catch(() => undefined)
    for (const location of new Set([root, bundledRoot])) {
      if (!location) continue
      const path = (await localPluginIcons(location, id))[variant]
      if (!path) continue
      const image = await localImage(location, [path])
      if (image) return image
    }
  }

  private publicPackage({ directory: _directory, ...metadata }: InstalledPluginPackage) {
    return metadata
  }

  private componentViewsFor(record: InstalledPlugin, state: Settings, contents: OpenPackage | undefined): ComponentView[] {
    const services = state.servers.filter(server => record.mcpServerIds.includes(server.id))
    const owned = new Map(services.map(server => [server.pluginComponentId, server]))
    const listed = new Set<string>()
    const views: ComponentView[] = (contents?.mcp ?? []).map(component => {
      const server = owned.get(component.id)
      if (server) {
        listed.add(server.id)
        return { id: component.id, name: component.name, serverId: server.id }
      }
      const pending = this.componentViews.get(this.componentKey(record, component.id))
      return {
        id: component.id, name: component.name,
        status: pending?.status ?? (component.transport === 'stdio' ? 'dependency_required' : 'credential_required'),
        error: pending && 'error' in pending ? pending.error : undefined,
      }
    })
    return views.concat(services.filter(server => !listed.has(server.id)).map(server => ({
      id: server.pluginComponentId ?? server.id, name: server.name, serverId: server.id,
    })))
  }

  async install(id: string): Promise<PluginView> {
    const [entries, state] = await Promise.all([this.catalog.entries(), this.load()])
    const entry = entries.find(entry => entry.id === id)
    if (!entry) throw new McpSettingsError('找不到此插件。', 404)
    if (!state.plugins.some(plugin => plugin.id === id)) this.startOperation(entry)
    return this.pluginView(id)
  }

  async update(id: string): Promise<PluginView> {
    const [entries, state] = await Promise.all([this.catalog.entries(), this.load()])
    const plugin = state.plugins.find(plugin => plugin.id === id)
    if (!plugin) throw notInstalled()
    const entry = entries.find(entry => entry.id === id)
    if (entry && (!sameSource(plugin.package, entry.source) || !await this.contents(plugin))) this.startOperation(entry, plugin)
    return this.pluginView(id)
  }

  private startOperation(entry: PluginCatalogEntry, previous?: InstalledPlugin): void {
    if (this.closing.signal.aborted || this.active.has(entry.id)) return
    const operation: BusyOperation = { kind: previous ? 'update' : 'install', controller: new AbortController() }
    this.active.set(entry.id, operation)
    this.failures.delete(entry.id)
    this.options.onChange?.()
    this.track(this.publishPackage(entry, operation, previous))
  }

  private async publishPackage(entry: PluginCatalogEntry, operation: BusyOperation, previous?: InstalledPlugin): Promise<void> {
    const signal = AbortSignal.any([this.closing.signal, operation.controller.signal])
    let prepared: InstalledPluginPackage | undefined
    let committed = false
    try {
      const { metadata, contents } = await preparePluginPackage(entry, this.options.applicationRoot, this.packageRoot, {
        signal, fetch: this.options.fetch,
      })
      prepared = metadata
      const { value: retired, error } = await this.mcp.mutatePluginServices(() => this.settings.commitPluginChange(async state => {
        signal.throwIfAborted()
        const current = state.plugins.find(plugin => plugin.id === entry.id)
        if (current?.installationId !== previous?.installationId
          || (current && sameSource(current.package, entry.source) && await this.contents(current))) {
          throw new McpSettingsError('插件已变更。', 409)
        }
        const latest = (await this.catalog.entries()).find(plugin => plugin.id === entry.id)
        if (!latest || !sameSource(latest.source, entry.source)) throw new McpSettingsError('目录版本已变更。', 409)
        const record: InstalledPlugin = {
          id: entry.id, installationId: current?.installationId ?? randomUUID(), enabled: current?.enabled ?? true,
          disabledSkills: current?.disabledSkills ?? [], mcpServerIds: [], package: metadata,
        }
        await this.registerComponents(state, record, current, contents)
        signal.throwIfAborted()
        if (current?.package) await finishPackageInstall(this.packageRoot, current.package.directory)
        signal.throwIfAborted()
        state.plugins = [...state.plugins.filter(plugin => plugin.id !== entry.id), record]
        return current?.package?.directory
      }, () => { committed = true }))
      if (retired) this.retired.add(retired)
      if (error) console.error(error)
      if (entry.id === 'browser') await this.prepareExistingBrowser()
    } catch (error) {
      if (!committed && !signal.aborted && this.active.get(entry.id) === operation) {
        const failure = error instanceof PluginPackageError ? error.failure : 'install'
        this.failures.set(entry.id, {
          kind: operation.kind, view: {
            status: 'failed', failure,
            error: error instanceof Error ? error.message : '插件包无法登记。',
          },
        })
      } else if (committed) console.error('The plugin package was saved, but its MCP services could not be refreshed.')
    } finally {
      if (prepared) {
        if (committed) {
          await finishPackageInstall(this.packageRoot, prepared.directory)
            .catch(() => { console.error('SI could not clear the completed plugin installation record.') })
        } else this.retired.add(prepared.directory)
      }
      if (this.active.get(entry.id) === operation) this.active.delete(entry.id)
      this.options.onChange?.()
      await this.cleanRetired()
    }
  }

  private async registerComponents(state: Settings, record: InstalledPlugin, previous: InstalledPlugin | undefined,
    contents: PluginPackageContents): Promise<void> {
    const own = state.servers.filter(server => previous?.mcpServerIds.includes(server.id))
    const pending = new Map(own.map(server => [server.id, server]))
    const services: StoredMcpServer[] = []
    for (const component of contents.mcp) {
      const legacy = !previous?.package && own.length === 1 && contents.mcp.length === 1 ? own[0] : undefined
      const existing = own.find(server => server.pluginComponentId === component.id) ?? legacy
      if (existing) pending.delete(existing.id)
      if (existing && (!previous?.package || (component.transport === 'stdio' && existing.transport === 'stdio'))) {
        services.push({ ...existing, pluginComponentId: component.id })
      } else if (component.transport === 'http') {
        const current = existing?.transport !== 'stdio' ? existing : undefined
        if (current?.url === component.url && current.authMode === component.authMode) {
          services.push({ ...current, name: component.name, pluginComponentId: component.id })
        } else if (component.authMode === 'oauth' || existing) {
          services.push(await this.httpService(record, component, current))
        }
      }
    }
    // Keep existing legacy services that do not yet have a corresponding packaged component.
    if (previous && !previous.package) services.push(...pending.values())
    state.servers = [...state.servers.filter(server => !previous?.mcpServerIds.includes(server.id)), ...services]
    record.mcpServerIds = services.map(service => service.id)
  }

  private async httpService(record: InstalledPlugin, component: Extract<PluginMcpComponent, { transport: 'http' }>,
    previous?: StoredMcpServer, token?: string) {
    const server = {
      id: previous?.id ?? randomUUID(), name: component.name, enabled: previous?.enabled ?? true, connectRequested: true,
      credentialRef: randomUUID(), pluginId: record.id, pluginComponentId: component.id,
      transport: 'http' as const, url: component.url, authMode: component.authMode,
    }
    await this.settings.credentials.create({ ...credentialBinding(server), accessToken: token })
    return server
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginView> {
    const { error } = await this.mcp.mutatePluginServices(() => this.settings.commitPluginChange(({ plugins }) => {
      const plugin = plugins.find(plugin => plugin.id === id)
      if (!plugin) throw notInstalled()
      plugin.enabled = enabled
    }))
    if (error) console.error(error)
    if (!enabled) this.cancelComponents(id)
    this.options.onChange?.()
    if (enabled && id === 'browser') this.track(this.prepareExistingBrowser())
    return this.pluginView(id)
  }

  async uninstall(id: string): Promise<{ removed: true; error?: string }> {
    const { value, error } = await this.mcp.mutatePluginServices(() => this.settings.commitPluginChange(async state => {
      const plugin = state.plugins.find(plugin => plugin.id === id)
      if (!plugin) throw notInstalled()
      if (plugin.package) await finishPackageInstall(this.packageRoot, plugin.package.directory)
      state.plugins = state.plugins.filter(plugin => plugin.id !== id)
      state.servers = state.servers.filter(server => !plugin.mcpServerIds.includes(server.id))
      return plugin
    }, () => {
      this.active.get(id)?.controller.abort()
      this.active.delete(id)
    }))
    this.cancelComponents(id)
    this.failures.delete(id)
    if (value.package) this.retired.add(value.package.directory)
    this.options.onChange?.()
    await this.cleanRetired()
    return { removed: true, error }
  }

  private componentKey(record: InstalledPlugin, id: string): string {
    return [record.id, record.installationId, record.package?.directory, id].join(':')
  }

  private cancelComponents(id: string): void {
    for (const [key, busy] of this.components) {
      if (busy.pluginId === id) {
        busy.controller.abort()
        this.components.delete(key)
        this.componentViews.delete(key)
      }
    }
    for (const key of this.componentViews.keys()) {
      if (key.startsWith(id + ':')) this.componentViews.delete(key)
    }
  }

  async prepareComponent(pluginId: string, id: string, input: { confirm?: boolean; token?: string }): Promise<PluginView> {
    const state = await this.load()
    const record = state.plugins.find(plugin => plugin.id === pluginId)
    if (!record) throw notInstalled()
    if (!record.enabled) throw paused()
    const contents = await this.contents(record)
    const component = contents?.mcp.find(component => component.id === id)
    if (!component) throw new McpSettingsError('找不到此 MCP 组件。', 404)
    if (state.servers.some(server => server.pluginId === pluginId && server.pluginComponentId === id)) return this.pluginView(pluginId)
    const token = input.token?.trim()
    const chrome = pluginId === 'browser' && component.transport === 'stdio'
      ? await (this.options.findChrome ?? installedChrome)() : undefined
    if (component.transport === 'stdio' && (pluginId !== 'browser' || (!chrome && input.confirm !== true))) {
      throw new McpSettingsError('请确认下载浏览器后重试。')
    }
    if (component.transport === 'http' && (component.authMode !== 'token' || !token || token.length > 8192 || /[\u0000-\u001f\u007f]/.test(token))) {
      throw new McpSettingsError('请填写有效的 MCP 访问令牌。')
    }
    const key = this.componentKey(record, id)
    if (!this.components.has(key)) {
      const busy = { pluginId, controller: new AbortController() }
      this.components.set(key, busy)
      this.componentViews.set(key, { status: 'preparing' })
      this.options.onChange?.()
      this.track(this.publishComponent(record, component, busy, key, chrome, token))
    }
    return this.pluginView(pluginId)
  }

  private async prepareExistingBrowser(): Promise<void> {
    if (!await (this.options.findChrome ?? installedChrome)()) return
    const plugin = (await this.load()).plugins.find(plugin => plugin.id === 'browser' && plugin.enabled)
    if (!plugin || plugin.mcpServerIds.length) return
    const component = (await this.contents(plugin))?.mcp.find(component => component.transport === 'stdio')
    if (component && !this.closing.signal.aborted) await this.prepareComponent('browser', component.id, {})
  }

  private async publishComponent(record: InstalledPlugin, component: PluginMcpComponent, busy: BusyComponent, key: string,
    chrome?: string, token?: string): Promise<void> {
    const signal = AbortSignal.any([this.closing.signal, busy.controller.signal, AbortSignal.timeout(300_000)])
    try {
      let local: StoredStdioMcpServer | undefined
      if (component.transport === 'stdio') {
        const config = { ...await prepareBrowserMcp(signal, async () => chrome), cwd: process.cwd() }
        local = {
          ...config, id: randomUUID(), name: component.name, pluginId: record.id, pluginComponentId: component.id,
          transport: 'stdio', enabled: true, connectRequested: true, credentialRef: stdioConfig(config),
        }
        await this.mcp.probePluginStdio(local, signal)
      }
      const { error } = await this.mcp.mutatePluginServices(() => this.settings.commitPluginChange(async state => {
        signal.throwIfAborted()
        const current = state.plugins.find(plugin => plugin.id === record.id)
        if (!current?.enabled || this.componentKey(current, component.id) !== key) throw new McpSettingsError('插件设置已变更。', 409)
        if (state.servers.some(server => server.pluginId === record.id && server.pluginComponentId === component.id)) return
        const server = local ?? (component.transport === 'http' ? await this.httpService(record, component, undefined, token) : undefined)
        if (!server) throw new Error('The MCP component is invalid.')
        signal.throwIfAborted()
        state.servers.push(server)
        current.mcpServerIds.push(server.id)
      }))
      if (error) console.error(error)
      this.componentViews.delete(key)
    } catch {
      if (this.components.get(key) === busy) this.componentViews.set(key, {
        status: component.transport === 'stdio' ? 'failed' : 'credential_required',
        error: component.transport === 'stdio' ? '浏览器依赖准备失败，可以重试。' : 'MCP 令牌保存失败，可以重试。',
      })
    } finally {
      if (this.components.get(key) === busy) this.components.delete(key)
      this.options.onChange?.()
    }
  }

  async personalSkills(): Promise<ManagedSkillView[]> {
    const state = await this.load()
    return (await this.personalSkillEntries(state)).map(({ view }) => view)
  }

  private async personalSkillEntries(state: Settings): Promise<SkillEntry[]> {
    const { skills } = await discoverPersonalSkills(this.options.home)
    const disabled = new Set(state.disabledPersonalSkills)
    return skills.map(summary => {
      const enabled = !disabled.has(summary.id)
      const { id, name, description, source } = summary
      return { summary, view: { id, name, description, source, enabled, available: enabled } }
    })
  }

  private pluginSkillEntries(plugin: InstalledPlugin, contents: OpenPackage): SkillEntry[] {
    const packageRoot = contents.root
    const disabled = new Set(plugin.disabledSkills)
    return contents.skills.map(({ id, path, name, description, disableModelInvocation, iconPaths }) => {
      const enabled = !disabled.has(id)
      const skillId = managedSkillId('plugin', plugin.id, id)
      const iconUrl = iconPaths?.length && plugin.package
        ? `/api/skills/${skillId}/icon?v=${pluginAssetVersion(plugin.package)}`
        : undefined
      return {
        componentId: id, iconPaths,
        summary: { name, description, path, source: 'plugin', disableModelInvocation, packageRoot },
        view: { id: skillId, name, description, source: 'plugin',
          pluginId: plugin.id, enabled, available: enabled && plugin.enabled, ...(iconUrl && { iconUrl }) },
      }
    })
  }

  private async findSkill(id: string, state: Settings): Promise<SkillEntry> {
    const personal = (await this.personalSkillEntries(state)).find(({ view }) => view.id === id)
    if (personal) return personal
    for (const plugin of state.plugins) {
      const contents = await this.contents(plugin)
      const found = contents && this.pluginSkillEntries(plugin, contents).find(({ view }) => view.id === id)
      if (found) return found
    }
    throw noSkill()
  }

  async skillImage(id: string) {
    const entry = await this.findSkill(id, await this.load())
    if (entry.summary.packageRoot && entry.iconPaths) return localImage(entry.summary.packageRoot, entry.iconPaths)
  }

  async skill(id: string): Promise<ManagedSkillView & { body: string }> {
    const entry = await this.findSkill(id, await this.load())
    const content = await loadSkill(entry.summary)
    if (content.status !== 'loaded') throw new McpSettingsError(content.reason, 404)
    return { ...entry.view, body: content.body }
  }

  async setSkillEnabled(id: string, enabled: boolean): Promise<ManagedSkillView> {
    const { value, error } = await this.settings.commitPluginChange(async state => {
      const entry = await this.findSkill(id, state)
      const plugin = state.plugins.find(plugin => plugin.id === entry.view.pluginId)
      if (plugin && !plugin.enabled) throw paused()
      const disabled = new Set(plugin?.disabledSkills ?? state.disabledPersonalSkills)
      const key = entry.componentId ?? id
      if (enabled) disabled.delete(key)
      else disabled.add(key)
      if (plugin) plugin.disabledSkills = [...disabled]
      else state.disabledPersonalSkills = [...disabled]
      const skill = { ...entry.view, enabled, available: enabled }
      return { skill, disabledPersonalSkills: state.disabledPersonalSkills }
    }, snapshot => { this.lastDisabledPersonalSkills = [...snapshot.disabledPersonalSkills] })
    if (error) console.error(error)
    this.options.onChange?.()
    return value.skill
  }

  async skillSnapshot(): Promise<{
    pluginSkills: PluginSkillSource[]
    disabledPersonalSkills: string[]
    pluginSkillsComplete?: false
    personalSkillSettingsUnknown?: true
    release(): void
  }> {
    this.skillReaders++
    let released = false
    const release = () => {
      if (released) return
      released = true
      this.skillReaders--
      if (this.retired.size) this.track(this.cleanRetired())
    }
    try {
      const state = await this.load().catch(() => undefined)
      if (!state) {
        release()
        return {
          pluginSkills: [], disabledPersonalSkills: this.lastDisabledPersonalSkills ?? [],
          pluginSkillsComplete: false, ...(!this.lastDisabledPersonalSkills && { personalSkillSettingsUnknown: true }),
          release,
        }
      }
      this.lastDisabledPersonalSkills = [...state.disabledPersonalSkills]
      const pluginSkills: PluginSkillSource[] = []
      for (const plugin of state.plugins.filter(plugin => plugin.enabled).sort((a, b) => a.id.localeCompare(b.id, 'en'))) {
        const contents = await this.contents(plugin)
        if (!contents) continue
        for (const entry of this.pluginSkillEntries(plugin, contents)) {
          if (entry.view.available) pluginSkills.push({ path: entry.summary.path, root: entry.summary.packageRoot! })
        }
      }
      return { pluginSkills, disabledPersonalSkills: state.disabledPersonalSkills, release }
    } catch (error) {
      release()
      throw error
    }
  }

  private async contents(plugin: InstalledPlugin): Promise<OpenPackage | undefined> {
    if (!plugin.package) return
    try {
      const root = await this.safeDirectory(plugin.package.directory)
      return { ...await readPluginPackage(root, plugin.id), root }
    } catch {
      console.error(`SI could not read the installed package for ${plugin.id}.`)
    }
  }

  private async safeDirectory(directory: string): Promise<string> {
    const root = await realpath(this.packageRoot)
    const target = resolve(root, directory)
    const position = relative(root, target)
    if (!position || isAbsolute(position) || position === '..' || position.startsWith('..' + sep)
      || await realpath(target) !== target) throw new Error('The plugin package directory is invalid.')
    return target
  }

  private async cleanRetired(): Promise<void> {
    if (this.skillReaders || !this.retired.size) return
    const { plugins } = await this.load()
    if (this.skillReaders) return
    for (const directory of this.retired) {
      if (plugins.some(plugin => plugin.package?.directory === directory)) continue
      this.retired.delete(directory)
      try {
        const path = await this.safeDirectory(directory).catch(error => {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        })
        if (path) await rm(path, { recursive: true, force: true })
        await finishPackageInstall(this.packageRoot, directory)
      }
      catch (error) {
        this.retired.add(directory)
        console.error('SI could not clean up an unused plugin package.')
      }
    }
  }
}
