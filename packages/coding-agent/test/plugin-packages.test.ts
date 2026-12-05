import { createHash } from 'node:crypto';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { create } from 'tar';
import { afterEach, expect, test, vi } from 'vitest';
import { McpSettingsStore } from '../src/mcp/settings.js';
import { PluginCatalog } from '../src/plugins/catalog.js';
import { preparePluginPackage, readPluginPackage } from '../src/plugins/package.js';

let sandbox: string | undefined;
async function root() {
  sandbox = await mkdtemp(join(tmpdir(), 'si-plugin-test-'));
  return sandbox;
}
afterEach(async () => { if (sandbox) await rm(sandbox, { recursive: true, force: true }); });

async function save(path: string, content: unknown) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, typeof content === 'string' ? content : JSON.stringify(content));
}
const skill = (name: string) => `---\nname: ${name}\ndescription: Fixture skill\n---\nRead this skill\n`;
const schema = (type: string, version = '1.0.0') => `https://agent-plugins.org/schemas/${version}/${type}.schema.json`;

test('uses the Agent Plugins format in preference to a legacy manifest and skips individual invalid MCP declarations', async () => {
  const directory = await root();
  await save(join(directory, 'plugin.json'), { $schema: schema('plugin'), name: 'example' });
  await save(join(directory, '.codex-plugin', 'plugin.json'), { name: 'ignored' });
  await save(join(directory, '.mcp.json'), { mcpServers: { ignored: { url: 'https://ignored.example/mcp' } } });
  await save(join(directory, 'mcp.json'), { $schema: schema('mcp'), mcpServers: {
    valid: { type: 'streamable-http', url: 'https://valid.example/mcp' },
    invalid: { type: 'streamable-http', url: 'invalid' },
  } });
  await save(join(directory, 'skills', 'review', 'SKILL.md'), skill('review'));
  await save(join(directory, 'skills', 'group', 'nested', 'SKILL.md'), skill('nested'));

  await expect(readPluginPackage(directory, 'example')).resolves.toMatchObject({
    mcp: [{ id: 'valid', url: 'https://valid.example/mcp' }],
    skills: [{ name: 'review', id: 'skills/review/SKILL.md' }],
  });
  await save(join(directory, 'plugin.json'), { $schema: schema('plugin', '2.0.0'), name: 'example' });
  await expect(readPluginPackage(directory, 'example')).rejects.toThrow('Unsupported');
});

test('installs only the selected Github subdirectory and rejects links in the package', async () => {
  const directory = await root();
  const repo = join(directory, 'github-repo');
  const subtree = join(repo, 'plugins', 'example');
  await save(join(subtree, '.codex-plugin', 'plugin.json'), { name: 'example', skills: './guides' });
  await save(join(subtree, 'guides', 'review', 'SKILL.md'), skill('review'));
  if (process.platform !== 'win32') {
    await save(join(subtree, 'scripts', 'run.sh'), '#!/bin/sh');
    await chmod(join(subtree, 'scripts', 'run.sh'), 0o4755);
  }
  await save(join(repo, 'sibling.txt'), 'Do not unpack me');
  const archive = join(directory, 'archive.tgz');
  const entry = { id: 'example', source: { kind: 'github' as const, repository: 'example/repo', path: './plugins/example', revision: 'a'.repeat(40) } };
  const download: typeof fetch = async () => new Response(new Uint8Array(await readFile(archive)));

  await create({ cwd: directory, file: archive, gzip: true }, ['github-repo']);
  const installed = await preparePluginPackage(entry, directory, join(directory, 'installed'), { fetch: download });
  await expect(readFile(installed.contents.skills[0].path, 'utf8')).resolves.toContain('Read this skill');
  const installedRoot = join(directory, 'installed', installed.metadata.directory);
  await expect(readFile(join(installedRoot, 'sibling.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  if (process.platform !== 'win32') {
    expect((await stat(join(installedRoot, 'scripts', 'run.sh'))).mode & 0o7777).toBe(0o700);
    expect((await stat(installed.contents.skills[0].path)).mode & 0o7777).toBe(0o600);
  }

  await symlink('../../sibling.txt', join(subtree, 'escape'));
  await create({ cwd: directory, file: archive, gzip: true }, ['github-repo']);
  await expect(preparePluginPackage(entry, directory, join(directory, 'installed'), { fetch: download })).rejects.toThrow(/archive/i);
});

const bundledMarketRevision = 'a'.repeat(40);
const newMarketRevision = 'b'.repeat(40);
const marketCommitApi = 'https://api.github.com/repos/example/plugins/commits/main';
const pinnedMarketUrl = `https://raw.githubusercontent.com/example/plugins/${newMarketRevision}/.agents/plugins/marketplace.json`;

async function marketRoot() {
  const directory = await root();
  const repo = 'https://github.com/example/plugins.git';
  await save(join(directory, 'marketplace.json'), { name: 'si', plugins: [{
    name: 'sample', source: { source: 'git-subdir', url: repo, path: './plugins/sample', sha: bundledMarketRevision },
  }], markets: [{ url: repo, branch: 'main', plugins: ['sample'] }] });
  return directory;
}

function marketResponse() {
  return Response.json({ name: 'upstream', plugins: [
    { name: 'sample', source: { source: 'local', path: './plugins/new-sample' } },
    { name: 'unreviewed', source: { source: 'local', path: './plugins/unreviewed' } },
  ] });
}

test('uses the Git branch revision to refresh the market when GitHub REST is unavailable', async () => {
  const directory = await marketRoot();
  const requests: string[] = [];
  const options = {
    resolveGitHubCommit: async (repository: string, branch: string) => {
      expect([repository, branch]).toEqual(['example/plugins', 'main']);
      return newMarketRevision;
    },
    fetch: (async input => {
      requests.push(String(input));
      return String(input) === pinnedMarketUrl ? marketResponse() : new Response('', { status: 403 });
    }) satisfies typeof fetch,
  };
  const catalog = new PluginCatalog(directory, directory, options);
  await expect(catalog.entries()).resolves.toMatchObject([{ id: 'sample', source: { revision: bundledMarketRevision } }]);
  await catalog.refresh();
  await expect(catalog.entries()).resolves.toMatchObject([
    { id: 'sample', source: { revision: newMarketRevision, path: './plugins/new-sample' } },
  ]);
  expect(requests).toEqual([pinnedMarketUrl]);
});

test.each([
  ['Git lookup fails', async () => { throw new Error('Git unavailable'); }],
  ['Git returns a partial SHA', async () => 'b'.repeat(7)],
] as const)('falls back to the GitHub REST commit when %s', async (_name, resolveGitHubCommit) => {
  const directory = await marketRoot();
  const lookups: string[] = [];
  const options = {
    resolveGitHubCommit: async () => {
      lookups.push('git');
      return resolveGitHubCommit();
    },
    fetch: (async input => {
      lookups.push(String(input));
      if (String(input) === marketCommitApi) return Response.json({ sha: newMarketRevision });
      return String(input) === pinnedMarketUrl ? marketResponse() : new Response('', { status: 404 });
    }) satisfies typeof fetch,
  };
  const catalog = new PluginCatalog(directory, directory, options);
  await catalog.refresh();
  await expect(catalog.entries()).resolves.toMatchObject([
    { id: 'sample', source: { revision: newMarketRevision, path: './plugins/new-sample' } },
  ]);
  expect(lookups).toEqual(['git', marketCommitApi, pinnedMarketUrl]);
});

test('does not fetch the pinned market again when the saved revision still matches after restart', async () => {
  const directory = await marketRoot();
  const requests: string[] = [];
  const options = {
    resolveGitHubCommit: async () => newMarketRevision,
    fetch: (async input => {
      if (String(input) === marketCommitApi) return Response.json({ sha: newMarketRevision });
      requests.push(String(input));
      return String(input) === pinnedMarketUrl ? marketResponse() : new Response('', { status: 404 });
    }) satisfies typeof fetch,
  };
  const catalog = new PluginCatalog(directory, directory, options);
  await catalog.refresh();
  await catalog.refresh();
  const restarted = new PluginCatalog(directory, directory, options);
  await restarted.refresh();
  expect(requests).toEqual([pinnedMarketUrl]);
  await expect(restarted.entries()).resolves.toMatchObject([{ id: 'sample', source: { revision: newMarketRevision } }]);
});

test('keeps the valid market snapshot when both Git and GitHub REST fail', async () => {
  const directory = await marketRoot();
  let unavailable = false;
  const failedLookups: string[] = [];
  const options = {
    resolveGitHubCommit: async () => {
      if (unavailable) {
        failedLookups.push('git');
        throw new Error('Git unavailable');
      }
      return newMarketRevision;
    },
    fetch: (async input => {
      if (unavailable) {
        failedLookups.push(String(input));
        return new Response('', { status: 403 });
      }
      if (String(input) === marketCommitApi) return Response.json({ sha: newMarketRevision });
      return String(input) === pinnedMarketUrl ? marketResponse() : new Response('', { status: 404 });
    }) satisfies typeof fetch,
  };
  const catalog = new PluginCatalog(directory, directory, options);
  await catalog.refresh();
  unavailable = true;
  const restarted = new PluginCatalog(directory, directory, options);
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  try {
    await restarted.refresh();
  } finally {
    warning.mockRestore();
  }
  const freshCatalog = new PluginCatalog(directory, directory, options);
  await expect(freshCatalog.entries()).resolves.toMatchObject([
    { id: 'sample', source: { revision: newMarketRevision, path: './plugins/new-sample' } },
  ]);
  expect(failedLookups).toEqual(['git', marketCommitApi]);
});

test('migrates official records atomically while preserving same-address custom records', async () => {
  const directory = await root();
  const store = new McpSettingsStore(directory);
  const record = (id: string, credentialRef: string, pluginId?: string) => ({
    id, credentialRef, ...(pluginId ? { pluginId } : {}), name: pluginId ?? 'custom', url: 'https://mcp.vercel.com/', authMode: 'oauth' as const,
    enabled: true, connectRequested: true,
  });
  const old = record('1'.repeat(36), '2'.repeat(36), 'vercel');
  const notion = record('3'.repeat(36), '4'.repeat(36), 'notion');
  const custom = record('5'.repeat(36), '6'.repeat(36));
  await save(join(directory, 'mcp.json'), {version: 1, servers: [old, notion, custom]});
  await chmod(join(directory, 'mcp.json'), 0o600);

  const { value } = await store.loadPluginSettings();
  expect(value.servers).toEqual([notion, custom]);
  expect(value.plugins).toMatchObject([{ id: 'notion', enabled: true, mcpServerIds: [notion.id] }]);
  await store.commitPluginChange(state => { state.plugins[0].enabled = false; });
  await expect(new McpSettingsStore(directory).loadPluginSettings()).resolves.toMatchObject({
    value: { plugins: [{ id: 'notion', enabled: false }], servers: [notion, custom] },
  });
});

test('downloads only the pinned Git subtree and verifies each blob before publishing', async () => {
  const directory = await root();
  const revision = 'a'.repeat(40);
  const pluginsSha = 'b'.repeat(40);
  const subtreeSha = 'c'.repeat(40);
  const files = {
    '.codex-plugin/plugin.json': Buffer.from('{"name":"sample"}'),
    'skills/review/SKILL.md': Buffer.from(skill('review')),
    'run.sh': Buffer.from('#!/bin/sh'),
  };
  const tree = (contents: unknown[]) => Response.json({ truncated: false, tree: contents });
  const seen: string[] = [];
  let corrupt = false;
  let cdnAvailable = true;
  const gitBlobSha = (body: Buffer) =>
    createHash('sha1').update(`blob ${body.length}\0`).update(body).digest('hex');
  const download: typeof fetch = async (request, init) => {
    const address = String(request);
    seen.push(address);
    if (address.endsWith('/git/trees/' + revision)) {
      return tree([{ path: 'plugins', type: 'tree', mode: '040000', sha: pluginsSha }]);
    }
    if (address.endsWith('/git/trees/' + pluginsSha)) {
      return tree([{ path: 'sample', type: 'tree', mode: '040000', sha: subtreeSha }]);
    }
    if (address.endsWith('/git/trees/' + subtreeSha + '?recursive=1')) {
      return tree(Object.entries(files).map(([path, body]) => ({
        path, type: 'blob', mode: path === 'run.sh' ? '100755' : '100644', size: body.length, sha: gitBlobSha(body),
      })));
    }
    const file = Object.keys(files).find(key => address.endsWith(`/${revision}/plugins/sample/${key}`)) as keyof typeof files | undefined;
    if (file && !cdnAvailable) return new Response(null, { status: 404 });
    const blob = Object.values(files).find(body => address.endsWith('/git/blobs/' + gitBlobSha(body)));
    if (blob) expect(init?.headers).toEqual({ accept: 'application/vnd.github.raw+json' });
    const content = file ? files[file] : blob;
    if (!content) throw new Error('Unexpected GitHub request.');
    const bytes = Uint8Array.from(content);
    if (corrupt) bytes[0] ^= 1;
    return new Response(bytes);
  };
  const entry = { id: 'sample', source: { kind: 'github' as const, repository: 'example/repo', path: './plugins/sample', revision } };
  const installed = join(directory, 'installed');
  const published = await preparePluginPackage(entry, directory, installed, { fetch: download });
  expect(published.contents.skills).toMatchObject([{ name: 'review' }]);
  if (process.platform !== 'win32') {
    expect((await stat(join(installed, published.metadata.directory, 'run.sh'))).mode & 0o7777).toBe(0o700);
    expect((await stat(published.contents.skills[0].path)).mode & 0o7777).toBe(0o600);
  }
  expect(seen).toHaveLength(6);
  expect(seen.every(url => !url.includes('codeload.'))).toBe(true);

  cdnAvailable = false;
  await expect(preparePluginPackage(entry, directory, installed, { fetch: download })).resolves.toMatchObject({
    contents: { skills: [{ name: 'review' }] },
  });
  expect(seen.filter(url => url.includes('/git/blobs/'))).toHaveLength(3);

  corrupt = true;
  await expect(preparePluginPackage(entry, directory, installed, { fetch: download })).rejects.toThrow(/integrity/);
});
