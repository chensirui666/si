import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { create } from 'tar';
import { afterEach, expect, test, vi } from 'vitest';
import { McpManager } from '../src/mcp/manager.js';
import { credentialBinding, McpSettingsStore, type StoredHttpMcpServer } from '../src/mcp/settings.js';
import { PluginManager } from '../src/plugins/manager.js';
import { recoverPackageInstalls } from '../src/plugins/package-installation.js';

const initial = 'a'.repeat(40);
const next = 'b'.repeat(40);
const url = 'https://github.com/test/plugins.git';
const logo = '<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8"/></svg>';
let directory: string | undefined;
let current: { manager: PluginManager; mcp: McpManager } | undefined;
afterEach(async () => {
  await current?.manager.close();
  await current?.mcp.close();
  if (directory) await rm(directory, { recursive: true, force: true });
  current = undefined;
  directory = undefined;
  vi.unstubAllGlobals();
});

async function pendingPackageMarker(packageRoot: string, directory: string, pid: number, host = hostname()) {
  const marker = join(packageRoot, `.pending-${basename(directory).slice(-36)}.json`);
  await writeFile(marker, JSON.stringify({ pid, host, platform: process.platform, directory }), { mode: 0o600 });
  return marker;
}

async function fixture(nextAuth?: 'token') {
  directory = await mkdtemp(join(tmpdir(), 'si-plugin-manager-'));
  const applicationRoot = join(directory, 'app');
  const settingsDirectory = join(directory, 'settings');
  const store = new McpSettingsStore(settingsDirectory);
  const source = { source: 'git-subdir', url, path: './plugins/example', sha: initial };
  const initialMarket = {
    name: 'test',
    plugins: [{ name: 'example', source }],
    markets: [{ url, branch: 'main', plugins: ['example'] }],
  };
  await mkdir(applicationRoot);
  await writeFile(join(applicationRoot, 'marketplace.json'), JSON.stringify(initialMarket));

  async function artifact(revision: string, endpoint: string, authMode?: 'token') {
    const repo = 'fixture-' + revision;
    const plugin = join(applicationRoot, repo, 'plugins', 'example');
    await mkdir(join(plugin, '.codex-plugin'), { recursive: true });
    await mkdir(join(plugin, 'skills', 'guide'), { recursive: true });
    await mkdir(join(plugin, 'assets'), { recursive: true });
    await writeFile(join(plugin, 'assets', 'logo.svg'), logo);
    await writeFile(join(plugin, '.codex-plugin', 'plugin.json'), JSON.stringify({
      name: 'example', version: '1.0.0', interface: { logo: './assets/logo.svg' },
    }));
    await writeFile(join(plugin, 'skills', 'guide', 'SKILL.md'), `---\nname: guide\ndescription: Fixture guide\n---\n${revision}\n`);
    await writeFile(join(plugin, '.mcp.json'), JSON.stringify({ mcpServers: { example: { url: endpoint, authMode } } }));
    const archive = join(applicationRoot, repo + '.tgz');
    await create({ cwd: applicationRoot, file: archive, gzip: true }, [repo]);
    return new Uint8Array(await readFile(archive));
  }
  const a = await artifact(initial, 'https://old.example.test/mcp');
  const b = await artifact(next, 'https://new.example.test/mcp', nextAuth);
  const state = { available: true, selected: initial, nextDownload: undefined as (() => Promise<Response>) | undefined };
  vi.stubGlobal('fetch', vi.fn(async () => new Response('', { status: 401 })));
  const download = vi.fn<typeof fetch>(async request => {
    const address = String(request);
    if (address.startsWith('https://api.github.com/')) return Response.json({ sha: state.selected });
    if (address.startsWith('https://raw.githubusercontent.com/')) {
      return Response.json({ name: 'remote', plugins: [{ name: 'example', source: { source: 'local', path: './plugins/example' } }] });
    }
    if (!address.startsWith('https://codeload.github.com/')) throw new Error('Unexpected test request.');
    if (address.endsWith(initial)) return new Response(a);
    if (!state.available) return new Response('', { status: 503 });
    const deferred = state.nextDownload;
    state.nextDownload = undefined;
    return deferred ? await deferred() : new Response(b);
  });
  async function open() {
    const mcp = new McpManager(settingsDirectory);
    await mcp.start();
    const manager = new PluginManager(settingsDirectory, mcp, {
      applicationRoot, home: directory, fetch: download, resolveGitHubCommit: async () => state.selected,
    });
    current = { manager, mcp };
    return manager;
  }
  async function reopen() {
    await current?.manager.close();
    await current?.mcp.close();
    return open();
  }
  async function installed(manager: PluginManager, revision: string) {
    const [view] = await manager.listPlugins();
    expect(view?.package?.revision).toBe(revision);
    expect(view.installed).toBe(true);
    return view;
  }
  async function install(manager: PluginManager) {
    await manager.install('example');
    await vi.waitFor(() => installed(manager, initial));
  }
  return { open, reopen, install, installed, store, state, download, nextArchive: b, settingsDirectory };
}

test('a failed update keeps the old package and retries manually with new bindings while active tasks retain the old Skill', async () => {
  const { open, reopen, install, installed, store, state, settingsDirectory } = await fixture();
  await install(await open());
  const original = (await store.load()).value[0] as StoredHttpMcpServer;
  await store.credentials.updateOAuth(credentialBinding(original), { serverUrl: original.url });
  await store.setEnabled(original.id, false);

  state.selected = next;
  state.available = false;
  const manager = await reopen();
  const active = await manager.skillSnapshot();
  try {
    manager.start();
    await vi.waitFor(async () => expect((await installed(manager, initial)).update).toMatchObject({ status: 'failed', failure: 'download' }));
    expect((await store.load()).value[0]).toMatchObject({ id: original.id, credentialRef: original.credentialRef, enabled: false });
    await expect(store.credentials.load(credentialBinding(original))).resolves.toMatchObject({ state: { serverUrl: original.url } });
    const { package: registered } = (await store.loadPluginSettings()).value.plugins[0];
    if (!registered) throw new Error('Missing installed package');
    const oldMarker = await pendingPackageMarker(join(settingsDirectory, 'plugins'), registered.directory, process.pid);
    state.available = true;
    await manager.update('example');
    await vi.waitFor(() => installed(manager, next));
    const changed = (await store.load()).value[0] as StoredHttpMcpServer;
    expect(changed).toMatchObject({ id: original.id, enabled: false, url: 'https://new.example.test/mcp' });
    expect(changed.credentialRef).not.toBe(original.credentialRef);
    await expect(store.credentials.load(credentialBinding(changed))).resolves.not.toHaveProperty('state');
    await expect(store.credentials.load(credentialBinding(original))).rejects.toThrow(/missing/);

    const latest = await manager.skillSnapshot();
    try {
      await expect(stat(oldMarker)).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(active.pluginSkills[0].path, 'utf8')).resolves.toContain(initial);
      await expect(readFile(latest.pluginSkills[0].path, 'utf8')).resolves.toContain(next);
    } finally { latest.release(); }
  } finally { active.release(); }
  await vi.waitFor(async () => {
    await expect(readFile(active.pluginSkills[0].path, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

test('retries the package after restart even when the checked market commit stays the same', async () => {
  const { open, reopen, install, installed, state } = await fixture();
  await install(await open());
  state.selected = next;
  state.available = false;
  const firstCheck = await reopen();
  firstCheck.start();
  await vi.waitFor(async () => {
    const view = await installed(firstCheck, initial);
    expect(view.source.revision).toBe(next);
    expect(view.update?.status).toBe('failed');
  });
  state.available = true;
  const secondCheck = await reopen();
  secondCheck.start();
  await vi.waitFor(() => installed(secondCheck, next));
});

test('uninstall and reinstall invalidate a late update of the previous installation', async () => {
  const { open, reopen, install, installed, state, store, nextArchive } = await fixture();
  await install(await open());
  const oldId = (await store.loadPluginSettings()).value.plugins[0].installationId;
  state.selected = next;
  const oldDownload = Promise.withResolvers<Response>();
  const updateStarted = Promise.withResolvers<void>();
  state.nextDownload = () => {
    updateStarted.resolve();
    return oldDownload.promise;
  };
  const manager = await reopen();
  manager.start();
  try {
    await updateStarted.promise;
    await manager.uninstall('example');
    await manager.install('example');
    await vi.waitFor(() => installed(manager, next));
    const newId = (await store.loadPluginSettings()).value.plugins[0].installationId;
    expect(newId).not.toBe(oldId);
    oldDownload.resolve(new Response(nextArchive));
    await manager.close();
    expect((await store.loadPluginSettings()).value.plugins[0].installationId).toBe(newId);
    await installed(manager, next);
  } finally {
    oldDownload.resolve(new Response(nextArchive));
  }
});

test('preserves the service ID and requests a new token after a package changes its authentication method', async () => {
  const { open, reopen, install, installed, store, state } = await fixture('token');
  await install(await open());
  const original = (await store.load()).value[0] as StoredHttpMcpServer;
  state.selected = next;
  const manager = await reopen();
  manager.start();
  await vi.waitFor(() => installed(manager, next));
  const changed = (await store.load()).value[0] as StoredHttpMcpServer;
  expect(changed).toMatchObject({ id: original.id, enabled: true, authMode: 'token', url: 'https://new.example.test/mcp' });
  expect(changed.credentialRef).not.toBe(original.credentialRef);
  await vi.waitFor(() => expect(current?.mcp.listServers()[0]).toMatchObject({
    id: original.id, status: 'authorization_required', hasCredential: false,
  }));
});

test('keeps directory URLs for installed remote plugins and can serve their same-revision assets offline', async () => {
  const { open, install, installed, download } = await fixture();
  const manager = await open();
  const [before] = await manager.listPlugins();
  expect(before.logoUrl).toMatch(/^\/api\/plugins\/example\/assets\/logo\?v=/);
  expect(download).not.toHaveBeenCalled();
  await install(manager);
  const after = await installed(manager, initial);
  expect(after.logoUrl).toBe(before.logoUrl);
  const requests = download.mock.calls.length;
  await expect(manager.pluginImage('example', 'logo')).resolves.toMatchObject({
    bytes: Buffer.from(logo), contentType: 'image/svg+xml',
  });
  expect(download).toHaveBeenCalledTimes(requests);
});

test('startup recovers packages abandoned before and after final rename and preserves live or registered packages', async () => {
  const { open, reopen, install, store, settingsDirectory } = await fixture();
  await install(await open());
  await current?.manager.close();

  const packageRoot = join(settingsDirectory, 'plugins');
  const { package: registered } = (await store.loadPluginSettings()).value.plugins[0];
  if (!registered) throw new Error('Missing installed package');
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 3_000 });
  expect(child.status).toBe(0);

  async function packageFiles(state: 'staging' | 'final', pid: number, host?: string) {
    const id = randomUUID();
    const target = `example/${initial}-${id}`;
    const path = join(packageRoot, state === 'staging' ? `.staging-${id}` : target);
    const marker = await pendingPackageMarker(packageRoot, target, pid, host);
    await mkdir(path, { recursive: true });
    await writeFile(join(path, 'payload'), state);
    return { path, marker };
  }
  const staging = await packageFiles('staging', child.pid);
  const published = await packageFiles('final', child.pid);
  const liveStaging = await packageFiles('staging', process.pid);
  const livePublished = await packageFiles('final', process.pid);
  const differentHost = await packageFiles('staging', child.pid, 'other-' + hostname());
  const committedMarker = await pendingPackageMarker(packageRoot, registered.directory, child.pid);
  const legacy = join(packageRoot, '.staging-legacy');
  await mkdir(legacy);
  const outside = join(settingsDirectory, 'outside');
  await mkdir(outside);
  await writeFile(join(outside, 'payload'), 'outside');
  let linkedStage: string | undefined;
  if (process.platform !== 'win32') {
    const id = randomUUID();
    await pendingPackageMarker(packageRoot, `example/${initial}-${id}`, child.pid);
    linkedStage = join(packageRoot, '.staging-' + id);
    await symlink(outside, linkedStage, 'dir');
  }

  const restarted = await reopen();
  restarted.start();
  await vi.waitFor(async () => {
    for (const path of [staging.path, staging.marker, published.path, published.marker, committedMarker]) {
      await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });
  await expect(stat(join(packageRoot, registered.directory))).resolves.toBeDefined();
  await expect(stat(legacy)).resolves.toBeDefined();
  await expect(readFile(join(liveStaging.path, 'payload'), 'utf8')).resolves.toBe('staging');
  await expect(readFile(join(livePublished.path, 'payload'), 'utf8')).resolves.toBe('final');
  await expect(readFile(join(differentHost.path, 'payload'), 'utf8')).resolves.toBe('staging');
  await expect(readFile(join(outside, 'payload'), 'utf8')).resolves.toBe('outside');
  if (linkedStage) expect((await lstat(linkedStage)).isSymbolicLink()).toBe(true);
});

test('startup recovery leaves a concurrent installer in control of its staging directory', async () => {
  const { open, install, installed, state, settingsDirectory, nextArchive } = await fixture();
  const installer = await open();
  const installerMcp = current?.mcp;
  const download = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  try {
    await install(installer);
    state.selected = next;
    state.nextDownload = () => {
      started.resolve();
      return download.promise;
    };
    installer.start();
    await started.promise;
    const packageRoot = join(settingsDirectory, 'plugins');
    const staging = (await readdir(packageRoot)).find(name => name.startsWith('.staging-'));
    expect(staging).toBeDefined();
    const marker = join(packageRoot, staging!.replace('.staging-', '.pending-') + '.json');
    expect(JSON.parse(await readFile(marker, 'utf8'))).toMatchObject({ pid: process.pid });

    const recovery = await open();
    await recovery.recoverPackages();
    await expect(stat(join(packageRoot, staging!))).resolves.toBeDefined();
    await expect(stat(marker)).resolves.toBeDefined();
    download.resolve(new Response(nextArchive));
    await vi.waitFor(() => installed(installer, next));
    await installer.close();
    await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    download.resolve(new Response(nextArchive));
    await installer.close();
    await installerMcp?.close();
  }
});

test('requires an exited installer before reading references for recovery', async () => {
  const { settingsDirectory } = await fixture();
  const packageRoot = join(settingsDirectory, 'plugins');
  const generation = `example/${initial}-${randomUUID()}`;
  const staleGeneration = `example/${initial}-${randomUUID()}`;
  await mkdir(join(packageRoot, generation), { recursive: true });
  await mkdir(join(packageRoot, staleGeneration));
  const child = spawnSync(process.execPath, ['-e', ''], { timeout: 3_000 });
  expect(child.status).toBe(0);
  await pendingPackageMarker(packageRoot, staleGeneration, child.pid);

  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  await once(owner, 'spawn');
  const exited = once(owner, 'exit');
  try {
    const marker = await pendingPackageMarker(packageRoot, generation, owner.pid!);
    await recoverPackageInstalls(packageRoot, async () => {
      owner.kill();
      await exited;
      return [];
    });
    await expect(stat(marker)).resolves.toBeDefined();
    await expect(stat(join(packageRoot, generation))).resolves.toBeDefined();
    await expect(stat(join(packageRoot, staleGeneration))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally {
    if (owner.exitCode === null && owner.signalCode === null) owner.kill();
    await exited;
  }
});
