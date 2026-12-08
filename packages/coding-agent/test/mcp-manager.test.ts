import { createHash, randomUUID } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GITHUB_ISSUES_MCP_URL, GITHUB_MCP_CALLBACK, McpClient, McpOAuthAuthorizationRequiredError, McpOutcomeUnknownError } from '@agent-learning/mcp';
import { StreamableHttpTransport } from '@earendil-works/pi-mcp';
import { McpManager, type McpToolCatalog } from '../src/mcp/manager.js';
import { discoverMcpCandidates } from '../src/mcp/tool-search.js';
import { credentialBinding, McpSettingsStore, type StoredHttpMcpServer } from '../src/mcp/settings.js';
import { AgentSession } from '../src/agent-session.js';
import type { AssistantMessage, ToolCall } from '@agent-learning/model';

function gate() {
  let release!: () => void;
  const waiting = new Promise<void>(resolve => { release = resolve; });
  return { waiting, release };
}

let directory: string;
let manager: McpManager;
const closeServers: (() => void)[] = [];
const active = new AbortController().signal;
const definition = {
  name: 'lookup',
  inputSchema: { type: 'object', properties: { query: { type: 'string' } }, required: ['query'] },
};

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mcp-manager-'));
  manager = new McpManager(directory);
  await manager.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await manager.close();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  for (const close of closeServers.splice(0)) close();
  await rm(directory, { recursive: true, force: true });
});

interface Message { method: string; id: number; params?: unknown }

async function fixture(options: {
  oauth?: boolean;
  instructions?: string;
  rejectToken?: (request: IncomingMessage) => boolean;
  initializeStatus?: () => number | undefined;
  sessionHeader?: boolean;
  listStatus?: () => number | undefined;
  stream?: (res: ServerResponse) => void;
  list?: () => unknown | Promise<unknown>;
  call?: (req: IncomingMessage, res: ServerResponse, message: Message) => void | Promise<void>;
  token?: (params: URLSearchParams) => object | Promise<object>;
} = {}) {
  const requests: { method: string; session: string | undefined; authorization: string | undefined; projectKey?: string }[] = [];
  const exchanges: URLSearchParams[] = [];
  const registrations: object[] = [];
  let origin: string;
  let sessions = 0;
  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks).toString();
    if (req.url?.startsWith('/.well-known/oauth-protected-resource')) {
      return json(res, { resource: `${origin}/mcp`, authorization_servers: [origin] });
    }
    if (req.url === '/.well-known/oauth-authorization-server') {
      return json(res, {
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true,
      });
    }
    if (req.url === '/register') {
      const registration = JSON.parse(body);
      registrations.push(registration);
      return json(res, { ...registration, client_id: 'fixture-client' });
    }
    if (req.url === '/token') {
      const form = new URLSearchParams(body);
      exchanges.push(form);
      return json(res, await options.token?.(form) ?? { access_token: 'authorized', token_type: 'Bearer' });
    }
    if (req.method === 'GET' && options.stream) { options.stream(res); return; }
    if (req.method !== 'POST') { res.writeHead(405).end(); return; }
    const message = JSON.parse(body) as Message;
    requests.push({
      method: message.method,
      session: req.headers['mcp-session-id'] as string | undefined,
      authorization: req.headers.authorization,
      projectKey: req.headers['x-api-key'] as string | undefined,
    });
    if ((options.oauth && !req.headers.authorization) || options.rejectToken?.(req)) {
      res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }).end();
      return;
    }
    if (message.method === 'initialize') {
      const status = options.initializeStatus?.();
      if (status) { res.writeHead(status).end(); return; }
      if (options.sessionHeader !== false) res.setHeader('mcp-session-id', String(++sessions));
      return result(res, message, {
        protocolVersion: '2025-11-25', serverInfo: { name: 'fixture', version: '1' }, capabilities: { tools: { listChanged: true } },
        ...(options.instructions && { instructions: options.instructions }),
      });
    }
    if (message.method === 'tools/list') {
      const status = options.listStatus?.();
      if (status) { res.writeHead(status).end(); return; }
      return result(res, message, { tools: options.list ? await options.list() : [definition] });
    }
    if (message.method === 'tools/call') {
      if (options.call) return options.call(req, res, message);
      return result(res, message, { content: [{ type: 'text', text: 'found' }] });
    }
    res.writeHead(202).end();
  }
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected fixture port');
  origin = `http://127.0.0.1:${address.port}`;
  closeServers.push(() => { server.closeAllConnections(); server.close(); });
  return { origin, url: `${origin}/mcp`, requests, exchanges, registrations };
}

function json(res: ServerResponse, payload: unknown) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(JSON.stringify(payload));
}

function result(res: ServerResponse, message: Message, payload: unknown) {
  return json(res, { jsonrpc: '2.0', id: message.id, result: payload });
}

const add = (url: string, name = 'First') => manager.saveServer({ name, url, authMode: 'token', token: 'test-token' });
const status = (id: string, expected: string) =>
  vi.waitFor(() => expect(manager.listServers().find(server => server.id === id)?.status).toBe(expected), { timeout: 3_000 });

it('saves without connecting, publishes tools only after discovery, and keeps the connection on rename', async () => {
  const list = gate();
  const remote = await fixture({ list: async () => { await list.waiting; return [definition]; } });
  const saved = await add(remote.url);
  expect(saved).toMatchObject({ status: 'disabled', enabled: false, tools: [], hasCredential: true });
  expect(JSON.stringify(saved)).not.toContain('test-token');
  expect(remote.requests).toEqual([]);
  await Promise.all([manager.setEnabled(saved.id, true), manager.setEnabled(saved.id, true)]);
  await vi.waitFor(() => expect(remote.requests.some(request => request.method === 'tools/list')).toBe(true));
  await status(saved.id, 'connecting');
  list.release();
  await status(saved.id, 'connected');
  const other = await fixture();
  await manager.saveServer({ name: 'Renamed', url: remote.url, authMode: 'token' }, saved.id);
  expect(manager.listToolsForAgent()[0].name).toBe('mcp__Renamed__lookup');
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(1);
  await manager.saveServer({ name: 'Renamed', url: other.url, authMode: 'token', token: 'replacement' }, saved.id);
  expect(manager.listToolsForAgent()).toHaveLength(0);
  expect(other.requests).toEqual([]);
  await status(saved.id, 'disabled');
});

it('restores only enabled services manually contacted with their current configuration, and deletion persists', async () => {
  const [automatic, saved, disabled, deleted, changed] = await Promise.all(Array.from({ length: 5 }, () => fixture()));
  const keep = await add(automatic.url, 'restore');
  await add(saved.url, 'saved');
  const stop = await add(disabled.url, 'disabled');
  const remove = await add(deleted.url, 'deleted');
  const edit = await add(changed.url, 'edited');
  await Promise.all([keep, stop, remove, edit].map(server => manager.setEnabled(server.id, true)));
  await Promise.all([keep, stop, remove, edit].map(server => status(server.id, 'connected')));
  await manager.setEnabled(stop.id, false);
  await manager.removeServer(remove.id);
  await manager.saveServer({ name: 'edited', url: changed.url, authMode: 'token', token: 'replacement' }, edit.id);
  await manager.close();
  manager = new McpManager(directory);
  await manager.start();
  await status(keep.id, 'connected');
  expect(manager.listServers().map(server => [server.name, server.status])).toEqual([
    ['restore', 'connected'], ['saved', 'disabled'], ['disabled', 'disabled'], ['edited', 'disabled'],
  ]);
  expect([automatic, saved, disabled, deleted, changed].map(remote =>
    remote.requests.filter(request => request.method === 'initialize').length)).toEqual([2, 0, 1, 1, 1]);
});

async function managedManager(remotes: Record<string, Awaited<ReturnType<typeof fixture>>>) {
  await manager.close();
  manager = new McpManager(directory, undefined, (input, init) => {
    const remote = remotes[new URL(input).pathname];
    if (!remote) throw new Error('Unexpected managed MCP URL');
    return fetch(remote.url, init);
  });
  await manager.start();
}

const gmail = { id: 'app-gmail', name: 'Gmail', credentialRef: 'account-a', enabled: true };
const managedEndpoint = (path: string, key = 'project-a') => ({
  url: 'https://backend.composio.dev/' + path, headers: { 'x-api-key': key },
});

it('keeps a registered app private and publishes its tools only after the managed handshake', async () => {
  const listing = gate();
  const listStarted = gate();
  const remote = await fixture({ list: async () => {
    listStarted.release();
    await listing.waiting;
    return [definition];
  } });
  await managedManager({ '/gmail': remote });
  manager.registerManagedServer(gmail, async () => {});
  expect(manager.registeredToolReferences()).toEqual([{ serverId: 'app-gmail', credentialRef: 'account-a' }]);
  expect(remote.requests).toEqual([]);
  await expect(manager.setEnabled(gmail.id, false)).rejects.toMatchObject({ statusCode: 404 });
  await expect(manager.removeServer(gmail.id)).rejects.toMatchObject({ statusCode: 404 });
  await expect(manager.cancelOAuth(gmail.id, 'attempt')).rejects.toMatchObject({ statusCode: 404 });
  const ready = manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('gmail'));
  await listStarted.waiting;
  expect(manager.listToolsForAgent()).toEqual([]);
  listing.release();
  await ready;
  await manager.refreshPluginServices();
  expect(manager.listServers()).toEqual([]);
  const [tool] = manager.listToolsForAgent();
  expect(tool).toMatchObject({ serverId: 'app-gmail', name: 'mcp__Gmail__lookup' });
  expect(await manager.callTool(tool, { query: 'hello' }, active, () => {})).toMatchObject({ content: [{ text: 'found' }] });
  expect(remote.requests.find(request => request.method === 'tools/call')?.projectKey).toBe('project-a');
});

it('refreshes a targeted managed catalog without requiring notifications from the remote', async () => {
  let tools = [definition];
  const remote = await fixture({ list: () => tools });
  await managedManager({ '/gmail': remote });
  manager.registerManagedServer(gmail, async () => {});
  await manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('gmail'));
  tools = [...tools, { ...definition, name: 'new_action' }];
  await manager.waitForToolDiscovery(active, ['app-gmail']);
  expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['lookup', 'new_action']);
});

it('redacts managed provider errors and keeps a lost write result distinct without sending it again', async () => {
  const remote = await fixture({ call: (req, res, message) => {
    const { query } = (message.params as { arguments: { query: string } }).arguments;
    if (query === 'write') { req.socket.destroy(); return; }
    if (query === 'denied') {
      return result(res, message, { isError: true, content: [{ type: 'text', text: 'raw provider error with secret' }] });
    }
    result(res, message, { content: [{ type: 'text', text: 'read succeeded' }] });
  } });
  await managedManager({ '/gmail': remote });
  const connect = () => manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('gmail'));
  manager.registerManagedServer(gmail, connect);
  await connect();
  const [tool] = manager.listToolsForAgent();
  await expect(manager.callTool(tool, { query: 'denied' }, active, () => {})).rejects.toThrow(/^Tool call failed\.$/);
  await expect(manager.callTool(tool, { query: 'write' }, active, () => {})).rejects.toMatchObject({
    name: 'McpOutcomeUnknownError', message: expect.stringContaining('outcome unknown'),
  });
  await expect(manager.callTool(tool, { query: 'read' }, active, () => {})).resolves.toMatchObject({
    content: [{ text: 'read succeeded' }],
  });
  expect(remote.requests.filter(request => request.method === 'tools/call')).toHaveLength(3);
});

it('withdraws a missing stateless managed endpoint and recovers on a fresh call without replaying the first', async () => {
  const old = await fixture({ sessionHeader: false, call: (_req, res) => { res.writeHead(404).end(); } });
  const listing = gate();
  const listStarted = gate();
  const replacement = await fixture({ sessionHeader: false, list: async () => {
    listStarted.release();
    await listing.waiting;
    return [definition];
  } });
  await managedManager({ '/old': old, '/replacement': replacement });
  manager.registerManagedServer(gmail, () => manager.connectManagedServer(
    gmail.id, gmail.credentialRef, managedEndpoint('replacement'),
  ));
  await manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('old'));
  const [tool] = manager.listToolsForAgent();

  await expect(manager.callTool(tool, { query: 'first write' }, active, () => {})).rejects.toThrow('Tool call failed');
  expect(manager.listToolsForAgent()).toEqual([]);
  expect(manager.isCurrentTool(tool)).toBe(false);
  expect(old.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  expect(old.requests.find(request => request.method === 'tools/call')?.session).toBeUndefined();
  expect(replacement.requests).toEqual([]);

  const rediscover = manager.waitForToolDiscovery(active, [gmail.id]);
  const independentCall = manager.callTool(tool, { query: 'independent next request' }, active, () => {});
  const result = expect(independentCall).resolves.toMatchObject({ content: [{ text: 'found' }] });
  await listStarted.waiting;
  try {
    expect(manager.listToolsForAgent()).toEqual([]);
    expect(replacement.requests.filter(request => request.method === 'tools/call')).toEqual([]);
  } finally { listing.release(); }
  await Promise.all([rediscover, result]);
  expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['lookup']);
  expect(replacement.requests.filter(request => request.method === 'initialize')).toHaveLength(1);
  expect(replacement.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  expect(old.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
});

it('withholds a stale managed catalog when tools/list returns 404', async () => {
  let missing = false;
  const old = await fixture({ sessionHeader: false, listStatus: () => missing ? 404 : undefined });
  const replacement = await fixture({ sessionHeader: false, list: () => [{ ...definition, name: 'replacement_action' }] });
  await managedManager({ '/old': old, '/replacement': replacement });
  manager.registerManagedServer(gmail, () => manager.connectManagedServer(
    gmail.id, gmail.credentialRef, managedEndpoint('replacement'),
  ));
  await manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('old'));
  const [tool] = manager.listToolsForAgent();

  missing = true;
  await manager.waitForToolDiscovery(active, [gmail.id]);
  expect(manager.listToolsForAgent()).toEqual([]);
  expect(manager.isCurrentTool(tool)).toBe(false);
  const tools = await discoverMcpCandidates('replacement_action', false, active, {
    servers: manager.listDiscoveryServers(),
    candidates: () => manager.listToolsForAgent().map(binding => ({ binding })),
    wait: (signal, targets) => manager.waitForToolDiscovery(signal, targets),
  });
  expect(tools.map(entry => entry.binding.tool.name)).toEqual(['replacement_action']);
  await expect(manager.callTool(tool, { query: 'stale' }, active, () => {})).rejects.toThrow('unavailable');
  expect(replacement.requests.some(request => request.method === 'tools/call')).toBe(false);
});

it('refreshes the managed credential on discovery and fails an existing call safely with a rejected key', async () => {
  const remote = await fixture({ rejectToken: req => req.headers['x-api-key'] === 'bad-key' });
  await managedManager({ '/gmail': remote });
  let key = 'first-key';
  manager.registerManagedServer(gmail, () => manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('gmail', key)));
  await manager.waitForToolDiscovery(active);
  const [tool] = manager.listToolsForAgent();
  key = 'bad-key';
  manager.invalidateManagedServer(gmail.id);
  await expect(manager.callTool(tool, { query: 'read' }, active, () => {})).rejects.toThrow('Tool call failed');
  expect(remote.requests.filter(request => request.method === 'tools/call')).toEqual([]);
  expect(remote.requests.filter(request => request.method === 'initialize').map(request => request.projectKey)).toEqual(['first-key', 'bad-key']);
  key = 'replacement-key';
  manager.invalidateManagedServer(gmail.id);
  await discoverMcpCandidates(tool.name, true, active, {
    servers: manager.listDiscoveryServers(),
    candidates: () => manager.listToolsForAgent().map(binding => ({ binding })),
    wait: (signal, targets) => manager.waitForToolDiscovery(signal, targets),
  });
  expect(remote.requests.filter(request => request.method === 'initialize').at(-1)?.projectKey).toBe('replacement-key');
  expect(manager.isCurrentTool(tool)).toBe(true);
  await manager.callTool(tool, { query: 'read' }, active, () => {});
  expect(remote.requests.filter(request => request.method === 'tools/call').map(request => request.projectKey)).toEqual(['replacement-key']);
});

it('detaches the old account immediately while its sent request completes against that account', async () => {
  const sent = gate();
  const reply = gate();
  const previous = await fixture({ call: async (_req, res, message) => {
    sent.release();
    await reply.waiting;
    result(res, message, { content: [{ type: 'text', text: 'account A' }] });
  } });
  const next = await fixture();
  await managedManager({ '/account-a': previous, '/account-b': next });
  manager.registerManagedServer(gmail, async () => {});
  await manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('account-a'));
  const [first] = manager.listToolsForAgent();
  const pending = manager.callTool(first, { query: 'sent to A' }, active, () => {});
  await sent.waiting;
  const draining = manager.unregisterManagedServer(gmail.id);
  expect(manager.listToolsForAgent()).toEqual([]);
  manager.registerManagedServer({ ...gmail, credentialRef: 'account-b' }, async () => {});
  await manager.connectManagedServer(gmail.id, 'account-b', managedEndpoint('account-b'));
  const [second] = manager.listToolsForAgent();
  await expect(manager.callTool(first, { query: 'stale' }, active, () => {})).rejects.toThrow('unavailable');
  await manager.callTool(second, { query: 'new' }, active, () => {});
  reply.release();
  expect(await pending).toMatchObject({ content: [{ text: 'account A' }] });
  await draining;
  expect(previous.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  expect(next.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
});

it('keeps a staged replacement private until it is published', async () => {
  const accountA = await fixture({ instructions: 'account A', call: (_req, res, message) => {
    result(res, message, { content: [{ type: 'text', text: 'result A' }] });
  } });
  const accountB = await fixture({ instructions: 'account B', call: (_req, res, message) => {
    result(res, message, { content: [{ type: 'text', text: 'result B' }] });
  } });
  await managedManager({ '/account-a': accountA, '/account-b': accountB });
  const catalogs: McpToolCatalog[] = [];
  manager.subscribeToolCatalog(catalog => catalogs.push(catalog));
  const prepare = async () => {};
  const call = (tool: ReturnType<McpManager['listToolsForAgent']>[number]) =>
    manager.callTool(tool, { query: 'test' }, active, () => {});
  manager.registerManagedServer(gmail, prepare);
  await manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('account-a'));
  const [toolA] = manager.listToolsForAgent();
  const stage = () => manager.stageManagedServer({ ...gmail, credentialRef: 'account-b' }, prepare, managedEndpoint('account-b'), active);

  const discarded = await stage();
  expect(manager.listDiscoveryServers()).toEqual([{ id: gmail.id, name: gmail.name, instructions: 'account A' }]);
  expect(manager.registeredToolReferences()).toEqual([{ serverId: gmail.id, credentialRef: 'account-a' }]);
  expect(manager.listToolsForAgent().map(tool => tool.credentialRef)).toEqual(['account-a']);
  expect(catalogs).toEqual([{ serverId: gmail.id, credentialRef: 'account-a', remoteToolNames: ['lookup'] }]);
  await expect(call(toolA)).resolves.toMatchObject({ content: [{ text: 'result A' }] });
  await discarded.discard();
  expect(manager.isCurrentTool(toolA)).toBe(true);
  expect(catalogs).toHaveLength(1);
  await expect(call(toolA)).resolves.toMatchObject({ content: [{ text: 'result A' }] });
  expect(accountB.requests.some(request => request.method === 'tools/list')).toBe(true);
  expect(accountB.requests.some(request => request.method === 'tools/call')).toBe(false);

  const replacement = await stage();
  replacement.checkReady();
  await replacement.publish();
  expect(manager.listDiscoveryServers()).toEqual([{ id: gmail.id, name: gmail.name, instructions: 'account B' }]);
  expect(manager.registeredToolReferences()).toEqual([{ serverId: gmail.id, credentialRef: 'account-b' }]);
  expect(catalogs).toEqual([
    { serverId: gmail.id, credentialRef: 'account-a', remoteToolNames: ['lookup'] },
    { serverId: gmail.id, credentialRef: 'account-a', remoteToolNames: [] },
    { serverId: gmail.id, credentialRef: 'account-b', remoteToolNames: ['lookup'] },
  ]);
  await expect(call(toolA)).rejects.toThrow('unavailable');
  const [toolB] = manager.listToolsForAgent();
  expect(toolB).toMatchObject({ name: toolA.name, credentialRef: 'account-b' });
  await expect(call(toolB)).resolves.toMatchObject({ content: [{ text: 'result B' }] });
});

it('discards a delayed catalog after the managed server is withdrawn', async () => {
  const listing = gate();
  const listStarted = gate();
  const remote = await fixture({ list: async () => {
    listStarted.release();
    await listing.waiting;
    return [definition];
  } });
  await managedManager({ '/gmail': remote });
  manager.registerManagedServer(gmail, async () => {});
  const ready = manager.connectManagedServer(gmail.id, gmail.credentialRef, managedEndpoint('gmail'));
  const rejected = expect(ready).rejects.toThrow();
  await listStarted.waiting;
  const draining = manager.unregisterManagedServer(gmail.id);
  listing.release();
  await rejected;
  await draining;
  expect(manager.listToolsForAgent()).toEqual([]);
});

it('does not dispatch stale bindings after disable, preserves an uncertain call, then establishes a shared connection', async () => {
  const called = gate();
  const remote = await fixture({ call: () => { called.release(); } });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  const [binding] = manager.listToolsForAgent();
  const pending = manager.callTool(binding, { query: 'x' }, active, () => {});
  const error = expect(pending).rejects.toBeInstanceOf(McpOutcomeUnknownError);
  await called.waiting;
  await manager.setEnabled(saved.id, false);
  await error;
  expect(manager.listToolsForAgent()).toEqual([]);
  await expect(manager.callTool(binding, { query: 'x' }, active, () => {})).rejects.toThrow(/unavailable/);
  await manager.setEnabled(saved.id, true);
  await status(saved.id, 'connected');
  await expect(manager.callTool(binding, { query: 'x' }, active, () => {})).rejects.toThrow(/unavailable/);
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(2);
  expect(remote.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
});

it.each(['delete tool', 'disconnect', 'revoke credential'])('10 blocks queued calls through the production MCP transport after %s', async (change) => {
  let tools = [definition]
  let notifications: ServerResponse | undefined
  const affected = await fixture({
    list: () => tools,
    rejectToken: req => req.headers.authorization === 'Bearer revoked-fixture',
    stream: res => { res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders(); notifications = res },
  })
  const unaffected = await fixture()
  const a = await add(affected.url, 'Affected')
  const b = await add(unaffected.url, 'Unaffected')
  await Promise.all([manager.connectServer(a.id), manager.connectServer(b.id)])
  await Promise.all([status(a.id, 'connected'), status(b.id, 'connected')])
  const name = manager.listToolsForAgent().find(binding => binding.serverId === a.id)!.name
  const sibling = manager.listToolsForAgent().find(binding => binding.serverId === b.id)!.name
  const entered = gate()
  const release = gate()
  const send = StreamableHttpTransport.prototype.send
  const transport = vi.spyOn(StreamableHttpTransport.prototype, 'send').mockImplementation(async function (this: StreamableHttpTransport, message, options) {
    if ('method' in message && message.method === 'tools/call' && JSON.stringify(message.params).includes('"blocked"')) {
      entered.release()
      await release.waiting
    }
    return send.call(this, message, options)
  })
  const call = (id: string, name: string, query: string): ToolCall => ({ type: 'toolCall', id, name, arguments: { query } })
  const responses = [
    [call('load-a', 'tool_search', name), call('load-b', 'tool_search', sibling)],
    [call('before', name, 'proof')],
    [],
    [call('queued', name, 'blocked'), call('sibling', sibling, 'proof')],
    [],
  ]
  const session = new AgentSession({ resolveDirectory: async () => directory, skillHome: directory, mcp: manager,
    stream: model => {
      const calls = responses.shift()!
      const reason = calls.length ? 'toolUse' : 'stop'
      const message: AssistantMessage = { role: 'assistant', stopReason: reason, content: calls.length ? calls : [{ type: 'text', text: 'Done.' }],
        model: model.id, api: model.api, provider: model.provider, timestamp: Date.now() }
      return { result: async () => message, async *[Symbol.asyncIterator]() { yield { type: 'done', message, reason } } }
    },
  })
  const idle = () => vi.waitFor(() => expect(session.activeRunId).toBeUndefined())
  try {
    await session.submit({ modelId: 'deepseek-flash', clientMessageId: 'load', text: 'Find both tools.' })
    await idle()
    expect(affected.requests.filter(request => request.method === 'tools/call')).toHaveLength(1)
    await session.submit({ modelId: 'deepseek-flash', clientMessageId: 'queued', text: 'Use both tools.' })
    await entered.waiting
    if (change === 'delete tool') {
      await vi.waitFor(() => expect(notifications).toBeDefined())
      tools = []
      notifications!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n')
    } else if (change === 'disconnect') {
      await manager.setEnabled(a.id, false)
    } else {
      await manager.setServerToken(a.id, { token: 'revoked-fixture' })
    }
    await vi.waitFor(() => expect(manager.listToolsForAgent().map(binding => binding.name)).toEqual([sibling]))
    release.release()
    await idle()
    expect(affected.requests.filter(request => request.method === 'tools/call')).toHaveLength(1)
    expect(unaffected.requests.filter(request => request.method === 'tools/call')).toHaveLength(1)
    const iter = session.subscribe(active)
    try {
      const event = (await iter.next()).value
      if (event?.type !== 'snapshot') throw new Error('Missing snapshot.')
      expect(event.snapshot.messages.filter(entry => entry.message.role === 'toolResult').slice(-3).map(entry => entry.message)).toMatchObject([
        { toolCallId: 'before', isError: false }, { toolCallId: 'queued', isError: true }, { toolCallId: 'sibling', isError: false },
      ])
    } finally { await iter.return?.() }
  } finally { release.release(); transport.mockRestore(); await session.close() }
}, 15_000)

it('drops results from a connection replaced while discovering tools', async () => {
  const secondList = gate();
  let lists = 0;
  const remote = await fixture({ list: async () => {
    if (++lists > 1) await secondList.waiting;
    return [definition];
  } });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  await manager.reconnectServer(saved.id);
  await vi.waitFor(() => expect(lists).toBe(2));
  await manager.setEnabled(saved.id, false);
  secondList.release();
  await status(saved.id, 'disabled');
  expect(manager.listToolsForAgent()).toEqual([]);
});

it('automatically recovers a dropped connection, shares recovery and revalidates the refreshed schema', async () => {
  const secondList = gate();
  let lists = 0;
  let calls = 0;
  const remote = await fixture({
    list: async () => {
      if (++lists === 1) return [definition];
      await secondList.waiting;
      return [{ ...definition, inputSchema: { ...definition.inputSchema, properties: { query: { type: 'integer' } } } }];
    },
    call: (req, res, message) => {
      if (++calls === 1) { req.socket.destroy(); return; }
      result(res, message, { content: [{ type: 'text', text: 'refreshed' }] });
    },
  });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  const [binding] = manager.listToolsForAgent();
  await expect(manager.callTool(binding, { query: 'x' }, active, () => {})).rejects.toBeInstanceOf(McpOutcomeUnknownError);
  await status(saved.id, 'disconnected');
  expect(manager.listServers()[0]).toMatchObject({
    status: 'disconnected', enabled: true, tools: [],
  });
  expect(lists).toBe(1);
  const stop = new AbortController();
  const waiting = manager.callTool(binding, { query: 2 }, stop.signal, () => {});
  const cancelled = expect(waiting).rejects.toMatchObject({ code: 'interrupted' });
  const invalid = expect(manager.callTool(binding, { query: 'x' }, active, () => {})).rejects.toThrow(/arguments/);
  let permitted = true;
  const revoked = expect(manager.callTool(binding, { query: 2 }, active, () => {
    if (!permitted) throw new Error('permission revoked');
  })).rejects.toThrow('permission revoked');
  const next = manager.callTool(binding, { query: 3 }, active, () => {});
  await vi.waitFor(() => expect(lists).toBe(2));
  await status(saved.id, 'recovering');
  permitted = false;
  stop.abort();
  await cancelled;
  secondList.release();
  await invalid;
  await revoked;
  expect(await next).toMatchObject({ content: [{ text: 'refreshed' }] });
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(2);
  expect(calls).toBe(2);
});

it('shares handshake retries only when the disconnected service is next accessed', async () => {
  let down = true;
  const remote = await fixture({ initializeStatus: () => down ? 503 : undefined });
  const other = await fixture();
  const broken = await add(remote.url, 'Broken');
  const healthy = await add(other.url, 'Healthy');
  await manager.connectServer(broken.id);
  await manager.connectServer(healthy.id);
  await status(healthy.id, 'connected');
  await status(broken.id, 'disconnected');
  const count = () => remote.requests.filter(request => request.method === 'initialize').length;
  expect(count()).toBe(3);
  expect(manager.listServers().find(server => server.id === broken.id)).toMatchObject({ enabled: true, tools: [] });
  await manager.waitForToolDiscovery(active, [healthy.id]);
  expect(count()).toBe(3);
  down = false;
  await Promise.all([
    manager.waitForToolDiscovery(active, [broken.id]),
    manager.waitForToolDiscovery(active, [broken.name]),
  ]);
  expect(count()).toBe(4);
  await status(broken.id, 'connected');
});

it('ends explicit offline failure without retrying or changing the enabled setting', async () => {
  const remote = await fixture();
  const saved = await add(remote.url);
  const offline = new TypeError('fetch failed', { cause: Object.assign(new Error('unreachable'), { code: 'ENETUNREACH' }) });
  const connect = vi.spyOn(McpClient.prototype, 'connect').mockRejectedValue(offline);
  await manager.connectServer(saved.id);
  await status(saved.id, 'disconnected');
  expect(connect).toHaveBeenCalledTimes(1);
  expect(manager.listServers()[0]).toMatchObject({ enabled: true, error: 'The network is unavailable.', tools: [] });
  connect.mockRestore();
  await manager.waitForToolDiscovery(active, [saved.id]);
  await status(saved.id, 'connected');
});

it('cancels recovery when the owning plugin pauses or removes the service', async () => {
  let down = false;
  let stream: ServerResponse | undefined;
  const remote = await fixture({
    stream: res => {
      if (down) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    initializeStatus: () => down ? 503 : undefined,
  });
  const saved = await add(remote.url);
  const { value: configs } = await new McpSettingsStore(directory).load();
  const owned = { ...configs[0], pluginId: 'fixture', enabled: true, connectRequested: true };
  await manager.syncPluginServices([owned], [{ id: 'fixture', enabled: true }]);
  await status(saved.id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  down = true;
  stream!.end();
  await status(saved.id, 'disconnected');
  const recovery = manager.waitForToolDiscovery(active, [saved.id]);
  const attempts = () => remote.requests.filter(request => request.method === 'initialize').length;
  await vi.waitFor(() => expect(attempts()).toBe(2));
  await manager.syncPluginServices([owned], [{ id: 'fixture', enabled: false }]);
  await recovery;
  expect(manager.listServers()[0]).toMatchObject({ enabled: true, pluginEnabled: false, status: 'disabled', tools: [] });
  await expect(manager.reconnectServer(saved.id)).rejects.toMatchObject({ statusCode: 409 });
  await expect(manager.setEnabled(saved.id, true)).rejects.toMatchObject({ statusCode: 409 });
  await expect(manager.startOAuth(saved.id, 'http://127.0.0.1:3000/api/mcp/oauth/callback')).rejects.toMatchObject({ statusCode: 409 });
  down = false;
  await manager.syncPluginServices([owned], [{ id: 'fixture', enabled: true }]);
  await status(saved.id, 'connected');
  await manager.syncPluginServices([], []);
  expect(manager.listServers()).toEqual([]);
  expect(manager.listToolsForAgent()).toEqual([]);
  expect(attempts()).toBe(3);
});

it('refreshes a live catalog sequentially and rejects obsolete bindings and arguments', async () => {
  const onToolsChanged = McpClient.prototype.onToolsChanged;
  let notifications = 0;
  const snapshots: McpToolCatalog[] = [];
  manager.subscribeToolCatalog(catalog => snapshots.push(catalog));
  vi.spyOn(McpClient.prototype, 'onToolsChanged').mockImplementation(function (this: McpClient, listener) {
    return onToolsChanged.call(this, () => { notifications++; listener(); });
  });
  const firstRefresh = gate();
  let catalog = [definition, { ...definition, name: 'lookup_other' }];
  let lists = 0;
  let stream: ServerResponse | undefined;
  const remote = await fixture({
    stream: res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    list: async () => {
      const tools = catalog;
      if (++lists === 2) await firstRefresh.waiting;
      return tools;
    },
  });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  const [lookup, other] = manager.listToolsForAgent();
  const notify = () => stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  notify();
  await vi.waitFor(() => expect(lists).toBe(2));
  catalog = [{
    ...definition, inputSchema: { ...definition.inputSchema, properties: { query: { type: 'integer' } } },
  }, { ...definition, name: 'new_tool' }];
  notify();
  notify();
  await vi.waitFor(() => expect(notifications).toBe(3));
  expect(lists).toBe(2);
  firstRefresh.release();
  await vi.waitFor(() => expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['lookup', 'new_tool']));
  await expect(manager.callTool(other, { query: 'old' }, active, () => {})).rejects.toThrow(/unavailable/);
  await expect(manager.callTool(lookup, { query: 'old' }, active, () => {})).rejects.toThrow(/arguments/);
  expect(remote.requests.filter(request => request.method === 'tools/call')).toHaveLength(0);
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(1);
  expect(lists).toBe(3);
  catalog = [...catalog, other.tool];
  notify();
  await vi.waitFor(() => expect(manager.listToolsForAgent()).toHaveLength(3));
  const renewed = manager.listToolsForAgent().find(binding => binding.tool.name === other.tool.name)!;
  await expect(manager.callTool(other, { query: 'old' }, active, () => {})).rejects.toThrow(/unavailable/);
  await expect(manager.callTool(renewed, { query: 'new' }, active, () => {})).resolves.toMatchObject({
    content: [{ text: 'found' }],
  });
  expect(remote.requests.filter(request => request.method === 'tools/call')).toHaveLength(1);
  expect(snapshots.map(({ remoteToolNames }) => remoteToolNames)).toEqual([
    ['lookup', 'lookup_other'], ['lookup', 'lookup_other'], ['lookup', 'new_tool'], ['lookup', 'new_tool', 'lookup_other'],
  ]);
  expect(snapshots[2]).toMatchObject({ serverId: saved.id, credentialRef: lookup.credentialRef });
  await manager.setEnabled(saved.id, false);
  expect(snapshots).toHaveLength(4);
});

it('queues a catalog refresh during first discovery and supports independent search cancellation', async () => {
  const initial = gate();
  let lists = 0;
  let stream: ServerResponse | undefined;
  const onToolsChanged = McpClient.prototype.onToolsChanged;
  const notified = gate();
  vi.spyOn(McpClient.prototype, 'onToolsChanged').mockImplementation(function (this: McpClient, listener) {
    return onToolsChanged.call(this, () => { listener(); notified.release(); });
  });
  const remote = await fixture({
    instructions: 'Directory lookup',
    stream: res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    list: async () => {
      if (++lists > 1) return [{ ...definition, name: 'ready_lookup' }];
      await initial.waiting;
      return [definition];
    },
  });
  const saved = await add(remote.url);
  expect(manager.listDiscoveryServers()).toEqual([]);
  await manager.connectServer(saved.id);
  expect(manager.listDiscoveryServers()).toEqual([{ id: saved.id, name: 'First' }]);
  const stop = new AbortController();
  const cancelled = expect(manager.waitForToolDiscovery(stop.signal)).rejects.toMatchObject({ code: 'interrupted' });
  stop.abort();
  await cancelled;
  await vi.waitFor(() => expect(stream).toBeDefined());
  stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  await notified.waiting;
  initial.release();
  await manager.waitForToolDiscovery(active);
  await vi.waitFor(() => expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['ready_lookup']));
  expect(manager.listDiscoveryServers()).toEqual([{ id: saved.id, name: 'First', instructions: 'Directory lookup' }]);
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(1);
});

it.each(['invalid list', 'storage failure'])('keeps the prior catalog when a live refresh encounters %s', async failure => {
  let catalog = [definition];
  let stream: ServerResponse | undefined;
  manager.subscribeToolCatalog(({ remoteToolNames }) => {
    if (remoteToolNames.includes('blocked_lookup')) throw new Error('Storage unavailable');
  });
  const remote = await fixture({
    stream: res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    list: () => catalog,
  });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  catalog = failure === 'invalid list' ? [definition, definition] : [{ ...definition, name: 'blocked_lookup' }];
  stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  await vi.waitFor(() => expect(manager.listServers()[0]).toMatchObject({ status: 'connected', error: expect.any(String) }));
  expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['lookup']);
  catalog = [{ ...definition, name: 'recovered_lookup' }];
  stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  await vi.waitFor(() => expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['recovered_lookup']));
  expect(manager.listServers()[0].error).toBeUndefined();
});

it('keeps declaration names owned by the same tools when a colliding tool is withdrawn', async () => {
  const first = { ...definition, name: 'find-page' };
  const second = { ...definition, name: 'find_page' };
  let catalog = [first, second];
  let stream: ServerResponse | undefined;
  const remote = await fixture({
    stream: res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    list: () => catalog,
  });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  const [, previous] = manager.listToolsForAgent();
  catalog = [second];
  stream!.write('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n');
  await vi.waitFor(() => expect(manager.listToolsForAgent()).toHaveLength(1));
  expect(manager.listToolsForAgent()[0].name).toBe(previous.name);
});

it.each(['exhaust', 'disable', 'shutdown'])('recovers an idle stream drop on access with bounded retries (%s)', async action => {
  let stream: ServerResponse | undefined;
  let down = false;
  const remote = await fixture({
    stream: res => {
      if (down) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
    initializeStatus: () => down ? 503 : undefined,
  });
  const saved = await add(remote.url);
  await manager.setEnabled(saved.id, true);
  await status(saved.id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  down = true;
  stream!.end();
  const count = () => remote.requests.filter(request => request.method === 'initialize').length;
  await status(saved.id, 'disconnected');
  expect(count()).toBe(1);
  const recovery = manager.waitForToolDiscovery(active, [saved.id]);
  await vi.waitFor(() => expect(count()).toBe(2));
  expect(manager.listServers()[0]).toMatchObject({ status: 'recovering', enabled: true });
  if (action === 'shutdown') {
    await manager.close();
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(count()).toBe(2);
    down = false;
    manager = new McpManager(directory);
    await manager.start();
    await status(saved.id, 'connected');
    expect(count()).toBe(3);
    return;
  }
  if (action === 'disable') {
    await manager.setEnabled(saved.id, false);
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(count()).toBe(2);
  } else {
    await status(saved.id, 'disconnected');
    expect(count()).toBe(4);
  }
  await recovery;
  expect(manager.listServers()[0]).toMatchObject({ enabled: action !== 'disable', hasCredential: true, tools: [] });
  await manager.close();
  down = false;
  manager = new McpManager(directory);
  await manager.start();
  await status(saved.id, action === 'disable' ? 'disabled' : 'connected');
  expect(count()).toBe(action === 'disable' ? 2 : 5);
});

it('preserves the switch and credential when the access token is rejected', async () => {
  const remote = await fixture({ rejectToken: () => true });
  const saved = await add(remote.url);
  await manager.setEnabled(saved.id, true);
  await status(saved.id, 'authorization_required');
  expect(manager.listServers()[0]).toMatchObject({
    enabled: true, hasCredential: true, error: 'The MCP service rejected its access token.', tools: [],
  });
  expect(remote.requests.filter(request => request.method === 'initialize')).toHaveLength(1);
});

it('bounds stalled discovery and discards its late tools', async () => {
  const list = gate();
  const remote = await fixture({ list: async () => { await list.waiting; return [definition]; } });
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const shorten = vi.spyOn(AbortSignal, 'timeout').mockImplementation(delay => timeout(delay === 15_000 ? 250 : delay));
  try {
    const saved = await add(remote.url);
    await manager.setEnabled(saved.id, true);
    await vi.waitFor(() => expect(remote.requests.some(request => request.method === 'tools/list')).toBe(true));
    await status(saved.id, 'disconnected');
    expect(manager.listServers()[0]).toMatchObject({ enabled: true, tools: [] });
    list.release();
    expect(manager.listToolsForAgent()).toEqual([]);
  } finally {
    list.release();
    shorten.mockRestore();
  }
});

it.each([false, true])('retries a confirmed expired tool request once (replacement also expires: %s)', async expiresAgain => {
  const remote = await fixture({ call: (req, res, message) => {
    if (req.headers['mcp-session-id'] === '1' || expiresAgain) { res.writeHead(404).end(); return; }
    result(res, message, { content: [{ type: 'text', text: 'renewed' }] });
  } });
  const saved = await add(remote.url);
  await manager.connectServer(saved.id);
  await status(saved.id, 'connected');
  const [binding] = manager.listToolsForAgent();
  const pending = manager.callTool(binding, { query: 'x' }, active, () => {});
  if (expiresAgain) await expect(pending).rejects.toThrow(/expired/);
  else expect(await pending).toMatchObject({ content: [{ text: 'renewed' }] });
  expect(remote.requests.filter(request => request.method === 'tools/call').map(request => request.session)).toEqual(['1', '2']);
});

it('validates OAuth callback path and issuer, cancels stale attempts, and exchanges only once', async () => {
  const remote = await fixture({ oauth: true });
  const saved = await manager.saveServer({ name: 'OAuth fixture', url: remote.url, authMode: 'oauth' });
  await manager.connectServer(saved.id);
  await status(saved.id, 'authorization_required');
  const base = 'http://127.0.0.1:3000/api/mcp/oauth/callback';
  const first = await manager.startOAuth(saved.id, base);
  expect(manager.listServers()[0]).toMatchObject({ attemptId: first.attemptId, status: 'authorizing' });
  expect(manager.listServers()[0]).not.toHaveProperty('authorizationResults');
  expect(await manager.startOAuth(saved.id, base)).toEqual(first);
  const firstQuery = new URL(first.authorizationUrl!).searchParams;
  const path = new URL(firstQuery.get('redirect_uri')!).pathname;
  const callback = (state: string, issuer = remote.origin) => new URLSearchParams({ state, code: 'fixture-code', iss: issuer });
  await manager.cancelOAuth(saved.id, first.attemptId);
  expect(await manager.finishOAuth(path, callback(firstQuery.get('state')!))).toBe(false);
  await status(saved.id, 'authorization_required');
  expect(manager.listServers()[0].enabled).toBe(true);

  const second = await manager.startOAuth(saved.id, base);
  expect(manager.listServers()[0]).toMatchObject({ attemptId: second.attemptId, authorizationResults: [
    { attemptId: first.attemptId, status: 'cancelled' },
  ] });
  const auth = new URL(second.authorizationUrl!);
  const state = auth.searchParams.get('state')!;
  expect(remote.registrations).toHaveLength(1);
  expect(await manager.finishOAuth(path + '/wrong', callback(state))).toBe(false);
  expect(await manager.finishOAuth(path, callback(state, 'https://wrong.test'))).toBe(false);
  const duplicate = callback(state);
  duplicate.append('state', state);
  expect(await manager.finishOAuth(path, duplicate)).toBe(false);
  expect(remote.exchanges).toHaveLength(0);
  expect(JSON.stringify(manager.listServers())).not.toContain(state);
  expect((await readFile(join(directory, 'mcp-auth.json'), 'utf8'))).not.toContain(state);

  expect((await Promise.all([
    manager.finishOAuth(path, callback(state)), manager.finishOAuth(path, callback(state)),
  ])).sort()).toEqual([false, true]);
  expect(remote.exchanges).toHaveLength(1);
  expect(createHash('sha256').update(remote.exchanges[0].get('code_verifier')!).digest('base64url'))
    .toBe(auth.searchParams.get('code_challenge'));
  await status(saved.id, 'connected');
  expect(manager.listServers()[0]).toMatchObject({ hasCredential: true, tools: [{ name: expect.stringContaining('lookup') }] });
  expect(manager.listServers()[0].authorizationResults).toEqual([
    { attemptId: first.attemptId, status: 'cancelled' }, { attemptId: second.attemptId, status: 'succeeded' },
  ]);
  expect(manager.listServers()[0].attemptId).toBeUndefined();
});

it('uses the SI GitHub App on the fixed callback and retains the plugin when consent is cancelled', async () => {
  const settings = new McpSettingsStore(directory);
  const config: StoredHttpMcpServer = {
    id: randomUUID(), credentialRef: randomUUID(), name: 'GitHub', enabled: true, connectRequested: true,
    url: GITHUB_ISSUES_MCP_URL, authMode: 'oauth', pluginId: 'github', pluginComponentId: 'github',
  };
  // Route the GitHub OAuth and MCP exchanges to a controlled fixture.
  vi.stubEnv('SI_GITHUB_MCP_CLIENT_ID', 'fixture-app');
  vi.stubEnv('SI_GITHUB_MCP_CLIENT_SECRET', 'fixture-secret');
  const exchanges: URLSearchParams[] = [];
  vi.stubGlobal('fetch', vi.fn(async (target: string | URL, init?: RequestInit) => {
    if (String(target) === 'https://github.com/login/oauth/access_token') {
      exchanges.push(new URLSearchParams(String(init?.body)));
      return Response.json({ token_type: 'bearer', access_token: 'fixture-user-token' });
    }
    expect(String(target)).toBe(GITHUB_ISSUES_MCP_URL);
    if (init?.method !== 'POST') return new Response(null, { status: 405 });
    if (new Headers(init.headers).get('authorization') !== 'Bearer fixture-user-token') return new Response(null, { status: 401 });
    const message = JSON.parse(String(init.body)) as Message;
    if (message.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = {
      initialize: { protocolVersion: '2025-11-25', serverInfo: { name: 'GitHub', version: '1' }, capabilities: { tools: {} } },
      'tools/list': { tools: [{ ...definition, name: 'issue_read' }] },
    }[message.method];
    return Response.json({ jsonrpc: '2.0', id: message.id, result });
  }));
  await manager.mutatePluginServices(() => settings.commitPluginChange(async state => {
    await settings.credentials.create(credentialBinding(config));
    state.servers.push(config);
    state.plugins.push({
      id: 'github', installationId: randomUUID(), enabled: true, disabledSkills: [], mcpServerIds: [config.id],
    });
  }));
  await status(config.id, 'authorization_required');
  const first = await manager.startOAuth(config.id, GITHUB_MCP_CALLBACK);
  const callback = new URL(GITHUB_MCP_CALLBACK);
  const query = new URL(first.authorizationUrl!).searchParams;
  expect(query.get('client_id')).toBe('fixture-app');
  expect(query.get('redirect_uri')).toBe(GITHUB_MCP_CALLBACK);
  const stale = new URLSearchParams({ state: query.get('state')!, code: 'stale' });
  await manager.cancelOAuth(config.id, first.attemptId);
  expect(await manager.finishOAuth(callback.pathname, stale)).toBe(false);
  expect(exchanges).toHaveLength(0);
  expect(manager.listServers()[0]).toMatchObject({
    enabled: true, pluginEnabled: true, status: 'authorization_required', tools: [],
  });
  const second = await manager.startOAuth(config.id, GITHUB_MCP_CALLBACK);
  const fresh = new URLSearchParams({ state: new URL(second.authorizationUrl!).searchParams.get('state')!, code: 'fresh' });
  expect(await manager.finishOAuth(callback.pathname, fresh)).toBe(true);
  await status(config.id, 'connected');
  expect(exchanges).toHaveLength(1);
  expect(exchanges[0].get('client_secret')).toBe('fixture-secret');
  expect(manager.listToolsForAgent().map(binding => binding.tool.name)).toEqual(['issue_read']);
});

async function startAuthorization(url: string) {
  const service = await manager.saveServer({ name: 'OAuth fixture', url, authMode: 'oauth' });
  await manager.connectServer(service.id);
  await status(service.id, 'authorization_required');
  return service.id;
}

async function callbackFor(id: string, issuer: string) {
  const attempt = await manager.startOAuth(id, 'http://127.0.0.1:3000/api/mcp/oauth/callback');
  const query = new URL(attempt.authorizationUrl!).searchParams;
  return {
    attemptId: attempt.attemptId,
    path: new URL(query.get('redirect_uri')!).pathname,
    query: new URLSearchParams({ code: 'fixture-code', state: query.get('state')!, iss: issuer }),
  };
}

it('expires browser authorization and rejects its late callback while retaining the switch', async () => {
  const remote = await fixture({ oauth: true });
  const id = await startAuthorization(remote.url);
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  try {
    const pending = await callbackFor(id, remote.origin);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await manager.finishOAuth(pending.path, pending.query)).toBe(false);
    expect(manager.listServers()[0].authorizationResults).toEqual([{ attemptId: pending.attemptId, status: 'expired' }]);
  } finally {
    vi.useRealTimers();
  }
  expect(manager.listServers()[0]).toMatchObject({ status: 'authorization_required', enabled: true, tools: [] });
  expect(remote.exchanges).toHaveLength(0);
});

it('requests OAuth again when access reveals that the remote grant expired', async () => {
  let stream: ServerResponse | undefined;
  let revoked = false;
  const remote = await fixture({
    oauth: true,
    rejectToken: () => revoked,
    stream: res => {
      if (revoked) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).flushHeaders();
      stream = res;
    },
  });
  const id = await startAuthorization(remote.url);
  const accepted = await callbackFor(id, remote.origin);
  expect(await manager.finishOAuth(accepted.path, accepted.query)).toBe(true);
  await status(id, 'connected');
  await vi.waitFor(() => expect(stream).toBeDefined());
  revoked = true;
  stream!.end();
  await status(id, 'disconnected');
  await manager.waitForToolDiscovery(active, [id]);
  await status(id, 'authorization_required');
  expect(manager.listServers()[0]).toMatchObject({ enabled: true, tools: [] });

  const declined = await callbackFor(id, remote.origin);
  const denied = new URLSearchParams(declined.query);
  denied.delete('code');
  denied.set('error', 'access_denied');
  expect(await manager.finishOAuth(declined.path, denied)).toBe(false);
  await status(id, 'authorization_required');
  expect(manager.listServers()[0]).toMatchObject({ enabled: true, error: 'MCP authorization was declined.' });
  expect(manager.listServers()[0].authorizationResults).toEqual([
    { attemptId: accepted.attemptId, status: 'succeeded' }, { attemptId: declined.attemptId, status: 'denied' },
  ]);
  expect(await manager.finishOAuth(declined.path, declined.query)).toBe(false);
  expect(remote.exchanges).toHaveLength(1);
});

it('does not claim OAuth success if tokens cannot be written and can authorize again', async () => {
  const remote = await fixture({ oauth: true });
  const id = await startAuthorization(remote.url);
  const { attemptId, path, query } = await callbackFor(id, remote.origin);
  const authFile = join(directory, 'mcp-auth.json');
  await chmod(authFile, 0o644);
  expect(await manager.finishOAuth(path, query)).toBe(false);
  await chmod(authFile, 0o600);
  await status(id, 'authorization_required');
  expect(manager.listServers()[0]).toMatchObject({ enabled: true, hasCredential: false });
  expect(manager.listServers()[0].authorizationResults).toEqual([{ attemptId, status: 'failed' }]);
  expect(await manager.finishOAuth(path, query)).toBe(false);
  const retry = await callbackFor(id, remote.origin);
  expect(await manager.finishOAuth(retry.path, retry.query)).toBe(true);
  await status(id, 'connected');
  expect(remote.exchanges).toHaveLength(2);
});

it('keeps a saved grant if tool discovery fails and reconnects without a browser', async () => {
  let failDiscovery = true;
  const list = gate();
  const remote = await fixture({ oauth: true, list: async () => {
    await list.waiting;
    return failDiscovery ? 'invalid' : [definition];
  } });
  const id = await startAuthorization(remote.url);
  const { attemptId, path, query } = await callbackFor(id, remote.origin);
  try {
    expect(await manager.finishOAuth(path, query)).toBe(true);
    expect(manager.listServers()[0]).toMatchObject({
      status: 'connecting', tools: [], authorizationResults: [{ attemptId, status: 'succeeded' }],
    });
  } finally { list.release(); }
  await status(id, 'connection_failed');
  expect(manager.listServers()[0]).toMatchObject({
    enabled: true, hasCredential: true, tools: [], authorizationResults: [{ attemptId, status: 'succeeded' }],
  });
  failDiscovery = false;
  await manager.reconnectServer(id);
  await status(id, 'connected');
  expect(remote.exchanges).toHaveLength(1);
});

it('retains a short bounded history of authorization results per service', async () => {
  const remote = await fixture({ oauth: true });
  const id = await startAuthorization(remote.url);
  const base = 'http://127.0.0.1:3000/api/mcp/oauth/callback';
  const attempts: string[] = [];
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    for (let count = 0; count < 9; count++) {
      const { attemptId } = await manager.startOAuth(id, base);
      attempts.push(attemptId);
      await manager.cancelOAuth(id, attemptId);
    }
    expect(manager.listServers()[0].authorizationResults?.map(result => result.attemptId)).toEqual(attempts.slice(1));
    vi.setSystemTime(Date.now() + 600_000);
    expect(manager.listServers()[0]).not.toHaveProperty('authorizationResults');
  } finally { vi.useRealTimers(); }
});

it('returns the attempt and a successful result when explicit authorization can refresh the existing grant', async () => {
  const remote = await fixture({ oauth: true, token: params => params.get('grant_type') === 'refresh_token'
    ? { access_token: 'refreshed', token_type: 'Bearer', expires_in: 600 }
    : { access_token: 'initial', token_type: 'Bearer', expires_in: 600, refresh_token: 'refresh' } });
  const id = await startAuthorization(remote.url);
  const first = await callbackFor(id, remote.origin);
  expect(await manager.finishOAuth(first.path, first.query)).toBe(true);
  await status(id, 'connected');
  await manager.setEnabled(id, false);
  vi.spyOn(McpClient.prototype, 'connect').mockRejectedValueOnce(new McpOAuthAuthorizationRequiredError());
  await manager.setEnabled(id, true);
  await status(id, 'authorization_required');

  const next = await manager.startOAuth(id, 'http://127.0.0.1:3000/api/mcp/oauth/callback');
  expect(next).toEqual({ attemptId: expect.any(String) });
  expect(manager.listServers()[0].authorizationResults).toEqual([
    { attemptId: first.attemptId, status: 'succeeded' }, { attemptId: next.attemptId, status: 'succeeded' },
  ]);
  await status(id, 'connected');
  expect(remote.exchanges.map(form => form.get('grant_type'))).toEqual(['authorization_code', 'refresh_token']);
});

it('refreshes the expired OAuth token in the current credential record, retaining its refresh token', async () => {
  const remote = await fixture({ oauth: true, token: params => params.get('grant_type') === 'refresh_token'
    ? { access_token: 'refreshed', token_type: 'Bearer', expires_in: 600 }
    : { access_token: 'initial', token_type: 'Bearer', expires_in: 1, refresh_token: 'refresh' } });
  const id = await startAuthorization(remote.url);
  const { path, query } = await callbackFor(id, remote.origin);
  const settingsFile = join(directory, 'mcp.json');
  const original = await readFile(settingsFile, 'utf8');
  expect(await manager.finishOAuth(path, query)).toBe(true);
  await status(id, 'connected');
  expect(remote.exchanges.map(form => form.get('grant_type'))).toEqual(['authorization_code', 'refresh_token']);
  expect(remote.requests.filter(request => request.method === 'tools/list').map(request => request.authorization))
    .toEqual(['Bearer refreshed']);
  expect(await readFile(settingsFile, 'utf8')).toBe(original);
  const stored = JSON.parse(await readFile(join(directory, 'mcp-auth.json'), 'utf8'));
  expect(stored.records).toEqual([expect.objectContaining({
    state: expect.objectContaining({ tokens: expect.objectContaining({ access_token: 'refreshed', refresh_token: 'refresh' }) }),
  })]);
});
