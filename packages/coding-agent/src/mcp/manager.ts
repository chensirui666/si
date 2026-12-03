import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { withCredentialFileLock } from '@agent-learning/credentials';
import {
  McpAbortError,
  McpClient,
  McpConnectionClosedError,
  McpSessionExpiredError,
  GITHUB_ISSUES_MCP_URL,
  GITHUB_MCP_CALLBACK,
  completeMcpSignIn,
  createMcpToolName,
  startMcpSignIn,
  validateMcpArguments,
  type CallToolResult,
  type McpClientMetadataDocuments,
  type McpOAuthState,
  type McpSignInOptions,
  type McpSignInRedirect,
  type OAuthChallenge,
  type Tool,
} from '@agent-learning/mcp';
import { abortable, durableOAuthState, interrupted, oauthCallback, temporaryOAuthStore } from './oauth.js';
import type { McpOAuthResult, McpOAuthStartView } from './oauth.js';
import { credentialBinding, McpSettingsError, McpSettingsStore, type StoredMcpServer, type StoredStdioMcpServer, type StoredHttpMcpServer } from './settings.js';
import { LocalMcpCatalog, LocalMcpRuntime, localTools } from './local.js';
import { authorizationRequired, connectTimeout, offlineConnectionError, retryDelays, transientConnectionError } from './connection.js';

export type { McpOAuthResult, McpOAuthStartView } from './oauth.js';

type McpStatus = 'not_connected' | 'connecting' | 'connected' | 'connection_failed'
  | 'authorization_required' | 'authorizing' | 'disconnected' | 'recovering' | 'disabled';

type ConnectionReason = 'enable' | 'restore' | 'recover' | 'authorized';

export type McpServerView = {
  id: string;
  name: string;
  enabled: boolean;
  pluginId?: string;
  pluginEnabled?: boolean;
  hasCredential: boolean;
  status: McpStatus;
  tools: { name: string; description?: string }[];
  error?: string;
  attemptId?: string;
  authorizationResults?: McpOAuthResult[];
} & ({ transport: 'http'; url: string; authMode: StoredHttpMcpServer['authMode']; clientId?: string }
  | { transport: 'stdio'; command: string; args: string[]; cwd: string });

export interface McpToolBinding {
  name: string;
  serverId: string;
  credentialRef: string;
  revision: number;
  tool: Tool;
}

export interface McpToolIdentity {
  serverId: string;
  credentialRef: string;
  remoteToolName: string;
}

export interface McpToolCatalog {
  serverId: string;
  credentialRef: string;
  remoteToolNames: readonly string[];
}

interface Connection {
  client: McpClient;
  calls: number;
  closed?: boolean;
  closing?: Promise<void>;
  refreshPending?: boolean;
  refreshing?: boolean;
}

interface OAuthAttempt {
  id: string;
  controller: AbortController;
  timer: NodeJS.Timeout;
  preparation?: Promise<McpOAuthStartView>;
  redirect?: McpSignInRedirect;
  options?: McpSignInOptions;
  claimed?: boolean;
}

interface Runtime {
  config: StoredMcpServer;
  pluginEnabled?: boolean;
  revision: number;
  status: McpStatus;
  hasCredential: boolean;
  error?: string;
  instructions?: string;
  tools: Map<string, { tool: Tool; lifetime: symbol }>;
  connections: Set<Connection>;
  client?: Connection;
  connecting?: { controller: AbortController; pending: Promise<void> };
  cleanup?: Promise<void>;
  challenge?: OAuthChallenge;
  oauth?: OAuthAttempt;
  authorizationResults?: (McpOAuthResult & { expiresAt: number })[];
}

const unavailable = () => Object.assign(new Error('MCP 工具当前不可用，请检查服务连接与权限。'), { code: 'mcp_unavailable' });
const authorizationFailed = 'MCP authorization failed or expired. Start authorization again.';
const oauthResultLimit = 8;
const oauthResultLifetime = 600_000;
const cleanupFailed = 'The previous MCP connection could not be closed.';
const rejectedToken = 'The MCP service rejected its access token.';
const catalogRefreshFailed = 'Unable to refresh the MCP tool list.';
const catalogStorageFailed = 'Unable to update saved MCP tool selections.';

export class McpManager {
  private readonly settings: McpSettingsStore;
  private readonly localCatalog: LocalMcpCatalog;
  private readonly local: LocalMcpRuntime;
  private readonly bindingOwners = new WeakMap<McpToolBinding, object>();
  private readonly runtimes = new Map<string, Runtime>();
  private readonly toolNameOwners = new Map<string, string>();
  private readonly bindingLifetimes = new WeakMap<McpToolBinding, symbol>();
  private readonly listeners = new Set<() => void>();
  private readonly catalogListeners = new Set<(catalog: McpToolCatalog) => void>();
  private mutations: Promise<unknown> = Promise.resolve();
  private closed = false;
  private loadError?: McpSettingsError;

  constructor(
    private readonly directory: string,
    private readonly clientMetadataDocuments?: McpClientMetadataDocuments,
  ) {
    this.settings = new McpSettingsStore(directory);
    this.localCatalog = new LocalMcpCatalog(directory);
    this.local = new LocalMcpRuntime(this.localCatalog);
  }

  async start(): Promise<void> {
    try {
      const { value, plugins, error } = await this.settings.load();
      await this.localCatalog.load();
      void this.localCatalog.prune(new Set(value.filter(config => config.transport === 'stdio').map(config => config.id)))
        .catch(() => console.error('Unable to prune the local MCP tool cache.'));
      await this.applyServices(value, plugins ?? [], error);
    } catch {
      this.loadError = new McpSettingsError('Unable to load local MCP settings. Check the configuration file.', 500);
    }
  }

  async close(): Promise<void> {
    const cleanup = await this.mutate(() => {
      this.closed = true;
      this.listeners.clear();
      this.catalogListeners.clear();
      return [...this.runtimes.values()].map(runtime => this.retire(runtime));
    });
    await Promise.allSettled([...cleanup, this.local.close()]);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  subscribeToolCatalog(listener: (catalog: McpToolCatalog) => void): () => void {
    this.catalogListeners.add(listener);
    return () => { this.catalogListeners.delete(listener); };
  }

  listServers(): McpServerView[] {
    if (this.loadError) throw this.loadError;
    return [...this.runtimes.values()].map(runtime => this.view(runtime));
  }

  registeredToolReferences(): Pick<McpToolIdentity, 'serverId' | 'credentialRef'>[] | undefined {
    if (this.loadError) return;
    return [...this.runtimes.values()].map(({ config }) => ({ serverId: config.id, credentialRef: config.credentialRef }));
  }

  listDiscoveryServers(): { id: string; name: string; instructions?: string }[] {
    return [...this.runtimes.values()].flatMap(runtime => this.active(runtime)
      ? [{ id: runtime.config.id, name: runtime.config.name, ...(runtime.instructions && { instructions: runtime.instructions }) }]
      : []);
  }

  async waitForToolDiscovery(signal: AbortSignal, targets?: readonly string[]): Promise<void> {
    if (signal.aborted) throw interrupted();
    const selected = targets && new Set(targets.map(target => target.trim().toLowerCase()));
    const pending: Promise<void>[] = [];
    for (const runtime of this.runtimes.values()) {
      const { config } = runtime;
      if (!this.active(runtime) || config.transport === 'stdio' ||
        (selected && !selected.has(config.id) && !selected.has(config.name.toLowerCase()))) continue;
      if (runtime.status === 'disconnected') this.connect(runtime, 'recover');
      if (runtime.connecting) pending.push(runtime.connecting.pending);
    }
    if (pending.length) await abortable(Promise.allSettled(pending), signal);
  }

  refreshPluginServices(): Promise<void> {
    return this.mutatePluginServices(() => Promise.resolve());
  }

  mutatePluginServices<T>(operation: () => Promise<T>): Promise<T> {
    return this.mutate(async () => {
      this.checkOpen();
      const result = await operation();
      const { value, plugins, error } = await this.settings.load();
      await this.applyServices(value, plugins, error);
      return result;
    });
  }

  syncPluginServices(servers: readonly StoredMcpServer[], plugins: readonly { id: string; enabled: boolean }[]): Promise<void> {
    return this.mutate(() => {
      this.checkOpen();
      return this.applyServices(servers, plugins);
    });
  }

  private async applyServices(
    servers: readonly StoredMcpServer[], plugins: readonly { id: string; enabled: boolean }[], error?: string,
  ): Promise<void> {
    const ids = new Set(servers.map(server => server.id));
    const enabledPlugins = new Map(plugins.map(plugin => [plugin.id, plugin.enabled]));
    for (const [id, runtime] of this.runtimes) {
      if (ids.has(id)) continue;
      this.runtimes.delete(id);
      this.retire(runtime);
      if (runtime.config.transport === 'stdio') this.removeLocalCatalog(id, runtime.config.credentialRef);
      this.clearCatalog(runtime.config);
    }
    const local: Runtime[] = [];
    const remote: Runtime[] = [];
    for (const config of servers) {
      if (this.closed) return;
      const pluginEnabled = config.pluginId ? enabledPlugins.get(config.pluginId) : undefined;
      let runtime = this.runtimes.get(config.id);
      if (runtime) {
        const previous = runtime.config;
        if (isDeepStrictEqual(previous, config) && runtime.pluginEnabled === pluginEnabled) continue;
        const replaced = previous.credentialRef !== config.credentialRef || previous.pluginId !== config.pluginId ||
          previous.transport !== 'stdio' && config.transport !== 'stdio' &&
          (previous.url !== config.url || previous.authMode !== config.authMode || previous.clientId !== config.clientId);
        const availabilityChanged = previous.enabled !== config.enabled || runtime.pluginEnabled !== pluginEnabled;
        runtime.config = config;
        runtime.pluginEnabled = pluginEnabled;
        if (!replaced && !availabilityChanged) continue;
        this.retire(runtime);
        if (replaced) {
          if (previous.transport === 'stdio') this.removeLocalCatalog(previous.id, previous.credentialRef);
          this.clearCatalog(previous);
        }
      } else {
        runtime = this.register(config);
        runtime.pluginEnabled = pluginEnabled;
      }
      runtime.status = this.active(runtime) ? 'not_connected' : 'disabled';
      if (config.transport === 'stdio') {
        const cached = this.localCatalog.get(config);
        if (this.active(runtime) && cached) {
          runtime.tools = localTools(cached.tools);
          runtime.instructions = cached.instructions;
          runtime.status = 'connected';
        } else if (this.active(runtime)) {
          local.push(runtime);
        }
      } else {
        remote.push(runtime);
      }
      runtime.error ??= error;
    }
    await Promise.all(remote.map(async runtime => {
      await this.readCredential(runtime);
      if (!this.closed && this.active(runtime)) this.connect(runtime, 'restore');
    }));
    this.changed();
    void (async () => {
      for (const runtime of local) {
        if (this.current(runtime, runtime.revision) && !runtime.connecting) await this.prepareLocal(runtime, true);
      }
    })();
  }

  async probePluginStdio(config: StoredStdioMcpServer, signal: AbortSignal): Promise<void> {
    this.checkOpen();
    const prepared = await this.local.probe(config, signal);
    signal.throwIfAborted();
    await this.localCatalog.set(config, prepared.tools, prepared.instructions);
  }

  saveServer(input: unknown, id?: string, autoEnable = false): Promise<McpServerView> {
    return this.saveService(input, id, autoEnable, false);
  }

  setServerToken(id: string, input: unknown): Promise<McpServerView> {
    return this.saveService(input, id, true, true);
  }

  private saveService(input: unknown, id?: string, autoEnable = false, updateToken = false): Promise<McpServerView> {
    return this.mutate(async () => {
      this.checkOpen();
      if (id) {
        const existing = this.runtime(id);
        if (updateToken) {
          this.checkPluginEnabled(existing);
          if (existing.config.transport === 'stdio' || existing.config.authMode !== 'token' ||
              !input || typeof input !== 'object' || Object.keys(input).length !== 1 || !('token' in input) ||
              typeof input.token !== 'string' || !input.token.trim()) {
            throw new McpSettingsError('Enter an access token for this MCP service.');
          }
          if (!existing.config.pluginId) input = { ...existing.config, token: input.token };
        } else if (existing.config.pluginId) {
          throw new McpSettingsError('Plugin MCP settings are managed by the owning plugin.', 409);
        }
      }
      let runtime: Runtime | undefined;
      const { error } = await this.settings.save(input, id, config => {
        runtime = this.runtimes.get(config.id);
        if (!runtime) {
          runtime = this.register(config);
        } else {
          const replaced = runtime.config.credentialRef !== config.credentialRef;
          if (replaced) {
            const previous = runtime.config;
            runtime.config = config;
            this.retire(runtime);
            if (previous.transport === 'stdio') this.removeLocalCatalog(previous.id, previous.credentialRef);
            runtime.status = config.enabled ? 'not_connected' : 'disabled';
            runtime.hasCredential = config.transport !== 'stdio' && config.authMode === 'token';
            runtime.error = this.clearCatalog(previous);
          } else {
            runtime.config = { ...runtime.config, name: config.name };
          }
        }
        this.changed();
      });
      if (!runtime) throw new Error('The MCP service could not be registered.');
      if (error) runtime.error = error;
      this.changed();
      if (updateToken && runtime.config.enabled && !runtime.client && !runtime.connecting) this.connect(runtime, 'enable');
      return autoEnable && !runtime.config.enabled ? this.enable(runtime) : this.view(runtime);
    });
  }

  connectServer(id: string): Promise<McpServerView> {
    return this.setEnabled(id, true);
  }

  reconnectServer(id: string): Promise<McpServerView> {
    return this.mutate(async () => {
      const runtime = this.runtime(id);
      this.checkPluginEnabled(runtime);
      if (!runtime.config.enabled) return this.enable(runtime);
      if (runtime.config.transport === 'stdio') {
        if (!runtime.connecting) {
          this.retire(runtime);
          this.prepareLocal(runtime, false);
        }
        return this.view(runtime);
      }
      if (!runtime.connecting && !runtime.oauth && runtime.status !== 'authorization_required') {
        this.retire(runtime);
        this.connect(runtime, 'enable');
      }
      return this.view(runtime);
    });
  }

  setEnabled(id: string, enabled: boolean): Promise<McpServerView> {
    return this.mutate(async () => {
      const runtime = this.runtime(id);
      this.checkPluginEnabled(runtime);
      if (runtime.config.enabled === enabled &&
          (runtime.config.transport !== 'stdio' || enabled || !runtime.connecting)) return this.view(runtime);
      if (enabled) return this.enable(runtime);
      await this.disable(runtime, 'disabled');
      return this.view(runtime);
    });
  }

  private async enable(runtime: Runtime): Promise<McpServerView> {
    if (runtime.config.transport === 'stdio') {
      this.prepareLocal(runtime, false);
      return this.view(runtime);
    }
    const { error } = await this.settings.setEnabled(runtime.config.id, true, config => {
      runtime.config = config;
      this.connect(runtime, 'enable');
    });
    if (error) {
      runtime.error = error;
      this.changed();
    }
    return this.view(runtime);
  }

  private async disable(runtime: Runtime, status: McpStatus, failure?: string, automatic = false): Promise<void> {
    const publish = (config: StoredMcpServer, error = failure) => {
      runtime.config = config;
      this.retire(runtime);
      runtime.status = status;
      runtime.error = error;
      this.changed();
    };
    try {
      const { error } = await this.settings.setEnabled(runtime.config.id, false, config => publish(config));
      if (error) {
        runtime.error = error;
        this.changed();
      }
    } catch (error) {
      if (!automatic) throw error;
      publish({ ...runtime.config, enabled: false, connectRequested: false },
        'The MCP connection stopped, but the local settings could not be updated.');
    }
  }

  async removeServer(id: string): Promise<{ removed: true; error?: string }> {
    const { error, cleanup } = await this.mutate(async () => {
      this.checkOpen();
      const existing = this.runtimes.get(id);
      if (existing?.config.pluginId && existing.pluginEnabled !== undefined) {
        throw new McpSettingsError('Remove the plugin to remove its services.', 409);
      }
      let cleanup: Promise<void> | undefined;
      let catalogError: string | undefined;
      let local = false;
      const { error } = await this.settings.remove(id, () => {
        const runtime = this.runtimes.get(id);
        if (runtime) {
          this.runtimes.delete(id);
          cleanup = this.retire(runtime);
          local = runtime.config.transport === 'stdio';
          if (local) this.removeLocalCatalog(id);
          catalogError = this.clearCatalog(runtime.config);
          this.changed();
        }
      });
      if (local) {
        void cleanup?.catch(() => console.error(cleanupFailed));
        return { error: error ?? catalogError };
      }
      return { error: error ?? catalogError, cleanup };
    });
    try {
      await cleanup;
      return { removed: true, error };
    } catch {
      return { removed: true, error: error ?? cleanupFailed };
    }
  }

  listToolsForAgent(owner?: object): McpToolBinding[] {
    const bindings: McpToolBinding[] = [];
    for (const runtime of this.runtimes.values()) {
      const config = runtime.config;
      if (!this.active(runtime) || runtime.status !== 'connected' ||
        owner && config.transport === 'stdio' && !this.local.canUse(owner)) continue;
      const tools = owner && config.transport === 'stdio' ? this.local.tools(owner, config) ?? runtime.tools : runtime.tools;
      for (const { tool, lifetime } of tools.values()) {
        const name = this.toolName(config, tool.name);
        const binding = {
          name, tool, serverId: config.id, credentialRef: config.credentialRef, revision: runtime.revision,
        };
        this.bindingLifetimes.set(binding, lifetime);
        if (owner && config.transport === 'stdio') this.bindingOwners.set(binding, owner);
        bindings.push(binding);
      }
    }
    return bindings;
  }

  isCurrentTool(binding: McpToolBinding): boolean {
    const runtime = this.runtimes.get(binding.serverId);
    const lifetime = this.bindingLifetimes.get(binding);
    if (!runtime || lifetime === undefined || !this.current(runtime, binding.revision)
      || runtime.config.credentialRef !== binding.credentialRef) return false;
    const owner = this.bindingOwners.get(binding);
    if (owner && !this.local.canUse(owner)) return false;
    const tools = owner && runtime.config.transport === 'stdio' ? this.local.tools(owner, runtime.config) ?? runtime.tools : runtime.tools;
    return tools.get(binding.tool.name)?.lifetime === lifetime;
  }

  private toolName(config: StoredMcpServer, remoteName: string): string {
    const owner = JSON.stringify([config.id, remoteName]);
    const taken = (name: string) => {
      const current = this.toolNameOwners.get(name);
      return current !== undefined && current !== owner;
    };
    const preferred = createMcpToolName(config.name, remoteName, taken);
    let name = preferred;
    for (let serial = 2; taken(name); serial++) {
      const suffix = `_${serial}`;
      name = preferred.slice(0, 64 - suffix.length) + suffix;
    }
    this.toolNameOwners.set(name, owner);
    return name;
  }

  async callTool(
    binding: McpToolBinding,
    parameters: Record<string, unknown>,
    signal: AbortSignal,
    checkPermission: () => void,
  ): Promise<CallToolResult> {
    const runtime = this.runtimes.get(binding.serverId);
    if (!runtime) throw unavailable();
    const check = () => {
      if (signal.aborted) throw interrupted();
      checkPermission();
      if (!this.isCurrentTool(binding)) throw unavailable();
    };
    check();
    if (runtime.config.transport === 'stdio') {
      const owner = this.bindingOwners.get(binding);
      if (!owner) throw unavailable();
      return this.local.call(owner, runtime.config, binding.tool.name, parameters, signal, check, runtime.tools);
    }
    for (let attempt = 0; ; attempt++) {
      if (runtime.status === 'disconnected') this.connect(runtime, 'recover');
      if (runtime.connecting) await abortable(runtime.connecting.pending, signal);
      check();
      const connection = runtime.client;
      if (!connection || runtime.status !== 'connected') throw unavailable();
      connection.calls++;
      try {
        return await connection.client.callTool(binding.tool.name, parameters, {
          signal,
          beforeSend: () => {
            check();
            const latest = runtime.tools.get(binding.tool.name)?.tool;
            if (runtime.client !== connection || !latest) throw unavailable();
            if (!validateMcpArguments(latest.inputSchema, parameters)) {
              throw new Error('MCP 工具参数不符合当前工具定义。');
            }
          },
        });
      } catch (error) {
        if (authorizationRequired(error)) {
          await this.mutate(async () => {
            if (!this.current(runtime, binding.revision) || runtime.client !== connection) return;
            const oauth = runtime.config.transport !== 'stdio' && runtime.config.authMode === 'oauth';
            if (oauth) await this.readCredential(runtime);
            const challenge = runtime.challenge;
            this.retire(runtime);
            runtime.challenge = challenge;
            this.setStatus(runtime, 'authorization_required', oauth ? undefined : rejectedToken);
          });
        }
        if (error instanceof McpAbortError && signal.aborted) throw interrupted();
        if (!(error instanceof McpSessionExpiredError)) throw error;
        if (this.current(runtime, binding.revision)) this.recover(runtime, connection);
        if (attempt > 0) throw new Error('MCP 会话已过期，请重新连接后再试。');
        check();
      } finally {
        connection.calls--;
        if (connection.calls === 0 && runtime.client !== connection) {
          void this.closeConnection(runtime, connection).catch(() => {});
        }
      }
    }
  }

  async startOAuth(id: string, callbackBase: string): Promise<McpOAuthStartView> {
    const { pending } = await this.mutate(() => {
      const runtime = this.enabledRuntime(id);
      if (runtime.oauth?.preparation) return { pending: runtime.oauth.preparation };
      if (runtime.status !== 'authorization_required' || (runtime.config.transport === 'stdio' || runtime.config.authMode !== 'oauth')) {
        throw new McpSettingsError('This MCP service is not waiting for authorization.', 409);
      }
      const controller = new AbortController();
      const attemptId = randomUUID();
      const timer = setTimeout(() => { void this.failOAuth(runtime, attempt, 'expired').catch(() => {}); }, 300_000);
      timer.unref();
      const attempt: OAuthAttempt = { id: attemptId, controller, timer };
      runtime.oauth = attempt;
      runtime.status = 'authorizing';
      runtime.error = undefined;
      this.changed();
      attempt.preparation = this.prepareOAuth(runtime, attempt, callbackBase);
      return { pending: attempt.preparation };
    });
    return pending;
  }

  async cancelOAuth(id: string, attemptId: string): Promise<void> {
    await this.mutate(async () => {
      const runtime = this.runtimes.get(id);
      if (runtime?.oauth?.id !== attemptId) return;
      this.finishOAuthAttempt(runtime, 'cancelled');
      this.setStatus(runtime, 'authorization_required');
    });
  }

  async finishOAuth(path: string, params: URLSearchParams): Promise<boolean> {
    if (this.closed) return false;
    const pending = await this.mutate(async () => {
      const state = params.get('state');
      if (!state) return;
      for (const runtime of this.runtimes.values()) {
        const attempt = runtime.oauth;
        if (!attempt?.redirect || !attempt.options || attempt.redirect.state !== state || attempt.claimed) continue;
        const response = oauthCallback(attempt.redirect, await attempt.options.store.load(), path, params);
        if (response === undefined) return;
        if (response === 'denied') {
          this.finishOAuthAttempt(runtime, 'denied');
          this.setStatus(runtime, 'authorization_required', 'MCP authorization was declined.');
          return;
        }
        attempt.claimed = true;
        return { runtime, attempt, options: attempt.options, authorization: attempt.redirect, response };
      }
    });
    if (!pending) return false;
    const { runtime, attempt, options } = pending;
    try {
      await completeMcpSignIn({ ...options, authorization: pending.authorization, response: pending.response });
      return await this.mutate(async () => {
        if (runtime.oauth !== attempt || this.closed) return false;
        const state = await options.store.load();
        if (!state?.tokens?.access_token) throw new Error('MCP OAuth did not return an access token.');
        if (runtime.config.transport === 'stdio') return false;
        await this.writeOAuth(runtime.config, state, options.redirectUrl);
        this.finishOAuthAttempt(runtime, 'succeeded');
        runtime.hasCredential = true;
        this.connect(runtime, 'authorized');
        return true;
      });
    } catch {
      await this.failOAuth(runtime, attempt);
      return false;
    }
  }

  private async prepareOAuth(runtime: Runtime, attempt: OAuthAttempt, callbackBase: string): Promise<McpOAuthStartView> {
    try {
      const config = runtime.config;
      if (config.transport === 'stdio') throw new McpSettingsError('Local MCP services do not use OAuth.', 409);
      const credential = await this.settings.credentials.load(credentialBinding(config));
      const base = new URL(callbackBase);
      base.pathname = `${base.pathname}/${config.id}`;
      if (this.isGitHubIssues(config)) {
        if (new URL(callbackBase).href !== GITHUB_MCP_CALLBACK) {
          throw new McpSettingsError('GitHub sign-in requires SI at http://127.0.0.1:3000.', 409);
        }
        if (!process.env.SI_GITHUB_MCP_CLIENT_ID?.trim() || !process.env.SI_GITHUB_MCP_CLIENT_SECRET?.trim()) {
          throw new McpSettingsError('Configure the SI MCP GitHub App client ID and secret before signing in.', 409);
        }
      }
      const durable = this.oauthOptions(config, credential.clientSecret, base.href);
      const options = {
        ...durable,
        store: temporaryOAuthStore(durable.store, credential.state),
        challenge: runtime.challenge,
        signal: attempt.controller.signal,
      };
      const result = await startMcpSignIn(options);
      return await this.mutate(async () => {
        if (runtime.oauth !== attempt || this.closed) throw new McpSettingsError('MCP authorization was cancelled.', 409);
        const state = options.store.load();
        if (result.kind === 'authorized' && !state?.tokens?.access_token) throw new Error('MCP OAuth did not return an access token.');
        if (state) await this.writeOAuth(config, state, options.redirectUrl);
        if (result.kind === 'authorized') {
          this.finishOAuthAttempt(runtime, 'succeeded');
          runtime.hasCredential = true;
          this.connect(runtime, 'authorized');
          return { attemptId: attempt.id };
        }
        attempt.redirect = result;
        attempt.options = options;
        return { attemptId: attempt.id, authorizationUrl: result.authorizationUrl };
      });
    } catch (error) {
      const cancelled = attempt.controller.signal.aborted;
      await this.failOAuth(runtime, attempt);
      if (error instanceof McpSettingsError) throw error;
      if (cancelled) throw new McpSettingsError('MCP authorization was cancelled.', 409);
      throw new McpSettingsError(authorizationFailed, 502);
    }
  }

  private failOAuth(runtime: Runtime, attempt: OAuthAttempt, status: 'failed' | 'expired' = 'failed'): Promise<void> {
    return this.mutate(async () => {
      if (runtime.oauth !== attempt) return;
      this.finishOAuthAttempt(runtime, status);
      this.setStatus(runtime, 'authorization_required', authorizationFailed);
    });
  }

  private finishOAuthAttempt(runtime: Runtime, status: McpOAuthResult['status']): void {
    const attempt = runtime.oauth;
    if (!attempt) return;
    const result = { attemptId: attempt.id, status, expiresAt: Date.now() + oauthResultLifetime };
    runtime.authorizationResults = [...(runtime.authorizationResults ?? []), result].slice(-oauthResultLimit);
    runtime.oauth = undefined;
    clearTimeout(attempt.timer);
    attempt.controller.abort();
  }

  private oauthOptions(config: StoredHttpMcpServer, clientSecret?: string, redirectUrl?: string): McpSignInOptions {
    const githubApp = this.isGitHubIssues(config);
    const suffix = `/${config.id}`;
    const callback = githubApp ? GITHUB_MCP_CALLBACK : redirectUrl ?? `http://127.0.0.1/api/mcp/oauth/callback${suffix}`;
    const documentCallback = new URL(callback);
    // Preserve the callback registered by existing clients. Public documents advertise the shared path.
    if (documentCallback.pathname.endsWith(suffix)) {
      documentCallback.pathname = documentCallback.pathname.slice(0, -suffix.length);
    }
    return {
      serverUrl: config.url,
      clientName: 'SI',
      redirectUrl: callback,
      clientMetadataDocuments: this.clientMetadataDocuments,
      clientMetadataRedirectUrl: documentCallback.href,
      ...(githubApp && { githubApp: true }),
      settings: githubApp ? {
        clientId: process.env.SI_GITHUB_MCP_CLIENT_ID?.trim(),
        clientSecret: process.env.SI_GITHUB_MCP_CLIENT_SECRET?.trim(),
      } : { clientId: config.clientId, clientSecret },
      store: {
        load: async () => (await this.settings.credentials.load(credentialBinding(config))).state,
        save: state => this.writeOAuth(config, state, redirectUrl),
        withRefreshLock: operation => withCredentialFileLock(join(this.directory, `mcp-refresh-${config.credentialRef}`), operation),
      },
    };
  }

  private isGitHubIssues(config: StoredHttpMcpServer): boolean {
    return config.pluginId === 'github' && config.url === GITHUB_ISSUES_MCP_URL && config.authMode === 'oauth';
  }

  private async writeOAuth(config: StoredHttpMcpServer, state: McpOAuthState, redirectUrl?: string): Promise<void> {
    await this.settings.credentials.updateOAuth(credentialBinding(config), { ...durableOAuthState(state), redirectUrl });
  }

  private recover(runtime: Runtime, connection: Connection): void {
    if (runtime.client !== connection) return;
    runtime.client = undefined;
    if (connection.closed || connection.calls === 0) {
      void this.closeConnection(runtime, connection).catch(() => {});
    }
    this.setStatus(runtime, 'disconnected', 'The MCP connection was interrupted.');
  }

  private connect(runtime: Runtime, reason: ConnectionReason): void {
    if (runtime.connecting || !this.active(runtime)) return;
    const revision = runtime.revision;
    const controller = new AbortController();
    runtime.status = reason === 'recover' ? 'recovering' : 'connecting';
    runtime.error = undefined;
    const pending = this.open(runtime, revision, controller.signal).finally(() => {
      if (runtime.connecting?.pending === pending) runtime.connecting = undefined;
    });
    runtime.connecting = { controller, pending };
    this.changed();
  }

  private async open(runtime: Runtime, revision: number, signal: AbortSignal): Promise<void> {
    const config = runtime.config;
    if (config.transport === 'stdio') return;
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(connectTimeout)]);
    for (let attempt = 0; ; attempt++) {
      let connection: Connection | undefined;
      let failure = cleanupFailed;
      try {
        await abortable(runtime.cleanup ?? Promise.resolve(), deadline);
        failure = 'The MCP credential is missing or invalid. Edit the service to update it.';
        const credential = await abortable(this.settings.credentials.load(credentialBinding(config)), deadline);
        deadline.throwIfAborted();
        if (config.authMode === 'token' && !credential.accessToken) {
          this.setStatus(runtime, 'authorization_required', 'Enter an access token to connect this MCP service.');
          return;
        }
        failure = 'Unable to complete the MCP handshake. Check the service URL and connection.';
        runtime.hasCredential = Boolean(credential.accessToken || credential.state?.tokens?.access_token);
        const oauth = config.authMode === 'oauth'
          ? this.oauthOptions(config, credential.clientSecret, credential.state?.redirectUrl)
          : undefined;
        const client = new McpClient({
          url: config.url, token: credential.accessToken, oauth,
          onChallenge: challenge => {
            if (this.current(runtime, revision) && (!deadline.aborted && runtime.connecting?.controller.signal === signal
                || runtime.client?.client === client)) {
              runtime.challenge = challenge;
            }
          },
        });
        const opened: Connection = { client, calls: 0 };
        connection = opened;
        runtime.connections.add(opened);
        client.onToolsChanged(() => this.requestToolRefresh(runtime, opened));
        client.onClose(() => {
          opened.closed = true;
          if (this.current(runtime, revision)) this.recover(runtime, opened);
        });
        await abortable(client.connect(), deadline);
        failure = 'The MCP service connected, but its tools could not be discovered.';
        const tools = await abortable(client.listTools(), deadline);
        deadline.throwIfAborted();
        if (opened.closed) throw new McpConnectionClosedError();
        failure = catalogStorageFailed;
        this.installCatalog(runtime, tools);
        runtime.connecting = undefined;
        runtime.client = opened;
        runtime.instructions = client.instructions;
        runtime.status = 'connected';
        this.changed();
        if (opened.refreshPending) this.requestToolRefresh(runtime, opened);
        return;
      } catch (error) {
        if (connection) await abortable(this.closeConnection(runtime, connection), deadline).catch(() => {});
        if (signal.aborted || !this.current(runtime, revision)) return;
        const offline = offlineConnectionError(error);
        const transient = deadline.aborted || transientConnectionError(error);
        const delay = retryDelays[attempt];
        if (delay !== undefined && !deadline.aborted && !offline && transient && !authorizationRequired(error)) {
          try { await sleep(delay, undefined, { ref: false, signal: deadline }); }
          catch { if (signal.aborted) return; }
          if (!deadline.aborted) continue;
        }
        await this.mutate(async () => {
          if (!this.current(runtime, revision)) return;
          if (authorizationRequired(error)) {
            if (config.authMode === 'oauth') await this.readCredential(runtime);
            runtime.tools.clear();
            this.setStatus(runtime, 'authorization_required', config.authMode === 'token' ? rejectedToken : undefined);
          } else {
            const status = offline || transient || deadline.aborted ? 'disconnected' : 'connection_failed';
            if (status === 'connection_failed') runtime.tools.clear();
            this.setStatus(runtime, status, offline ? 'The network is unavailable.' : failure);
          }
        });
        return;
      }
    }
  }

  private requestToolRefresh(runtime: Runtime, connection: Connection): void {
    connection.refreshPending = true;
    if (runtime.client !== connection || connection.refreshing) return;
    connection.refreshing = true;
    void this.refreshTools(runtime, connection);
  }

  private async refreshTools(runtime: Runtime, connection: Connection): Promise<void> {
    try {
      while (runtime.client === connection && connection.refreshPending) {
        connection.refreshPending = false;
        try {
          const tools = await connection.client.listTools();
          if (runtime.client !== connection) return;
          this.installCatalog(runtime, tools);
          if (runtime.error === catalogRefreshFailed) runtime.error = undefined;
        } catch {
          if (runtime.client !== connection) return;
          runtime.error = catalogRefreshFailed;
        }
        this.changed();
      }
    } finally {
      connection.refreshing = false;
    }
  }

  private installCatalog(runtime: Runtime, tools: Tool[]): void {
    this.publishCatalog(runtime.config, tools);
    runtime.tools = new Map(tools.map(tool => [
      tool.name, { tool, lifetime: runtime.tools.get(tool.name)?.lifetime ?? Symbol() },
    ]));
  }

  private publishCatalog(config: StoredMcpServer, tools: Tool[]): void {
    const catalog: McpToolCatalog = {
      serverId: config.id, credentialRef: config.credentialRef, remoteToolNames: tools.map(tool => tool.name),
    };
    for (const listener of this.catalogListeners) listener(catalog);
  }

  private clearCatalog(config: StoredMcpServer): string | undefined {
    try { this.publishCatalog(config, []); }
    catch { return catalogStorageFailed; }
  }

  private retire(runtime: Runtime): Promise<void> {
    runtime.revision++;
    runtime.tools.clear();
    runtime.instructions = undefined;
    runtime.error = undefined;
    runtime.challenge = undefined;
    this.finishOAuthAttempt(runtime, 'cancelled');
    const connecting = runtime.connecting;
    runtime.connecting = undefined;
    connecting?.controller.abort();
    runtime.client = undefined;
    const cleanup = Promise.all([
      this.local.closeServer(runtime.config.id),
      runtime.cleanup,
      connecting?.pending,
      ...[...runtime.connections].map(connection => this.closeConnection(runtime, connection)),
    ]).then(() => {});
    runtime.cleanup = cleanup;
    void cleanup.catch(() => {
      if (runtime.cleanup !== cleanup || !this.runtimes.has(runtime.config.id) || this.closed) return;
      runtime.error = cleanupFailed;
      this.changed();
    });
    return cleanup;
  }

  private closeConnection(runtime: Runtime, connection: Connection): Promise<void> {
    connection.closing ??= connection.client.close().then(() => { runtime.connections.delete(connection); });
    return connection.closing;
  }

  private async readCredential(runtime: Runtime): Promise<void> {
    if (runtime.config.transport === 'stdio') return;
    try {
      const credential = await this.settings.credentials.load(credentialBinding(runtime.config));
      runtime.hasCredential = Boolean(credential.accessToken || credential.state?.tokens?.access_token);
    } catch {
      runtime.hasCredential = false;
      runtime.error = 'The MCP credential is missing or invalid. Edit the service to update it.';
    }
  }

  private register(config: StoredMcpServer): Runtime {
    const runtime: Runtime = {
      config, revision: 0, hasCredential: config.transport !== 'stdio' && config.authMode === 'token', tools: new Map(), connections: new Set(),
      status: config.enabled ? 'not_connected' : 'disabled',
    };
    this.runtimes.set(config.id, runtime);
    return runtime;
  }

  private current(runtime: Runtime, revision: number): boolean {
    return !this.closed && this.runtimes.get(runtime.config.id) === runtime && this.active(runtime)
      && runtime.revision === revision;
  }

  private active(runtime: Runtime): boolean {
    return runtime.config.enabled && runtime.pluginEnabled !== false;
  }

  private setStatus(runtime: Runtime, status: McpStatus, error?: string): void {
    runtime.status = status;
    runtime.error = error;
    this.changed();
  }

  private checkPluginEnabled(runtime: Runtime): void {
    if (runtime.pluginEnabled === false) throw new McpSettingsError('Enable the owning plugin first.', 409);
  }

  private checkOpen(): void {
    if (this.closed) throw new McpSettingsError('MCP settings are shutting down.', 503);
    if (this.loadError) throw this.loadError;
  }

  private runtime(id: string): Runtime {
    this.checkOpen();
    const runtime = this.runtimes.get(id);
    if (!runtime) throw new McpSettingsError('MCP service not found.', 404);
    return runtime;
  }

  private enabledRuntime(id: string): Runtime {
    const runtime = this.runtime(id);
    this.checkPluginEnabled(runtime);
    if (!runtime.config.enabled) throw new McpSettingsError('Enable this MCP service before connecting.', 409);
    return runtime;
  }

  private view(runtime: Runtime): McpServerView {
    const { id, name, enabled, pluginId } = runtime.config;
    const now = Date.now();
    const authorizationResults = runtime.authorizationResults?.filter(result => result.expiresAt > now)
      .map(({ attemptId, status }) => ({ attemptId, status }));
    const common = {
      id, name, enabled, pluginId, pluginEnabled: runtime.pluginEnabled, hasCredential: runtime.hasCredential,
      status: runtime.status,
      tools: this.listToolsForAgent().filter(binding => binding.serverId === id)
        .map(({ name, tool }) => ({ name, description: tool.description })),
      error: runtime.error,
      attemptId: runtime.oauth?.id,
      ...(authorizationResults?.length && { authorizationResults }),
    };
    const config = runtime.config;
    return config.transport === 'stdio'
      ? { ...common, transport: 'stdio', command: config.command, args: config.args, cwd: config.cwd }
      : { ...common, transport: 'http', url: config.url, authMode: config.authMode, clientId: config.clientId };
  }

  releaseSession(owner: object): Promise<void> {
    return this.local.closeOwner(owner);
  }

  private removeLocalCatalog(id: string, fingerprint?: string): void {
    void this.localCatalog.remove(id, fingerprint).catch(() => console.error('Unable to remove the local MCP tool cache entry.'));
  }

  private prepareLocal(runtime: Runtime, restoring: boolean): Promise<void> | undefined {
    const config = runtime.config;
    if (config.transport !== 'stdio' || runtime.connecting) return;
    const revision = runtime.revision;
    const controller = new AbortController();
    const { signal } = controller;
    const current = () => !this.closed && !signal.aborted && runtime.revision === revision
      && this.runtimes.get(config.id) === runtime;
    runtime.status = 'connecting';
    runtime.error = undefined;
    const pending = (async () => {
      let lastError: unknown;
      for (let attempt = 0; attempt < (restoring ? 2 : 1); attempt++) {
        try {
          if (runtime.cleanup) await abortable(runtime.cleanup, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
          const prepared = await this.local.probe(config, signal);
          await this.mutate(async () => {
            if (!current()) return;
            await this.localCatalog.set(config, prepared.tools, prepared.instructions);
            if (!runtime.config.enabled) {
              const { value, error } = await this.settings.setEnabled(config.id, true);
              runtime.config = value;
              runtime.error = error;
            }
            runtime.tools = localTools(prepared.tools, runtime.tools);
            runtime.instructions = prepared.instructions;
            runtime.status = 'connected';
            this.changed();
          });
          return;
        } catch (error) {
          lastError = error;
          if (!current()) return;
        }
      }
      await this.mutate(async () => {
        if (!current()) return;
        const failure = lastError instanceof Error ? lastError.message : 'The local MCP service could not be prepared.';
        if (runtime.config.enabled && !runtime.config.pluginId) await this.disable(runtime, 'connection_failed', failure, true);
        else {
          runtime.error = failure;
          runtime.status = 'connection_failed';
          this.changed();
        }
      });
    })().finally(() => {
      if (runtime.connecting?.pending === pending) runtime.connecting = undefined;
    });
    runtime.connecting = { controller, pending };
    this.changed();
    return pending.catch(() => console.error('Unable to complete local MCP discovery.'));
  }

  private mutate<T>(operation: () => T | Promise<T>): Promise<T> {
    const next = this.mutations.then(operation);
    this.mutations = next.catch(() => {});
    return next;
  }

  private changed(): void {
    for (const listener of this.listeners) listener();
  }
}
