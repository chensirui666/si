import { execFile } from 'node:child_process';
import { devNull } from 'node:os';
import { setTimeout as pause } from 'node:timers/promises';
import { isAbsolute, parse, relative, sep } from 'node:path';
import { promisify } from 'node:util';
import type { PluginAssetPaths } from './icon-paths.js';

export type PluginPackageSource =
  | { kind: 'local'; path: string; revision: string }
  | { kind: 'github'; repository: string; path: string; revision: string };

export type InstalledPluginPackage = PluginPackageSource & { directory: string; version?: string };
export type PluginCatalogEntry = {
  id: string;
  source: PluginPackageSource;
  category?: string;
  publisher?: string;
  title?: string;
  description?: string;
  iconPaths?: PluginAssetPaths;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const pluginIdPattern = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
export const repositoryPattern = /^[\w-]+\/[\w.-]+$/;
export const commitPattern = /^[0-9a-f]{40}$/;
export const localRevisionPattern = /^[0-9A-Za-z][0-9A-Za-z._-]{0,79}$/;

const runGit = promisify(execFile);
// Background refresh should use an installed Git without opening Apple's developer tools installer.
const gitPath = process.platform === 'darwin'
  ? '/Library/Developer/CommandLineTools/usr/bin:/Applications/Xcode.app/Contents/Developer/usr/bin:/opt/homebrew/bin:/usr/local/bin'
  : '/usr/bin:/bin';

export async function resolveGitHubBranch(repository: string, branch: string, signal?: AbortSignal): Promise<string> {
  const ref = `refs/heads/${branch}`;
  const { stdout } = await runGit('git', [
    '-c', 'http.followRedirects=false', '-c', 'http.lowSpeedLimit=1', '-c', 'http.lowSpeedTime=10',
    'ls-remote', '--exit-code', `https://github.com/${repository}.git`, ref,
  ], {
    cwd: parse(process.execPath).root,
    env: {
      PATH: gitPath,
      GIT_DIR: devNull,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: devNull,
      GIT_ALLOW_PROTOCOL: 'https',
      GIT_TERMINAL_PROMPT: '0',
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      https_proxy: process.env.https_proxy,
      ALL_PROXY: process.env.ALL_PROXY,
      all_proxy: process.env.all_proxy,
      NO_PROXY: process.env.NO_PROXY,
      no_proxy: process.env.no_proxy,
    },
    signal,
    timeout: 10_000,
    maxBuffer: 64 * 1024,
  });
  const matchingRef = stdout.split(/\r?\n/u).find(line => line.endsWith(`\t${ref}`));
  const revision = matchingRef?.split('\t')[0];
  if (!revision || !commitPattern.test(revision)) throw new Error('Git did not return a commit SHA for the marketplace branch.');
  return revision;
}

export function validPluginId(value: unknown): value is string {
  return typeof value === 'string' && pluginIdPattern.test(value) && !value.includes('..') && !value.includes('--');
}

export function safePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 &&
    !/[\u0000-\u001f\\:]/u.test(value) &&
    value.split('/').every(segment => segment.length > 0 && segment !== '.' && segment !== '..' &&
      (process.platform !== 'win32' || !(/[<>"|?*]|[. ]$/.test(segment) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment))));
}

export function packageSubpath(value: unknown): string {
  if (value === '.') return '';
  if (typeof value === 'string') {
    const subpath = value.replace(/^\.\//, '').replace(/\/$/, '');
    if (safePath(subpath)) return subpath;
  }
  throw new Error('Invalid plugin package path.');
}

export function within(root: string, path: string): boolean {
  const fromRoot = relative(root, path);
  return fromRoot !== '..' && !fromRoot.startsWith('..' + sep) && !isAbsolute(fromRoot);
}

export type PluginFetchOptions = { fetch?: typeof fetch; signal?: AbortSignal; accept?: string };

export async function* fetchPluginChunks(url: string, maxBytes: number, options: PluginFetchOptions, timeoutMs: number) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const response = await requestPluginSource(url, options.fetch ?? fetch, signal, options.accept);
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {});
    throw new PluginSourceError(`Plugin source returned HTTP ${response.status}.`, response.status);
  }
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  let size = 0;
  try {
    signal.throwIfAborted();
    for (;;) {
      const chunk = await reader.read().catch(() => {
        signal.throwIfAborted();
        throw new PluginSourceError('The plugin download was interrupted.');
      });
      const { value, done } = chunk;
      signal.throwIfAborted();
      if (done) return;
      size += value.byteLength;
      if (size > maxBytes) throw new PluginSourceError('The plugin source exceeds the download limit.');
      yield value;
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    cancel();
    reader.releaseLock();
  }
}

export async function fetchPluginBytes(url: string, maxBytes: number, options: PluginFetchOptions, timeoutMs: number): Promise<Buffer> {
  const buffers: Uint8Array[] = [];
  for await (const chunk of fetchPluginChunks(url, maxBytes, options, timeoutMs)) buffers.push(chunk);
  return Buffer.concat(buffers);
}

export class PluginSourceError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function requestPluginSource(url: string, request: typeof fetch, signal: AbortSignal, accept?: string): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    signal.throwIfAborted();
    try {
      const response = await request(url, { signal, redirect: 'error', ...(accept && { headers: { accept } }) });
      const temporaryFailure = response.status === 408 || response.status === 429 || response.status >= 500;
      if (attempt === 2 || !temporaryFailure) return response;
      await response.body?.cancel().catch(() => {});
    } catch {
      signal.throwIfAborted();
      if (attempt === 2) throw new PluginSourceError('Unable to reach the GitHub plugin source.');
    }
    await pause(250 * (attempt + 1), undefined, { signal });
  }
}
