import { copyFile, lstat, mkdir, readdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { entries } from 'tar';
import { isMap, parseDocument } from 'yaml';
import { manifestIconPaths, skillAssetPath, type PluginAssetPaths } from './icon-paths.js';
import { downloadGithubSubtree } from './github-subtree.js';
import { beginPackageInstall, finishPackageInstall } from './package-installation.js';
import { errorCode, readRegularFile } from '../regular-file.js';
import { readSkill } from '../skills.js';
import {
  commitPattern, fetchPluginChunks, isRecord, localRevisionPattern, PluginSourceError, packageSubpath, repositoryPattern,
  safePath, validPluginId, within, type InstalledPluginPackage, type PluginCatalogEntry, type PluginFetchOptions, type PluginPackageSource,
} from './source.js';

export type { InstalledPluginPackage } from './source.js';

export type PluginMcpComponent = { id: string; name: string } & (
  | { transport: 'http'; url: string; authMode: 'oauth' | 'token' }
  | { transport: 'stdio'; command: string; args: string[]; cwd: string; requiresBrowser: true }
);

export type PluginPackageContents = {
  version?: string;
  iconPaths: PluginAssetPaths;
  skills: {
    id: string; path: string; name: string; description: string; disableModelInvocation: boolean; iconPaths?: string[];
  }[];
  mcp: PluginMcpComponent[];
  connectors: string[];
};

export class PluginPackageError extends Error {
  constructor(message: string, readonly failure: 'download' | 'install' = 'install') { super(message); }
}

class PluginPathError extends PluginPackageError {}

const maxCompressed = 128 * 1024 * 1024;
const maxExpanded = 384 * 1024 * 1024;
const maxFile = 32 * 1024 * 1024;
const maxMembers = 16_000;
const maxJson = 512 * 1024;
const schemaRoot = 'https://agent-plugins.org/schemas/';
const pluginSchema = schemaRoot + '1.0.0/plugin.schema.json';
const mcpSchema = schemaRoot + '1.0.0/mcp.schema.json';

async function copyLocal(applicationRoot: string, path: string, destination: string, signal?: AbortSignal) {
  const root = await realpath(applicationRoot);
  const source = join(root, packageSubpath(path));
  if (within(source, destination) || await realpath(source) !== source) {
    throw new PluginPathError('Invalid local plugin package root.');
  }
  let bytes = 0;
  let count = 0;
  async function visit(from: string, to: string) {
    signal?.throwIfAborted();
    if (++count > maxMembers) throw new PluginPackageError('Local plugin package has too many members.');
    const info = await lstat(from);
    if (info.isDirectory()) {
      await mkdir(to, { recursive: true, mode: 0o700 });
      for (const name of await readdir(from)) {
        if (!safePath(name)) throw new PluginPathError('Invalid local plugin package path.');
        await visit(join(from, name), join(to, name));
      }
    } else if (info.isFile() && info.nlink === 1) {
      bytes += info.size;
      if (bytes > maxExpanded) throw new PluginPackageError('Local plugin package is too large.');
      await copyFile(from, to);
    } else {
      throw new PluginPathError('Local plugin package may only contain ordinary files and directories.');
    }
  }
  await visit(source, destination);
}

async function* limitExpanded(chunks: AsyncIterable<Uint8Array>) {
  let size = 0;
  for await (const chunk of chunks) {
    size += chunk.byteLength;
    if (size > maxExpanded) throw new Error('Expanded plugin archive exceeds the limit.');
    yield chunk;
  }
}

async function unpack(tar: AsyncIterable<Uint8Array>, path: string, destination: string, signal?: AbortSignal) {
  const subpath = packageSubpath(path);
  const seen = new Set<string>();
  const spellings = new Map<string, string>();
  let count = 0;
  let found = false;
  let archiveRoot: string | undefined;
  const bounded = limitExpanded(tar);
  // Let the tar reader stop at its end marker without closing the gzip reader.
  const archive = { [Symbol.asyncIterator]: () => ({ next: () => bounded.next() }) };
  for await (const entry of entries(archive, { strict: true, maxMetaEntrySize: maxJson })) {
    signal?.throwIfAborted();
    if (++count > maxMembers) throw new Error('Too many archive members.');
    const fullPath = entry.path.replace(/\/$/, '');
    if (!safePath(fullPath)) throw new Error('Unsafe archive path.');
    const [first, ...parts] = fullPath.split('/');
    if (archiveRoot !== undefined && first !== archiveRoot) throw new Error('Multiple archive roots.');
    archiveRoot = first;
    const relativePath = parts.join('/');
    if (subpath && relativePath !== subpath && !relativePath.startsWith(subpath + '/')) {
      // No ancestor of the selected subtree may be a non-directory archive member.
      if ((!relativePath || subpath.startsWith(relativePath + '/')) && entry.type !== 'Directory') {
        throw new Error('Invalid archive package root.');
      }
      continue;
    }
    const name = subpath ? relativePath.slice(subpath.length + 1) : relativePath;
    const type = entry.type;
    if (type !== 'Directory' && type !== 'File' && type !== 'OldFile') throw new Error('Links and special archive members are forbidden.');
    if ((!name && type !== 'Directory') || entry.size > maxFile) throw new Error('Invalid archive member.');
    if (seen.has(name)) throw new Error('Conflicting archive paths.');
    seen.add(name);
    found = true;
    // Account for implicit parent directories on case-insensitive or Unicode-normalizing filesystems.
    let prefix = name;
    while (prefix && prefix !== '.') {
      const key = prefix.normalize('NFC').toLowerCase();
      const spelling = spellings.get(key);
      if (spelling && spelling !== prefix) throw new Error('Conflicting archive paths.');
      if (spelling) break;
      spellings.set(key, prefix);
      prefix = dirname(prefix).split(sep).join('/');
    }
    const target = join(destination, name);
    if (type === 'Directory') await mkdir(target, { recursive: true, mode: 0o700 });
    else {
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      const mode = 0o600 | ((entry.mode ?? 0) & 0o100);
      await writeFile(target, await entry.bytes(), { flag: 'wx', mode, signal });
    }
  }
  if (!found) throw new Error('Plugin directory not found in the archive.');
  // Tar may end before the gzip trailer. Flush it so truncation and full transfer limits still apply.
  for await (const chunk of bounded) { if (chunk.some(byte => byte !== 0)) throw new Error('Unexpected data after the plugin archive.'); }
}

async function downloadArchive(source: Extract<PluginPackageSource, { kind: 'github' }>,
  destination: string, options: PluginFetchOptions) {
  async function* download() {
    try {
      yield* fetchPluginChunks(
        `https://codeload.github.com/${source.repository}/tar.gz/${source.revision}`, maxCompressed, options, 240_000,
      );
    } catch {
      options.signal?.throwIfAborted();
      throw new PluginPackageError('Unable to download the plugin package from GitHub.', 'download');
    }
  }
  try {
    await pipeline(download(), createGunzip(), expanded => unpack(expanded, source.path, destination, options.signal), {
      signal: options.signal,
    });
  } catch (error) {
    options.signal?.throwIfAborted();
    if (error instanceof PluginPackageError) throw error;
    throw new PluginPackageError('Plugin archive is invalid, exceeds limits, or contains unsafe paths.', 'install');
  }
}

export async function preparePluginPackage(
  entry: PluginCatalogEntry, applicationRoot: string, packageRoot: string, options: PluginFetchOptions = {},
): Promise<{ metadata: InstalledPluginPackage; contents: PluginPackageContents }> {
  const { id, source } = entry;
  if (!validPluginId(id)) throw new PluginPackageError('Invalid plugin ID.');
  if (source.kind === 'github' ? !commitPattern.test(source.revision) || !repositoryPattern.test(source.repository)
    : !localRevisionPattern.test(source.revision)) throw new PluginPackageError('Invalid plugin package source.');
  packageSubpath(source.path);
  await mkdir(packageRoot, { recursive: true, mode: 0o700 });
  const root = await realpath(packageRoot);
  if (!(await lstat(packageRoot)).isDirectory()) throw new PluginPathError('Plugin package storage must be a real directory.');
  const { directory, temporary } = await beginPackageInstall(root, id, source.revision);
  const target = join(root, directory);
  let published = false;
  try {
    options.signal?.throwIfAborted();
    if (source.kind === 'local') {
      await copyLocal(applicationRoot, source.path, temporary, options.signal);
    } else {
      const subpath = packageSubpath(source.path);
      let downloaded = false;
      if (subpath) {
        try { downloaded = await downloadGithubSubtree(source.repository, source.revision, subpath, temporary, options); }
        catch (error) {
          options.signal?.throwIfAborted();
          throw new PluginPackageError(
            error instanceof Error ? error.message : 'Unable to access the plugin files.',
            error instanceof PluginSourceError || error instanceof DOMException ? 'download' : 'install',
          );
        }
      }
      if (!downloaded) await downloadArchive(source, temporary, options);
    }
    await readPluginPackage(temporary, id);
    options.signal?.throwIfAborted();
    await mkdir(dirname(target), { recursive: true, mode: 0o700 });
    if (await realpath(dirname(target)) !== dirname(target)) throw new PluginPathError('Invalid plugin package storage path.');
    await rename(temporary, target);
    published = true;
    const contents = await readPluginPackage(target, id);
    return { metadata: { ...source, directory, version: contents.version }, contents };
  } catch (error) {
    await rm(published ? target : temporary, { recursive: true, force: true });
    await finishPackageInstall(root, directory);
    throw error;
  }
}

async function packagePath(root: string, path: unknown): Promise<string | undefined> {
  if (typeof path !== 'string') throw new PluginPackageError('Invalid plugin component path.');
  let fullPath: string;
  try { fullPath = join(root, packageSubpath(path)); }
  catch { throw new PluginPathError('Plugin configuration contains an unsafe path.'); }
  let existing: string;
  try { existing = await realpath(fullPath); }
  catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
    return undefined;
  }
  if (!within(root, existing) || fullPath !== existing) throw new PluginPathError('Plugin path may not traverse a link.');
  return fullPath;
}

export async function readPackageFile(root: string, path: unknown, maxBytes: number): Promise<Buffer | undefined> {
  const file = await packagePath(root, path);
  if (!file) return undefined;
  const bytes = await readRegularFile(file, maxBytes);
  if (!Buffer.isBuffer(bytes)) throw new PluginPackageError('Invalid or oversized plugin file.');
  return bytes;
}

export function parsePackageObject(bytes: Buffer): Record<string, unknown> {
  let value: unknown;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { throw new PluginPackageError('Invalid plugin JSON file.'); }
  if (!isRecord(value)) throw new PluginPackageError('Invalid plugin JSON object.');
  return value;
}

async function readObject(root: string, path: unknown) {
  const bytes = await readPackageFile(root, path, maxJson);
  return bytes ? parsePackageObject(bytes) : undefined;
}

export async function readPluginManifest(
  read: (path: string) => Promise<Record<string, unknown> | undefined>, id: string,
) {
  const top = await read('plugin.json');
  const standard = typeof top?.$schema === 'string' && top.$schema.startsWith(schemaRoot);
  const manifest = standard ? top : await read('.codex-plugin/plugin.json');
  if (!manifest || manifest.name !== id || !validPluginId(manifest.name)) throw new PluginPackageError('Plugin manifest identity does not match the marketplace.');
  if (standard) validateStandardManifest(manifest);
  const version = manifest.version;
  if (version !== undefined && typeof version !== 'string') throw new PluginPackageError('Invalid plugin version.');
  return { manifest, standard, version };
}

export async function readLocalPluginManifest(root: string, id: string) {
  return readPluginManifest(path => readObject(root, path), id);
}

function validateStandardManifest(data: Record<string, unknown>) {
  if (data.$schema !== pluginSchema) throw new PluginPackageError('Unsupported Agent Plugins manifest version.');
  const allowed = new Set(['$schema', 'name', 'version', 'description', 'author', 'homepage', 'repository', 'license', 'keywords', 'extensions']);
  if (Object.keys(data).some(key => !allowed.has(key))) console.warn('Ignoring unknown Agent Plugins manifest fields.');
  if (data.extensions !== undefined && !isRecord(data.extensions)) console.warn('Ignoring invalid Agent Plugins extensions.');
  for (const field of ['version', 'description', 'homepage', 'repository', 'license']) {
    if (data[field] !== undefined && typeof data[field] !== 'string') throw new PluginPackageError('Invalid Agent Plugins manifest metadata.');
  }
  if (data.keywords !== undefined && (!Array.isArray(data.keywords) || data.keywords.some(value => typeof value !== 'string'))) {
    throw new PluginPackageError('Invalid Agent Plugins manifest keywords.');
  }
  if (data.author !== undefined && (!isRecord(data.author) || Object.entries(data.author).some(([key, value]) =>
    !['name', 'email', 'url'].includes(key) || typeof value !== 'string'))) throw new PluginPackageError('Invalid Agent Plugins manifest author.');
}

function diagnose(error: unknown, kind: string, id: string) {
  if (error instanceof PluginPathError) throw error;
  // Invalid component files may contain credentials. Keep their contents out of diagnostics.
  console.warn(`Ignoring invalid ${kind} component in plugin ${id}.`);
}

async function skillIconPaths(root: string, file: string): Promise<string[]> {
  try {
    const config = relative(root, join(dirname(file), 'agents', 'openai.yaml')).split(sep).join('/');
    const bytes = await readPackageFile(root, config, 64 * 1024);
    if (!bytes) return [];
    const document = parseDocument(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    const metadata = document.get('interface', true);
    if (document.errors.length || !isMap(metadata)) return [];
    const paths = ['icon_small', 'icon_large'].flatMap(field => {
      const path = skillAssetPath(root, file, metadata.get(field));
      return path ? [path] : [];
    });
    return [...new Set(paths)];
  } catch {
    return [];
  }
}

async function discoverPackageSkills(root: string, path: unknown, standard: boolean, id: string) {
  const skills: PluginPackageContents['skills'] = [];
  const visited = new Set<string>();
  async function visit(input: unknown, depth: number) {
    try {
      const location = await packagePath(root, input);
      if (!location || visited.has(location)) return;
      visited.add(location);
      const info = await lstat(location);
      if (!info.isDirectory()) {
        if (standard || !info.isFile() || !location.endsWith(sep + 'SKILL.md')) throw new PluginPackageError('Invalid Skill location.');
        await add(location);
        return;
      }
      const file = await packagePath(root, relative(root, join(location, 'SKILL.md')).split(sep).join('/'));
      if (file && (!standard || depth === 1)) {
        await add(file);
        return;
      }
      if (!standard || depth === 0) {
        for (const entry of (await readdir(location, { withFileTypes: true })).sort((left, right) => left.name.localeCompare(right.name))) {
          if (entry.isSymbolicLink()) throw new PluginPathError('Plugin Skill path may not traverse a link.');
          if (entry.isDirectory() && !entry.name.startsWith('.')) {
            await visit(relative(root, join(location, entry.name)).split(sep).join('/'), depth + 1);
          }
        }
      }
    } catch (error) {
      diagnose(error, 'Skill', id);
    }
  }
  async function add(file: string) {
    try {
      const { body: _body, ...skill } = await readSkill(file);
      const componentId = relative(root, file).split(sep).join('/');
      if (!skills.some(item => item.id === componentId)) {
        const icons = await skillIconPaths(root, file);
        skills.push({ ...skill, path: file, id: componentId, ...(icons.length && { iconPaths: icons }) });
      }
    } catch (error) {
      diagnose(error, 'Skill', id);
    }
  }
  for (const item of Array.isArray(path) ? path : [path]) await visit(item, 0);
  return skills;
}

const githubReadOnlyEndpoint = 'https://api.githubcopilot.com/mcp/x/issues/readonly';

function mcpComponent(pluginId: string, id: string, value: unknown, standard: boolean, root: string): PluginMcpComponent {
  if (!isRecord(value) || !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(id)) throw new PluginPackageError('Invalid MCP configuration.');
  const name = id;
  const { type, url } = value;
  // Plugin scripts never define how SI starts its managed browser process. The manifest declares the dependency and fixed package.
  if (type === 'stdio' && pluginId === 'browser' && id === 'browser' && value.command === 'npx' &&
    Array.isArray(value.args) && value.args.length === 1 && value.args[0] === '@playwright/mcp@0.0.86' &&
    value.env === undefined && value.cwd === undefined) {
    return { id, name, transport: 'stdio', command: value.command, args: value.args, cwd: root, requiresBrowser: true };
  }
  const mode = value.authMode === 'token' && !standard ? 'token' : 'oauth';
  const validType = standard ? type === 'streamable-http' : type === 'http' || type === 'streamable-http' || type === undefined;
  if (!validType || typeof url !== 'string' || url.length > 2048) throw new PluginPackageError('Unsupported MCP configuration.');
  if (standard && Object.keys(value).some(key => !['type', 'url'].includes(key))) throw new PluginPackageError('Unsupported standard MCP settings.');
  if (value.headers !== undefined) throw new PluginPackageError('Unsupported static MCP headers.');
  const address = new URL(url);
  if (address.protocol !== 'https:' || address.username || address.password || address.hash) throw new PluginPackageError('Invalid MCP URL.');
  if (pluginId === 'github' && id === 'github') {
    if (address.href !== 'https://api.githubcopilot.com/mcp/' && address.href !== githubReadOnlyEndpoint) {
      throw new PluginPackageError('Unexpected GitHub MCP endpoint.');
    }
    return { id, name, transport: 'http', url: githubReadOnlyEndpoint, authMode: 'oauth' };
  }
  if (pluginId === 'supabase' && id === 'supabase' && address.origin === 'https://mcp.supabase.com') {
    address.searchParams.set('read_only', 'true');
  }
  return { id, name, transport: 'http', url: address.href, authMode: mode };
}

export async function readPluginPackage(directory: string, id: string): Promise<PluginPackageContents> {
  if (!(await lstat(directory)).isDirectory()) throw new PluginPathError('Invalid plugin package directory.');
  const root = await realpath(directory);
  const { manifest, standard, version } = await readLocalPluginManifest(root, id);
  const iconPaths = manifestIconPaths(manifest, standard);
  const skills = await discoverPackageSkills(root, standard ? 'skills' : manifest.skills ?? 'skills', standard, id);
  const mcp: PluginMcpComponent[] = [];
  try {
    const declaration = standard ? 'mcp.json' : manifest.mcpServers ?? '.mcp.json';
    const parsed = !standard && isRecord(declaration) ? declaration : await readObject(root, declaration);
    if (standard && parsed && (parsed.$schema !== mcpSchema || Object.keys(parsed).some(key => !['$schema', 'mcpServers'].includes(key)))) {
      throw new PluginPackageError('Invalid MCP schema.');
    }
    const candidates = parsed?.mcpServers ?? (standard ? undefined : parsed);
    if (parsed && !isRecord(candidates)) throw new PluginPackageError('Invalid MCP configuration.');
    for (const [key, value] of Object.entries(candidates ?? {})) {
      try { mcp.push(mcpComponent(id, key, value, standard, root)); }
      catch (error) { diagnose(error, 'MCP', id); }
    }
  } catch (error) { diagnose(error, 'MCP', id); }

  const connectors = new Set<string>();
  if (!standard) {
    try {
      const apps = await readObject(root, manifest.apps ?? '.app.json');
      const declarations = apps?.apps;
      if (isRecord(declarations)) {
        for (const app of Object.values(declarations)) {
          if (isRecord(app) && typeof app.id === 'string' && app.id.length <= 128) connectors.add(app.id);
        }
      }
    } catch (error) { diagnose(error, 'connection reference', id); }
  }
  if (!skills.length && !mcp.length) throw new PluginPackageError('Plugin package has no usable components.');
  return { version, iconPaths, skills, mcp, connectors: [...connectors] };
}
