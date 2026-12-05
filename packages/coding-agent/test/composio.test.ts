import { afterEach, expect, it, vi } from 'vitest';

const apiOrigin = 'https://backend.composio.dev';
const apiKey = 'fixture-project-key';
const accountList = '/api/v3.1/connected_accounts';
const authConfigList = '/api/v3.1/auth_configs';
const sessionPath = '/api/v3.1/tool_router/session';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function providerWithFetch(respond: (url: URL, method: string, body: unknown) => Response) {
  vi.stubEnv('COMPOSIO_BASE_URL', 'https://wrong.example');
  vi.stubEnv('COMPOSIO_API_KEY', 'wrong-key');
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    expect(url.origin).toBe(apiOrigin);
    expect(request.headers.get('x-api-key')).toBe(apiKey);
    const text = await request.text();
    return respond(url, request.method, text ? JSON.parse(text) : undefined);
  });
  const { createComposioProvider } = await import('../src/connectors/composio.js');
  return createComposioProvider(apiKey);
}

function json(data: unknown, status = 200) {
  return Response.json(data, { status });
}

function account(id: string, owner = 'si-user', toolkit = 'gmail', authConfig = 'ac_gmail') {
  return {
    id, user_id: owner, toolkit: { slug: toolkit },
    auth_config: { id: authConfig, auth_scheme: 'OAUTH2', is_composio_managed: true, is_disabled: false },
    status: 'ACTIVE', status_reason: null, is_disabled: false,
    word_id: 'gmail_blue-tree', alias: null, created_at: '2026-12-05', updated_at: '2026-12-05',
  };
}

it('pins a single account and toolkit and disables the Composio meta tools for MCP sessions', async () => {
  const mcpUrl = apiOrigin + '/tool_router/v3/trs_gmail/mcp';
  const session = {
    session_id: 'trs_gmail',
    mcp: { type: 'http', url: mcpUrl },
    config: { user_id: 'si-user', preload: { tools: 'all' }, instant: false, execute: {}, search: {} },
    tool_router_tools: ['GMAIL_FETCH_EMAILS'],
  };
  const provider = await providerWithFetch((url, method, body) => {
    if (method === 'POST') {
      expect(url.pathname).toBe(sessionPath);
      expect(body).toEqual(expect.objectContaining({
        user_id: 'si-user',
        toolkits: { enable: ['gmail'] },
        auth_configs: { gmail: 'ac_gmail' },
        connected_accounts: { gmail: ['ca_gmail'] },
        preload: { tools: 'all' },
        search: { enable: false },
        execute: { enable_multi_execute: false },
        manage_connections: { enable: false },
        workbench: { enable: false },
        proxy_execute: { enable: false },
        instant: false,
      }));
      return json(session, 201);
    }
    expect(url.pathname).toBe(sessionPath + '/trs_gmail');
    if (method === 'GET') return json(session);
    expect(method).toBe('DELETE');
    return json({ session_id: 'trs_gmail', deleted: true });
  });
  const expected = { id: 'trs_gmail', url: mcpUrl, headers: { 'x-api-key': apiKey } };
  await expect(provider.createSession('si-user', 'gmail', 'ac_gmail', 'ca_gmail')).resolves.toEqual(expected);
  await expect(provider.restoreSession('trs_gmail')).resolves.toEqual(expected);
  await expect(provider.deleteSession('trs_gmail')).resolves.toBeUndefined();
});

it('requires a scoped, active account and traverses all result pages', async () => {
  const provider = await providerWithFetch((url, method) => {
    expect(method).toBe('GET');
    expect(url.pathname).toBe(accountList);
    expect(url.searchParams.get('user_ids')).toBe('si-user');
    expect(url.searchParams.get('toolkit_slugs')).toBe('gmail');
    expect(url.searchParams.get('auth_config_ids')).toBe('ac_gmail');
    expect(url.searchParams.get('statuses')).toBe('ACTIVE');
    expect(url.searchParams.get('account_type')).toBe('PRIVATE');
    const accountId = url.searchParams.get('connected_account_ids');
    if (accountId === 'ca_missing') return json({ message: 'missing' }, 404);
    if (accountId === 'ca_other') return json({ items: [account('ca_other', 'other-user')], total_pages: 1 });
    if (accountId === 'ca_valid') return json({ items: [account('ca_valid')], total_pages: 1 });
    if (url.searchParams.get('cursor') === 'next') {
      return json({
        next_cursor: null, total_pages: 2,
        items: [
          account('ca_second'),
          account('ca_wrong_toolkit', 'si-user', 'slack'),
          account('ca_wrong_config', 'si-user', 'gmail', 'ac_other'),
          { ...account('ca_disabled'), is_disabled: true },
          { ...account('ca_revoked'), status: 'REVOKED' },
        ],
      });
    }
    return json({
      next_cursor: 'next', total_pages: 2,
      items: [account('ca_valid'), account('ca_other', 'other-user')],
    });
  });
  await expect(provider.activeAccounts('si-user', 'gmail', 'ac_gmail')).resolves.toEqual(['ca_valid', 'ca_second']);
  await expect(provider.accountActive('si-user', 'gmail', 'ac_gmail', 'ca_valid')).resolves.toBe(true);
  await expect(provider.accountActive('si-user', 'gmail', 'ac_gmail', 'ca_other')).resolves.toBe(false);
  await expect(provider.accountActive('si-user', 'gmail', 'ac_gmail', 'ca_missing')).resolves.toBe(false);
});

it('creates an ElevenLabs config without an app key and only accepts Composio-hosted links', async () => {
  let redirect = 'https://connect.composio.dev/link/ln_elevenlabs';
  const provider = await providerWithFetch((url, method, body) => {
    if (url.pathname === authConfigList && method === 'GET') {
      expect(url.searchParams.get('toolkit_slug')).toBe('elevenlabs');
      return json({ items: [], total_pages: 1 });
    }
    if (url.pathname === authConfigList) {
      expect(method).toBe('POST');
      expect(body).toEqual({
        toolkit: { slug: 'elevenlabs' },
        auth_config: {
          type: 'use_custom_auth', name: 'SI ElevenLabs', authScheme: 'API_KEY',
          credentials: {}, is_enabled_for_tool_router: true,
        },
      });
      return json({
        auth_config: { id: 'ac_elevenlabs', auth_scheme: 'API_KEY', is_composio_managed: false },
        toolkit: { slug: 'elevenlabs' },
      }, 201);
    }
    if (method === 'GET') {
      expect(url.pathname).toBe(accountList);
      return json({ items: [], total_pages: 1 });
    }
    expect(url.pathname).toBe(accountList + '/link');
    expect(method).toBe('POST');
    expect(body).toEqual({ auth_config_id: 'ac_elevenlabs', user_id: 'si-user' });
    return json({ connected_account_id: 'ca_elevenlabs', redirect_url: redirect });
  });
  await expect(provider.authConfig({ toolkit: 'elevenlabs', auth: 'api_key', name: 'ElevenLabs' }))
    .resolves.toBe('ac_elevenlabs');
  await expect(provider.link('si-user', 'ac_elevenlabs')).resolves.toEqual({ accountId: 'ca_elevenlabs', url: redirect });
  redirect = 'https://connect.composio.dev@wrong.example/link/ln_elevenlabs';
  await expect(provider.link('si-user', 'ac_elevenlabs')).rejects.toThrow();
});

it('reuses the matching managed auth configuration without a vendor write', async () => {
  const provider = await providerWithFetch((url, method) => {
    expect(method).toBe('GET');
    expect(url.pathname).toBe(authConfigList);
    expect(url.searchParams.get('search')).toBe('SI Gmail');
    expect(url.searchParams.get('is_composio_managed')).toBe('true');
    return json({
      items: [{
        id: 'ac_si_gmail', name: 'SI Gmail', status: 'ENABLED',
        toolkit: { slug: 'gmail', logo: 'https://logos.composio.dev/gmail.png' },
        auth_scheme: 'OAUTH2', is_composio_managed: true, is_enabled_for_tool_router: true, no_of_connections: 1,
      }],
      total_pages: 1,
    });
  });
  await expect(provider.authConfig({ toolkit: 'gmail', auth: 'oauth', name: 'Gmail' }))
    .resolves.toBe('ac_si_gmail');
});

it('uses precise remote cleanup and distinguishes missing records from denied operations', async () => {
  const provider = await providerWithFetch((url, method) => {
    if (url.pathname === accountList + '/ca_gmail/revoke') {
      expect(method).toBe('POST');
      return json({ connected_account: { id: 'ca_gmail', status: 'REVOKED' }, revoked_tokens: ['access_token'] });
    }
    if (url.pathname === accountList + '/ca_elevenlabs') {
      expect(method).toBe('DELETE');
      return json({ success: true });
    }
    if (url.pathname.endsWith('/trs_denied') || url.pathname === accountList + '/ca_denied/revoke') {
      return json({ message: 'not permitted' }, 403);
    }
    return json({ message: 'missing' }, 404);
  });
  await expect(provider.disconnect('ca_gmail', 'oauth')).resolves.toBeUndefined();
  await expect(provider.disconnect('ca_elevenlabs', 'api_key')).resolves.toBeUndefined();
  await expect(provider.disconnect('ca_missing', 'oauth')).resolves.toBeUndefined();
  await expect(provider.disconnect('ca_denied', 'oauth')).rejects.toThrow();
  await expect(provider.restoreSession('trs_missing')).resolves.toBeUndefined();
  await expect(provider.deleteSession('trs_missing')).resolves.toBeUndefined();
  await expect(provider.restoreSession('trs_denied')).rejects.toThrow();
  await expect(provider.deleteSession('trs_denied')).rejects.toThrow();
});

it('rejects restored sessions when the remote binding or exposed tools have changed', async () => {
  const expected = { userId: 'si-user', toolkit: 'gmail', authConfigId: 'ac_gmail', accountId: 'ca_gmail' };
  const config = {
    user_id: 'si-user', toolkits: { enabled: ['gmail'] }, auth_configs: { gmail: 'ac_gmail' },
    connected_accounts: { gmail: ['ca_gmail'] }, preload: { tools: 'all' }, instant: false,
    execute: { enable_multi_execute: false }, search: { enable: false },
    manage_connections: { enabled: false }, workbench: { enable: false }, proxy_execute: { enable: false },
  };
  let remoteConfig = config as Record<string, unknown>;
  const provider = await providerWithFetch((url, method) => {
    expect(method).toBe('GET');
    expect(url.pathname).toBe(sessionPath + '/trs_gmail');
    return json({
      session_id: 'trs_gmail', mcp: { type: 'http', url: apiOrigin + '/tool_router/v3/trs_gmail/mcp' },
      config: remoteConfig, tool_router_tools: ['GMAIL_FETCH_EMAILS'],
    });
  });
  await expect(provider.restoreSession('trs_gmail', expected)).resolves.toMatchObject({ id: 'trs_gmail' });
  for (const changes of [
    { user_id: 'another-user' },
    { toolkits: { enabled: ['gmail', 'slack'] } },
    { auth_configs: { gmail: 'ac_other' } },
    { connected_accounts: { gmail: ['ca_other'] } },
    { connected_accounts: undefined },
    { proxy_execute: { enable: true } },
  ]) {
    remoteConfig = { ...config, ...changes };
    await expect(provider.restoreSession('trs_gmail', expected))
      .rejects.toMatchObject({ name: 'ComposioSessionConfigMismatchError' });
  }
});

it('proves project ownership using the exact previous auth config and toolkit', async () => {
  const provider = await providerWithFetch((url, method) => {
    expect(method).toBe('GET');
    if (url.pathname.endsWith('/ac_missing')) return json({ message: 'missing' }, 404);
    if (url.pathname.endsWith('/ac_denied')) return json({ message: 'not permitted' }, 403);
    expect(url.pathname).toBe(authConfigList + '/ac_gmail');
    return json({
      id: 'ac_gmail', name: 'SI Gmail', status: 'DISABLED',
      toolkit: { slug: 'gmail', logo: 'https://logos.composio.dev/gmail.png' },
      auth_scheme: 'OAUTH2', is_composio_managed: true, is_enabled_for_tool_router: true, no_of_connections: 1,
    });
  });
  await expect(provider.ownsAuthConfig('gmail', 'ac_gmail')).resolves.toBe(true);
  await expect(provider.ownsAuthConfig('slack', 'ac_gmail')).resolves.toBe(false);
  await expect(provider.ownsAuthConfig('gmail', 'ac_missing')).resolves.toBe(false);
  await expect(provider.ownsAuthConfig('gmail', 'ac_denied')).rejects.toThrow();
});
