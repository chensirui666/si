import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  McpClient, McpConnectionClosedError,
  completeMcpSignIn, startMcpSignIn,
  type McpOAuthState, type McpSignInOptions, type McpSignInRedirect, type OAuthChallenge, type Tool,
} from '@agent-learning/mcp';
import { installedChrome, prepareBrowserMcp } from './browser.js';
import { authorizationRequired, connectTimeout, retryDelays, transientConnectionError } from './connection.js';
import { abortable, oauthCallback, temporaryOAuthStore, type McpOAuthStartView } from './oauth.js';
import { officialPlugins, type OfficialPlugin, type OfficialPluginView } from './plugin-catalog.js';
import { McpSettingsError, stdioConfig, type StoredHttpMcpServer, type StoredStdioMcpServer } from './settings.js';

type Installation = NonNullable<OfficialPluginView['installation']>;
type Failure = NonNullable<Installation['failure']>;
export interface PreparedOfficialHttp {
  client: McpClient;
  tools: Tool[];
  state(): McpOAuthState | undefined;
  callback: string;
  signal: AbortSignal;
  ready(): boolean;
  commit(): void;
  useDurable(): void;
}

interface Host {
  changed(): void;
  installed(pluginId: string): string | undefined;
  oauthOptions(config: StoredHttpMcpServer, callback: string): McpSignInOptions;
  probeStdio(config: StoredStdioMcpServer, signal: AbortSignal): Promise<{ tools: Tool[]; instructions?: string }>;
  publishStdio(config: StoredStdioMcpServer, prepared: { tools: Tool[]; instructions?: string },
    signal: AbortSignal, commit: () => void): Promise<unknown>;
  publishHttp(config: StoredHttpMcpServer, prepared: PreparedOfficialHttp): Promise<void>;
}

interface Attempt {
  view: Installation;
  controller: AbortController;
  timer?: NodeJS.Timeout;
  http?: HttpAttempt;
  committing?: boolean;
}

interface HttpAttempt {
  config: StoredHttpMcpServer;
  options: McpSignInOptions;
  loadState: () => McpOAuthState | undefined;
  useDurable: () => void;
  challenge?: OAuthChallenge;
  authorization?: { redirect: McpSignInRedirect; expiresAt: number };
  preparation?: Promise<McpOAuthStartView>;
  claimed?: boolean;
  retryUntil?: number;
}

const connectionBudget = 30_000;
const authorizationTimeout = 10 * 60_000;
const connectionRetryWindow = 300_000;
const cancelled = () => new McpSettingsError('MCP plugin installation was cancelled.', 409);
const authFailed = 'MCP sign-in could not be completed. Try signing in again.';
const authExpired = 'The MCP authorization expired. Sign in again.';

export class OfficialMcpInstalls {
  private readonly attempts = new Map<string, Attempt>();
  private readonly pending = new Set<Promise<unknown>>();

  constructor(private readonly host: Host) {}

  list(): OfficialPluginView[] {
    return officialPlugins.map(plugin => this.view(plugin));
  }

  start(id: string, callbackBase: string): OfficialPluginView {
    const plugin = this.plugin(id);
    const existing = this.attempts.get(id);
    if (this.host.installed(id) || (existing && existing.view.failure !== 'check')) return this.view(plugin);
    if (existing) this.remove(id, existing);
    const attempt: Attempt = { controller: new AbortController(), view: { attemptId: randomUUID(), status: 'preparing' } };
    this.attempts.set(id, attempt);
    if (plugin.transport === 'stdio') {
      this.track(this.checkBrowser(id, attempt));
    } else {
      const config: StoredHttpMcpServer = {
        id: randomUUID(), name: plugin.name, pluginId: id, transport: 'http',
        enabled: true, connectRequested: true, url: new URL(plugin.url).href, authMode: 'oauth', credentialRef: randomUUID(),
      };
      const callback = new URL(callbackBase);
      callback.pathname += `/${config.id}`;
      attempt.http = this.prepareHttp(config, callback.href);
      this.track(this.probeHttp(id, attempt, attempt.http));
    }
    this.host.changed();
    return this.view(plugin);
  }

  advance(id: string, attemptId: string): OfficialPluginView {
    const plugin = this.plugin(id);
    if (this.host.installed(id)) return this.view(plugin);
    const attempt = this.attempts.get(id);
    if (attempt?.view.attemptId !== attemptId) throw cancelled();
    const { status, failure } = attempt.view;
    if (status === 'preparing' || status === 'connecting') return this.view(plugin);
    if (status === 'dependency_required' || failure === 'dependency') {
      this.setStatus(attempt, 'connecting');
      this.track(this.installBrowser(id, attempt, 'dependency'));
    } else if (failure === 'connection' && attempt.http) {
      const http = attempt.http;
      if (this.retryDeadline(http) <= Date.now()) this.fail(id, attempt, 'authorization', authExpired, 'expired');
      else this.startConnection(id, attempt, http);
    } else {
      throw new McpSettingsError('The MCP plugin installation is not waiting for this action.', 409);
    }
    return this.view(plugin);
  }

  async startOAuth(id: string): Promise<McpOAuthStartView> {
    this.plugin(id);
    const attempt = this.attempts.get(id);
    if (attempt?.http?.authorization && !attempt.http.claimed && attempt.http.authorization.expiresAt <= Date.now()) {
      this.fail(id, attempt, 'authorization', authExpired, 'expired');
    }
    const http = attempt?.http;
    if (http && !http.claimed && http.preparation) return http.preparation;
    if (!attempt || !http || (attempt.view.status !== 'authorization_required' && attempt.view.failure !== 'authorization')) {
      throw new McpSettingsError('The MCP plugin is not waiting for authorization.', 409);
    }
    this.setStatus(attempt, 'authorizing');
    http.preparation = (async () => {
      try {
        const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(connectionBudget)]);
        const result = await abortable(startMcpSignIn({ ...http.options, signal, challenge: http.challenge }), signal);
        if (!this.current(id, attempt)) throw cancelled();
        if (result.kind !== 'redirect') throw new Error('MCP plugin installation requires user authorization.');
        const expiresAt = Date.now() + authorizationTimeout;
        http.authorization = { redirect: result, expiresAt };
        this.expire(attempt, expiresAt, () => this.fail(id, attempt, 'authorization', authExpired, 'expired'));
        return { attemptId: attempt.view.attemptId, authorizationUrl: result.authorizationUrl };
      } catch {
        if (!this.current(id, attempt)) throw cancelled();
        const message = 'Unable to prepare MCP sign-in. Try signing in again.';
        this.fail(id, attempt, 'authorization', message);
        throw new McpSettingsError(message, 502);
      }
    })();
    return this.track(http.preparation);
  }

  async finishOAuth(path: string, query: URLSearchParams): Promise<boolean | undefined> {
    for (const [id, attempt] of this.attempts) {
      const http = attempt.http;
      const authorization = http?.authorization;
      if (!http || !authorization || authorization.redirect.state !== query.get('state')) continue;
      if (http.claimed) return false;
      if (authorization.expiresAt <= Date.now()) {
        this.fail(id, attempt, 'authorization', authExpired, 'expired');
        return false;
      }
      const response = oauthCallback(authorization.redirect, http.loadState(), path, query);
      if (!response) return false;
      if (response === 'denied') {
        if (query.get('error') === 'access_denied') {
          this.fail(id, attempt, 'authorization', 'MCP authorization was declined. Sign in again to continue.', 'denied');
        } else this.fail(id, attempt, 'authorization', authFailed);
        return false;
      }
      http.claimed = true;
      clearTimeout(attempt.timer);
      return this.track((async () => {
        try {
          const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(connectTimeout)]);
          await abortable(completeMcpSignIn({ ...http.options, signal, authorization: authorization.redirect, response }), signal);
          if (!this.current(id, attempt)) return false;
          if (!http.loadState()?.tokens?.access_token) throw new Error(authFailed);
          http.retryUntil = Date.now() + connectionRetryWindow;
          this.startConnection(id, attempt, http);
          return true;
        } catch {
          this.fail(id, attempt, 'authorization', authFailed);
          return false;
        }
      })());
    }
  }

  cancel(id: string, attemptId: string): void {
    this.plugin(id);
    const attempt = this.attempts.get(id);
    if (attempt?.view.attemptId !== attemptId || attempt.committing) return;
    this.remove(id, attempt);
    this.host.changed();
  }

  close(): Promise<unknown>[] {
    for (const [id, attempt] of this.attempts) this.remove(id, attempt);
    return [...this.pending];
  }

  private track<T>(work: Promise<T>): Promise<T> {
    this.pending.add(work);
    const settled = () => { this.pending.delete(work); };
    void work.then(settled, settled);
    return work;
  }

  private plugin(id: string): OfficialPlugin {
    const plugin = officialPlugins.find(entry => entry.id === id);
    if (!plugin) throw new McpSettingsError('Official plugin not found.', 404);
    return plugin;
  }

  private view(plugin: OfficialPlugin): OfficialPluginView {
    const installedServerId = this.host.installed(plugin.id);
    const attempt = this.attempts.get(plugin.id);
    return { ...plugin, installedServerId, installation: installedServerId || !attempt ? undefined : { ...attempt.view } };
  }

  private current(id: string, attempt: Attempt): boolean {
    return this.attempts.get(id) === attempt && !attempt.controller.signal.aborted;
  }

  private prepareHttp(config: StoredHttpMcpServer, callback: string, challenge?: OAuthChallenge): HttpAttempt {
    const durable = this.host.oauthOptions(config, callback);
    const temporary = temporaryOAuthStore(durable.store, undefined);
    let store: McpSignInOptions['store'] = temporary;
    const options: McpSignInOptions = {
      ...durable, store: {
        withRefreshLock: operation => store.withRefreshLock(operation),
        load: () => store.load(),
        save: state => store.save(state),
      },
    };
    return { config, options, challenge, loadState: temporary.load, useDurable: () => { store = durable.store; } };
  }

  private setStatus(attempt: Attempt, status: Installation['status']): void {
    attempt.view = { attemptId: attempt.view.attemptId, status };
    this.host.changed();
  }

  private expire(attempt: Attempt, at: number, operation: () => void): void {
    clearTimeout(attempt.timer);
    attempt.timer = setTimeout(operation, Math.max(0, at - Date.now()));
    attempt.timer.unref();
  }

  private retryDeadline(http: HttpAttempt): number {
    const state = http.loadState();
    if (!state?.tokens?.access_token || http.retryUntil === undefined) return 0;
    return Math.min(http.retryUntil, state.tokens.refresh_token ? Infinity : state.tokensExpireAt ?? Infinity);
  }

  private remove(id: string, attempt: Attempt): void {
    clearTimeout(attempt.timer);
    attempt.controller.abort();
    if (this.attempts.get(id) === attempt) this.attempts.delete(id);
  }

  private fail(id: string, attempt: Attempt, failure: Failure, error: string, reason?: Installation['reason']): void {
    if (!this.current(id, attempt)) return;
    clearTimeout(attempt.timer);
    attempt.committing = false;
    const http = attempt.http;
    if (failure === 'connection' && http) {
      const deadline = this.retryDeadline(http);
      if (deadline <= Date.now()) {
        failure = 'authorization';
        error = authExpired;
        reason = 'expired';
      } else this.expire(attempt, deadline, () => this.fail(id, attempt, 'authorization', authExpired, 'expired'));
    }
    if (failure === 'authorization' && http) {
      attempt.http = this.prepareHttp(http.config, http.options.redirectUrl, http.challenge);
    }
    attempt.view = { attemptId: attempt.view.attemptId, status: 'failed', failure, error, ...(reason && { reason }) };
    this.host.changed();
  }

  private async checkBrowser(id: string, attempt: Attempt): Promise<void> {
    try {
      const chrome = await installedChrome();
      if (!this.current(id, attempt)) return;
      if (chrome) await this.installBrowser(id, attempt, 'check', chrome);
      else this.setStatus(attempt, 'dependency_required');
    } catch {
      this.fail(id, attempt, 'check', 'Unable to check for a supported browser. Try checking again.');
    }
  }

  private async installBrowser(id: string, attempt: Attempt, failure: 'check' | 'dependency', chrome?: string): Promise<void> {
    const signal = AbortSignal.any([attempt.controller.signal, AbortSignal.timeout(300_000)]);
    let errorMessage = 'The browser dependencies could not be prepared. Check the npm registry and browser download connection.';
    try {
      const configBase = { ...await prepareBrowserMcp(signal, chrome ? async () => chrome : undefined), cwd: process.cwd() };
      const config: StoredStdioMcpServer = {
        ...configBase, id: randomUUID(), name: id, pluginId: id, transport: 'stdio',
        enabled: true, connectRequested: true, credentialRef: stdioConfig(configBase),
      };
      errorMessage = 'The browser MCP process did not provide a usable tool list.';
      const prepared = await this.host.probeStdio(config, signal);
      if (!prepared.tools.length) throw new Error(errorMessage);
      signal.throwIfAborted();
      errorMessage = 'The browser plugin could not be saved.';
      await this.host.publishStdio(config, prepared, signal, () => { attempt.committing = true; });
      this.remove(id, attempt);
    } catch {
      this.fail(id, attempt, failure, errorMessage);
    }
  }

  private async probeHttp(id: string, attempt: Attempt, http: HttpAttempt): Promise<void> {
    try {
      await this.retryHandshake(attempt.controller.signal, async (deadline, budget) => {
        const client = new McpClient({ url: http.config.url, oauth: http.options,
          onChallenge: challenge => { if (!deadline.aborted) http.challenge = challenge; } });
        try {
          await abortable(client.connect(), deadline);
        } catch (error) {
          if (!authorizationRequired(error)) throw error;
        } finally {
          await abortable(client.close(), budget).catch(() => {});
        }
        budget.throwIfAborted();
      });
      if (this.current(id, attempt)) this.setStatus(attempt, 'authorization_required');
    } catch {
      this.fail(id, attempt, 'check', 'Unable to reach the official MCP service. Try checking the connection again.');
    }
  }

  private startConnection(id: string, attempt: Attempt, http: HttpAttempt): void {
    clearTimeout(attempt.timer);
    this.setStatus(attempt, 'connecting');
    this.track(this.connectHttp(id, attempt, http));
  }

  private async connectHttp(id: string, attempt: Attempt, http: HttpAttempt): Promise<void> {
    const signal = attempt.controller.signal;
    let errorMessage = 'Unable to connect to the authorized MCP service.';
    try {
      const { client, tools, ready, stopClose } = await this.retryHandshake(signal, async (deadline, budget) => {
        errorMessage = 'Unable to connect to the authorized MCP service.';
        const client = new McpClient({ url: http.config.url, oauth: http.options,
          onChallenge: challenge => { if (!deadline.aborted) http.challenge = challenge; } });
        let open = true;
        const stopClose = client.onClose(() => { open = false; });
        try {
          await abortable(client.connect(), deadline);
          errorMessage = 'The authorized MCP service did not provide a usable tool list.';
          const tools = await abortable(client.listTools(), deadline);
          if (!open) throw new McpConnectionClosedError();
          if (!tools.length) throw new Error(errorMessage);
          deadline.throwIfAborted();
          return { client, tools, ready: () => open, stopClose };
        } catch (error) {
          stopClose();
          await abortable(client.close(), budget).catch(() => {});
          throw error;
        }
      });
      try {
        errorMessage = 'The MCP plugin could not be saved.';
        await this.host.publishHttp(http.config, {
          client, tools, state: http.loadState, callback: http.options.redirectUrl, signal, ready,
          commit: () => { attempt.committing = true; }, useDurable: http.useDurable,
        });
      } catch (error) {
        await abortable(client.close(), AbortSignal.any([signal, AbortSignal.timeout(connectTimeout)])).catch(() => {});
        throw error;
      } finally {
        stopClose();
      }
      this.remove(id, attempt);
    } catch (error) {
      if (authorizationRequired(error)) {
        if (http.challenge?.error === 'insufficient_scope') {
          this.fail(id, attempt, 'authorization', 'The MCP service requires additional permissions. Sign in again to continue.', 'insufficient_scope');
        } else this.fail(id, attempt, 'authorization', authFailed);
      } else this.fail(id, attempt, 'connection', errorMessage);
    }
  }

  private async retryHandshake<T>(signal: AbortSignal,
    run: (deadline: AbortSignal, budget: AbortSignal) => Promise<T>): Promise<T> {
    const budget = AbortSignal.any([signal, AbortSignal.timeout(connectionBudget)]);
    for (let attempt = 0; ; attempt++) {
      budget.throwIfAborted();
      const deadline = AbortSignal.any([budget, AbortSignal.timeout(connectTimeout)]);
      try {
        return await run(deadline, budget);
      } catch (error) {
        const delay = retryDelays[attempt];
        if (budget.aborted || delay === undefined || authorizationRequired(error)
          || (!deadline.aborted && !transientConnectionError(error))) throw error;
        await sleep(delay, undefined, { ref: false, signal: budget });
      }
    }
  }
}
