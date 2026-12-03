import { createHash, randomUUID } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import {
  McpCredentialStore,
  readCredentialFile,
  withCredentialFileLock,
  writeCredentialFile,
} from '@agent-learning/credentials';
import type { McpOAuthState } from '@agent-learning/mcp';
import {
  commitPattern, localRevisionPattern, packageSubpath, repositoryPattern, safePath, validPluginId,
  type InstalledPluginPackage,
} from '../plugins/source.js';

interface StoredMcpService {
  id: string;
  name: string;
  enabled: boolean;
  connectRequested?: boolean;
  credentialRef: string;
  pluginId?: string;
  pluginComponentId?: string;
}

export interface StoredHttpMcpServer extends StoredMcpService {
  transport?: 'http';
  url: string;
  authMode: 'token' | 'oauth';
  clientId?: string;
}

export interface StoredStdioMcpServer extends StoredMcpService {
  transport: 'stdio';
  command: string;
  args: string[];
  cwd: string;
}

export type StoredMcpServer = StoredHttpMcpServer | StoredStdioMcpServer;

export type InstalledPlugin = {
  id: string;
  installationId: string;
  enabled: boolean;
  disabledSkills: string[];
  mcpServerIds: string[];
  package?: InstalledPluginPackage;
};

export type PluginSettings = {
  servers: StoredMcpServer[];
  plugins: InstalledPlugin[];
  disabledPersonalSkills: string[];
};

export class McpSettingsError extends Error {
  constructor(message: string, readonly statusCode = 400) { super(message); }
}

type StoredMcpOAuthState = McpOAuthState & { redirectUrl?: string };

type Change<T> = { value: T; write: boolean };
type Committed<T> = { value: T; error?: string };

const cleanupError = 'The MCP settings were saved, but local credentials could not be cleaned up.';
const lockError = 'The MCP settings were saved, but the local configuration lock could not be released.';
const uuid = /^[a-f0-9-]{36}$/;
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function serverUrl(value: unknown): string {
  if (typeof value === 'string' && value.length <= 2048) {
    try {
      const url = new URL(value);
      const loopback = url.hostname === '127.0.0.1' || url.hostname === '[::1]' || url.hostname === 'localhost';
      if (!url.username && !url.password && !url.hash &&
        (url.protocol === 'https:' || (url.protocol === 'http:' && loopback))) return url.href;
    } catch {
      // Do not include the supplied URL in validation errors.
    }
  }
  throw new McpSettingsError('Enter an HTTPS MCP URL or an HTTP loopback URL without embedded credentials.');
}

function field(value: unknown, label: string, max: number): string | undefined {
  if (value === undefined || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new McpSettingsError(`Invalid MCP ${label}.`);
  }
  return value.trim() || undefined;
}

function stdioCommand(value: unknown): string {
  const command = field(value, 'program', 4096);
  if (!command) throw new McpSettingsError('Enter an MCP program.');
  return command;
}

function stdioArgs(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > 128 ||
      value.some(arg => typeof arg !== 'string' || arg.length > 32768 || arg.includes('\0'))) {
    throw new McpSettingsError('Invalid MCP arguments.');
  }
  return [...value];
}

export function stdioConfig({ command, args, cwd }: Pick<StoredStdioMcpServer, 'command' | 'args' | 'cwd'>): string {
  return 'sha256:' + createHash('sha256').update(JSON.stringify([command, args, cwd])).digest('hex');
}

function validServer(server: unknown): server is StoredMcpServer {
  if (!isRecord(server) || typeof server.id !== 'string' || !uuid.test(server.id) ||
      typeof server.credentialRef !== 'string' ||
      typeof server.name !== 'string' || !server.name.trim() || server.name.length > 80 ||
      typeof server.enabled !== 'boolean' ||
      (server.pluginId !== undefined && !validPluginId(server.pluginId)) ||
      (server.pluginComponentId !== undefined && (!server.pluginId || typeof server.pluginComponentId !== 'string' ||
        !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(server.pluginComponentId))) ||
      (server.connectRequested !== undefined && typeof server.connectRequested !== 'boolean')) return false;
  if (server.transport === 'stdio') {
    const command = stdioCommand(server.command);
    const args = stdioArgs(server.args);
    return command === server.command && Array.isArray(server.args) && typeof server.cwd === 'string'
      && isAbsolute(server.cwd) && server.credentialRef === stdioConfig({ command, args, cwd: server.cwd });
  }
  return (server.transport === undefined || server.transport === 'http') && uuid.test(server.credentialRef) &&
    (server.authMode === 'token' || server.authMode === 'oauth') &&
    (server.clientId === undefined || (server.authMode === 'oauth' && typeof server.clientId === 'string')) &&
    serverUrl(server.url) === server.url;
}

function uniqueServerFields(servers: StoredMcpServer[]): boolean {
  const custom = servers.filter(server => !server.pluginId);
  const http = servers.filter(server => server.transport !== 'stdio');
  return new Set(custom.map(server => server.name.toLowerCase())).size === custom.length
    && new Set(http.map(server => server.credentialRef)).size === http.length;
}

function uniqueStrings(value: unknown, predicate: (item: string) => boolean): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string' && predicate(item))
    && new Set(value).size === value.length;
}

function validInstalledPackage(value: unknown, pluginId: string): boolean {
  if (!isRecord(value) || !safePath(value.directory) || value.directory.split('/').length !== 2 ||
    !value.directory.startsWith(pluginId + '/') ||
    (value.version !== undefined && typeof value.version !== 'string') ||
    typeof value.revision !== 'string') return false;
  try {
    packageSubpath(value.path);
    return value.kind === 'github'
      ? typeof value.repository === 'string' && repositoryPattern.test(value.repository) && commitPattern.test(value.revision)
      : value.kind === 'local' && localRevisionPattern.test(value.revision);
  } catch {
    return false;
  }
}

function validSettings(value: PluginSettings): boolean {
  const { plugins, servers, disabledPersonalSkills } = value;
  if (!Array.isArray(plugins) || !Array.isArray(servers) || !servers.every(validServer) ||
    new Set(servers.map(server => server.id)).size !== servers.length || !uniqueServerFields(servers) ||
    !uniqueStrings(disabledPersonalSkills, id => /^[0-9a-f]{64}$/.test(id))) return false;
  const ownership = new Map<string, string>();
  const ids = new Set<string>();
  for (const plugin of plugins) {
    if (!isRecord(plugin) || !validPluginId(plugin.id) || ids.has(plugin.id) ||
      typeof plugin.installationId !== 'string' || !uuid.test(plugin.installationId) ||
      typeof plugin.enabled !== 'boolean' ||
      !uniqueStrings(plugin.disabledSkills, safePath) ||
      !uniqueStrings(plugin.mcpServerIds, id => uuid.test(id)) ||
      (plugin.package !== undefined && !validInstalledPackage(plugin.package, plugin.id))) return false;
    ids.add(plugin.id);
    for (const id of plugin.mcpServerIds) {
      if (ownership.has(id)) return false;
      ownership.set(id, plugin.id);
    }
  }
  const components = new Set<string>();
  for (const server of servers) {
    if (server.pluginId !== ownership.get(server.id)) return false;
    ownership.delete(server.id);
    if (!server.pluginComponentId) continue;
    const key = server.pluginId + ':' + server.pluginComponentId;
    if (components.has(key)) return false;
    components.add(key);
  }
  return ownership.size === 0;
}

function credentialRefs(servers: StoredMcpServer[]) {
  return new Set(servers.filter(server => server.transport !== 'stdio').map(server => server.credentialRef));
}

export function credentialBinding(server: StoredHttpMcpServer) {
  return { id: server.credentialRef, serverId: server.id, url: server.url, authMode: server.authMode };
}

export class McpSettingsStore {
  private readonly filename: string;
  readonly credentials: McpCredentialStore<StoredMcpOAuthState>;

  constructor(directory: string) {
    this.filename = join(directory, 'mcp.json');
    this.credentials = new McpCredentialStore(directory);
  }

  async load(): Promise<Committed<StoredMcpServer[]> & { plugins: InstalledPlugin[] }> {
    const settings = await this.changeSettings(value => ({ value, write: false }), true);
    return { ...settings, value: settings.value.servers, plugins: settings.value.plugins };
  }

  loadPluginSettings(): Promise<Committed<PluginSettings>> {
    return this.changeSettings(value => ({ value, write: false }));
  }

  commitPluginChange<T>(update: (settings: PluginSettings) => T | Promise<T>, onCommit?: (value: T) => void): Promise<Committed<T>> {
    return this.changeSettings(async settings => ({ value: await update(settings), write: true }), true, onCommit);
  }

  async save(input: unknown, id: string | undefined, onCommit?: (server: StoredMcpServer) => void): Promise<Committed<StoredMcpServer>> {
    if (!isRecord(input)) throw new McpSettingsError('Invalid MCP service settings.');
    if (id !== undefined && Object.keys(input).length === 1 && 'token' in input) {
      const token = field(input.token, 'access token', 8192);
      if (!token) throw new McpSettingsError('Enter an access token for this MCP URL.');
      return this.changeSettings(async settings => {
        const index = settings.servers.findIndex(server => server.id === id);
        const previous = settings.servers[index];
        if (!previous) throw new McpSettingsError('MCP service not found.', 404);
        if (!previous.pluginId || previous.transport === 'stdio' || previous.authMode !== 'token') {
          throw new McpSettingsError('MCP service does not accept a plugin access token.');
        }
        const server = { ...previous, credentialRef: randomUUID(), connectRequested: true };
        await this.credentials.create({ ...credentialBinding(server), accessToken: token });
        settings.servers[index] = server;
        return { value: server, write: true };
      }, true, onCommit);
    }
    const name = field(input.name, 'service name', 80);
    if (!name) throw new McpSettingsError('Enter an MCP service name.');
    if (input.transport === 'stdio') return this.saveStdio(name, input, id, onCommit);
    if (input.transport !== undefined && input.transport !== 'http') throw new McpSettingsError('Invalid MCP transport.');
    const { authMode } = input;
    if (authMode !== 'token' && authMode !== 'oauth') throw new McpSettingsError('Choose an MCP authorization method.');
    const url = serverUrl(input.url);
    const token = field(input.token, 'access token', 8192);
    const clientId = field(input.clientId, 'OAuth Client ID', 1024);
    const secret = field(input.clientSecret, 'OAuth client secret', 8192);
    if ((authMode === 'token' && (clientId || secret)) || (authMode === 'oauth' && token) || (secret && !clientId)) {
      throw new McpSettingsError('The credential fields do not match the MCP authorization method.');
    }
    return this.change(async servers => {
      const index = id === undefined ? -1 : servers.findIndex(server => server.id === id);
      if (id !== undefined && index < 0) throw new McpSettingsError('MCP service not found.', 404);
      if (servers.some(server => server.id !== id && !server.pluginId && server.name.toLowerCase() === name.toLowerCase())) {
        throw new McpSettingsError('An MCP service with that name already exists.', 409);
      }
      const previous = servers[index];
      if (previous?.pluginId) throw new McpSettingsError('Official plugin settings cannot be edited.', 409);
      const sameConnection = previous?.transport !== 'stdio' && previous?.url === url && previous.authMode === authMode && previous.clientId === clientId;
      let current: StoredHttpMcpServer;
      if (previous?.transport !== 'stdio' && previous && sameConnection && !token && !secret) {
        current = { ...previous, name };
      } else {
        if (authMode === 'token' && !token) throw new McpSettingsError('Enter an access token for this MCP URL.');
        current = {
          id: previous?.id ?? randomUUID(), name, url, authMode, clientId,
          enabled: false, connectRequested: false, credentialRef: randomUUID(),
        };
        await this.credentials.create({ ...credentialBinding(current), accessToken: token, clientSecret: secret });
      }
      if (index < 0) servers.push(current);
      else servers[index] = current;
      return { value: current, write: true };
    }, true, onCommit);
  }

  private saveStdio(name: string, input: Record<string, unknown>, id: string | undefined,
    onCommit?: (server: StoredMcpServer) => void): Promise<Committed<StoredMcpServer>> {
    const command = stdioCommand(input.command);
    const args = stdioArgs(input.args);
    return this.change(servers => {
      const index = id === undefined ? -1 : servers.findIndex(server => server.id === id);
      if (id !== undefined && index < 0) throw new McpSettingsError('MCP service not found.', 404);
      const previous = servers[index];
      if (previous?.pluginId) throw new McpSettingsError('Official plugin settings cannot be edited.', 409);
      if (servers.some(server => server.id !== id && !server.pluginId && server.name.toLowerCase() === name.toLowerCase())) {
        throw new McpSettingsError('An MCP service with that name already exists.', 409);
      }
      const cwd = previous?.transport === 'stdio' ? previous.cwd : process.cwd();
      const credentialRef = stdioConfig({ command, args, cwd });
      const sameConnection = previous?.transport === 'stdio' && previous.credentialRef === credentialRef;
      const current: StoredStdioMcpServer = {
        transport: 'stdio', id: id ?? randomUUID(), name, command, args, cwd, credentialRef,
        enabled: sameConnection && previous.enabled, connectRequested: sameConnection && previous.connectRequested,
      };
      if (index < 0) servers.push(current);
      else servers[index] = current;
      return { value: current, write: true };
    }, true, onCommit);
  }

  setEnabled(id: string, enabled: boolean, onCommit?: (server: StoredMcpServer) => void): Promise<Committed<StoredMcpServer>> {
    return this.update(id, server => server.enabled === enabled && server.connectRequested === enabled
      ? server
      : { ...server, enabled, connectRequested: enabled }, onCommit);
  }

  remove(id: string, onCommit?: () => void): Promise<Committed<undefined>> {
    return this.changeSettings(settings => {
      const index = settings.servers.findIndex(server => server.id === id);
      if (index >= 0) {
        const [server] = settings.servers.splice(index, 1);
        const owner = settings.plugins.find(plugin => plugin.id === server.pluginId);
        if (owner) {
          owner.mcpServerIds = owner.mcpServerIds.filter(serverId => serverId !== id);
          if (!owner.package && owner.mcpServerIds.length === 0) {
            settings.plugins = settings.plugins.filter(plugin => plugin !== owner);
          }
        }
      }
      return { value: undefined, write: index >= 0 };
    }, true, onCommit);
  }

  private update(
    id: string,
    update: (server: StoredMcpServer) => StoredMcpServer,
    onCommit?: (server: StoredMcpServer) => void,
  ) {
    return this.change(servers => {
      const index = servers.findIndex(server => server.id === id);
      if (index < 0) throw new McpSettingsError('MCP service not found.', 404);
      const previous = servers[index];
      const value = update(previous);
      servers[index] = value;
      return { value, write: value !== previous };
    }, false, onCommit);
  }

  private async read(): Promise<{ settings: PluginSettings; migrate: boolean; previousRefs?: Set<string> }> {
    const content = await readCredentialFile(this.filename);
    if (content === undefined) return { settings: { servers: [], plugins: [], disabledPersonalSkills: [] }, migrate: false };
    try {
      const file = JSON.parse(content);
      if (file.version === 1 && Array.isArray(file.servers) && file.servers.every(validServer) &&
        new Set(file.servers.map((server: StoredMcpServer) => server.id)).size === file.servers.length &&
        uniqueServerFields(file.servers)) {
        const legacy = file.servers as StoredMcpServer[];
        const servers = legacy.filter(server => server.pluginId !== 'vercel').map(server =>
          server.transport !== 'stdio' && !server.pluginId && server.enabled && !server.connectRequested
            ? { ...server, enabled: false }
            : server);
        const plugins: InstalledPlugin[] = [];
        for (const server of servers) {
          if (!server.pluginId) continue;
          if (plugins.some(plugin => plugin.id === server.pluginId)) throw new Error('Duplicate legacy plugin.');
          plugins.push({
            id: server.pluginId, installationId: randomUUID(), enabled: server.enabled,
            disabledSkills: [], mcpServerIds: [server.id],
          });
        }
        return { settings: { servers, plugins, disabledPersonalSkills: [] }, migrate: true, previousRefs: credentialRefs(legacy) };
      }
      if (file.version === 2 && validSettings(file)) {
        const { servers, plugins, disabledPersonalSkills } = file;
        return { settings: { servers, plugins, disabledPersonalSkills }, migrate: false };
      }
    } catch {
      // Leave malformed settings in place for the owner to repair.
    }
    throw new Error('The local MCP settings file is invalid.');
  }

  private change<T>(
    update: (servers: StoredMcpServer[]) => Change<T> | Promise<Change<T>>,
    prune = false,
    onCommit?: (value: T) => void,
  ) {
    return this.changeSettings(settings => update(settings.servers), prune, onCommit);
  }

  private async changeSettings<T>(
    update: (settings: PluginSettings) => Change<T> | Promise<Change<T>>,
    prune = false,
    onCommit?: (value: T) => void,
  ): Promise<Committed<T>> {
    let committed: Committed<T> | undefined;
    try {
      return await withCredentialFileLock(this.filename, async () => {
        const { settings, migrate, previousRefs } = await this.read();
        const before = previousRefs ?? credentialRefs(settings.servers);
        let change: Change<T>;
        try {
          change = await update(settings);
          if (change.write || migrate) {
            if (!validSettings(settings)) throw new McpSettingsError('Invalid local plugin settings or service ownership.');
            await writeCredentialFile(this.filename, JSON.stringify({ version: 2, ...settings }) + '\n');
          }
        } catch (error) {
          if (prune) {
            try { await this.credentials.prune(before); }
            catch { console.error('Unable to clean up credentials after a failed MCP settings change.'); }
          }
          throw error;
        }
        committed = { value: change.value };
        onCommit?.(change.value);
        if (prune || migrate) {
          try {
            await this.credentials.prune(credentialRefs(settings.servers));
          } catch {
            committed.error = cleanupError;
          }
        }
        return committed;
      });
    } catch (error) {
      if (committed) return { value: committed.value, error: lockError };
      throw error;
    }
  }
}
