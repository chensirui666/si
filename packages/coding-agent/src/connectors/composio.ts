import { Composio, SessionPreset, type ToolRouterSessionConfig } from '@composio/core';

const API_ORIGIN = 'https://backend.composio.dev';
const CONNECT_ORIGIN = 'https://connect.composio.dev';

export interface ComposioSession {
  id: string;
  url: string;
  headers: Record<string, string>;
}

export type ComposioAuth = 'oauth' | 'api_key';

export interface ExpectedComposioSession {
  userId: string;
  toolkit: string;
  accountId: string;
  authConfigId: string;
}

export class ComposioSessionConfigMismatchError extends Error {
  constructor() {
    super('Composio session configuration no longer matches the app connection');
    this.name = 'ComposioSessionConfigMismatchError';
  }
}

export interface ComposioProvider {
  authConfig(app: { toolkit: string; auth: ComposioAuth; name: string }): Promise<string>;
  ownsAuthConfig(toolkit: string, authConfigId: string): Promise<boolean>;
  activeAccounts(userId: string, toolkit: string, authConfigId: string): Promise<string[]>;
  link(userId: string, authConfigId: string): Promise<{ accountId: string; url: string }>;
  accountActive(userId: string, toolkit: string, authConfigId: string, accountId: string, signal?: AbortSignal): Promise<boolean>;
  createSession(userId: string, toolkit: string, authConfigId: string, accountId: string): Promise<ComposioSession>;
  restoreSession(id: string, expected?: ExpectedComposioSession): Promise<ComposioSession | undefined>;
  deleteSession(id: string): Promise<void>;
  disconnect(accountId: string, auth: ComposioAuth): Promise<void>;
}

function requestOptions(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  return { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'status' in error && error.status === 404;
}

function trustedUrl(value: string | null | undefined, origin: string): string {
  const url = value ? URL.parse(value) : null;
  if (!url || url.origin !== origin || url.username || url.password || url.hash) {
    throw new Error('Unexpected Composio destination');
  }
  return url.href;
}

function validateSessionConfig(config: ToolRouterSessionConfig, expected: ExpectedComposioSession) {
  const toolkits = config.toolkits && 'enabled' in config.toolkits ? config.toolkits.enabled : [];
  const accounts = config.connected_accounts?.[expected.toolkit];
  if (config.user_id !== expected.userId || toolkits.length !== 1 || toolkits[0] !== expected.toolkit ||
      Object.keys(config.auth_configs ?? {}).length !== 1 ||
      config.auth_configs?.[expected.toolkit] !== expected.authConfigId ||
      Object.keys(config.connected_accounts ?? {}).length !== 1 ||
      !Array.isArray(accounts) || accounts.length !== 1 || accounts[0] !== expected.accountId ||
      config.instant !== false || config.preload?.tools !== 'all' ||
      config.manage_connections?.enabled || config.workbench?.enable || config.proxy_execute?.enable ||
      config.search?.enable || config.execute?.enable_multi_execute) {
    throw new ComposioSessionConfigMismatchError();
  }
}

export function createComposioProvider(apiKey: string): ComposioProvider {
  if (!apiKey.trim()) throw new Error('Missing Composio project key');
  const composio = new Composio({
    apiKey,
    baseURL: API_ORIGIN,
    userApiKey: null,
    orgApiKey: null,
    allowTracking: false,
    disableVersionCheck: true,
    logLevel: 'silent',
  });

  async function listActiveAccounts(userId: string, toolkit: string, authConfigId: string, accountId?: string, signal?: AbortSignal) {
    const ids = new Set<string>();
    let cursor: string | undefined;
    do {
      // The core SDK list drops the owner field and does not expose the account ID filter.
      const page = await composio.getClient().connectedAccounts.list({
        user_ids: [userId],
        toolkit_slugs: [toolkit],
        auth_config_ids: [authConfigId],
        statuses: ['ACTIVE'],
        account_type: 'PRIVATE',
        connected_account_ids: accountId ? [accountId] : undefined,
        cursor,
      }, requestOptions(signal));
      for (const account of page.items) {
        if (account.id && (!accountId || account.id === accountId) &&
            account.toolkit.slug === toolkit && account.auth_config.id === authConfigId &&
            account.status === 'ACTIVE' && !account.is_disabled && !account.auth_config.is_disabled &&
            account.experimental?.account_type !== 'SHARED' &&
            (account.user_id == null || account.user_id === userId)) {
          ids.add(account.id);
        }
      }
      cursor = page.next_cursor ?? undefined;
    } while (cursor && !(accountId && ids.size));
    return [...ids];
  }

  function sessionEndpoint(session: { sessionId: string; mcp: { url: string; headers?: Record<string, string> } }) {
    if (!session.sessionId || session.mcp.headers?.['x-api-key'] !== apiKey) {
      throw new Error('Unexpected Composio session');
    }
    return {
      id: session.sessionId,
      url: trustedUrl(session.mcp.url, API_ORIGIN),
      headers: session.mcp.headers,
    };
  }

  return {
    async authConfig({ toolkit, auth, name }) {
      const configName = `SI ${name}`;
      const managed = auth === 'oauth';
      let cursor: string | undefined;
      do {
        const page = await composio.authConfigs.list({
          toolkit, search: configName, isComposioManaged: managed, cursor,
        }, requestOptions());
        const existing = page.items.find(item =>
          item.name === configName && item.toolkit.slug === toolkit &&
          item.status === 'ENABLED' && item.isEnabledForToolRouter === true &&
          item.isComposioManaged === managed && (managed || item.authScheme === 'API_KEY'),
        );
        if (existing) return existing.id;
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      const config = await composio.authConfigs.create(toolkit, managed
        ? { type: 'use_composio_managed_auth', name: configName, isEnabledForToolRouter: true }
        : { type: 'use_custom_auth', name: configName, authScheme: 'API_KEY', credentials: {}, isEnabledForToolRouter: true },
      requestOptions());
      return config.id;
    },
    async ownsAuthConfig(toolkit, authConfigId) {
      try {
        const config = await composio.authConfigs.get(authConfigId, requestOptions());
        return config.id === authConfigId && config.toolkit.slug === toolkit;
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    activeAccounts: listActiveAccounts,
    async link(userId, authConfigId) {
      const request = await composio.connectedAccounts.link(userId, authConfigId, { allowMultiple: true }, requestOptions());
      if (!request.id) throw new Error('Missing Composio account ID');
      return { accountId: request.id, url: trustedUrl(request.redirectUrl, CONNECT_ORIGIN) };
    },
    async accountActive(userId, toolkit, authConfigId, accountId, signal) {
      try {
        return (await listActiveAccounts(userId, toolkit, authConfigId, accountId, signal)).includes(accountId);
      } catch (error) {
        if (isMissing(error)) return false;
        throw error;
      }
    },
    async createSession(userId, toolkit, authConfigId, accountId) {
      const session = await composio.sessions.create(userId, {
        mcp: true,
        sessionPreset: SessionPreset.DIRECT_TOOLS,
        toolkits: [toolkit],
        authConfigs: { [toolkit]: authConfigId },
        connectedAccounts: { [toolkit]: [accountId] },
        proxyExecute: { enable: false },
        instant: false,
      }, requestOptions());
      return sessionEndpoint(session);
    },
    async restoreSession(id, expected) {
      try {
        const session = await composio.use(id, { mcp: true }, requestOptions());
        if (session.sessionId !== id) throw new ComposioSessionConfigMismatchError();
        if (expected) validateSessionConfig(session.config, expected);
        return sessionEndpoint(session);
      } catch (error) {
        if (isMissing(error)) return undefined;
        throw error;
      }
    },
    async deleteSession(id) {
      try {
        const response = await composio.sessions.delete(id, requestOptions());
        if (response.sessionId !== id || response.deleted !== true) {
          throw new Error('Composio session deletion was not confirmed');
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
    async disconnect(accountId, auth) {
      try {
        if (auth === 'api_key') {
          const response = await composio.connectedAccounts.delete(accountId, requestOptions());
          if (response.success !== true) throw new Error('Composio account deletion was not confirmed');
          return;
        }
        const { connectedAccount } = await composio.connectedAccounts.revoke(accountId, requestOptions());
        if (connectedAccount.id !== accountId || connectedAccount.status !== 'REVOKED') {
          throw new Error('Composio account revocation was not confirmed');
        }
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
    },
  };
}
