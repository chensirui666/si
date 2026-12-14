import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { commitPattern, fetchPluginBytes, isRecord, PluginSourceError, safePath, type PluginFetchOptions } from './source.js';

type GitBlob = { path: string; size: number; sha: string; executable: boolean };

const maxTreeBytes = 8 * 1024 * 1024;
const maxFile = 32 * 1024 * 1024;
const maxTotal = 128 * 1024 * 1024;
const maxMembers = 16_000;
const encodePath = (value: string) => value.split('/').map(encodeURIComponent).join('/');

export async function downloadGithubSubtree(
  repository: string, revision: string, subpath: string, destination: string, options: PluginFetchOptions,
): Promise<boolean> {
  const owner = new AbortController();
  const deadline = AbortSignal.timeout(240_000);
  const signal = AbortSignal.any([owner.signal, deadline, ...(options.signal ? [options.signal] : [])]);
  const requests = { ...options, signal };
  const treeUrl = `https://api.github.com/repos/${repository}/git/trees/`;
  async function getTree(sha: string, recursive = false): Promise<unknown[] | undefined> {
    try {
      const payload = await fetchPluginBytes(treeUrl + sha + (recursive ? '?recursive=1' : ''), maxTreeBytes, requests, 25_000);
      const data: unknown = JSON.parse(payload.toString('utf8'));
      if (isRecord(data) && Array.isArray(data.tree) && data.truncated === false) return data.tree;
    } catch {
      options.signal?.throwIfAborted();
      // An archive can still be available when the public metadata API is rate limited.
    }
  }
  let sha = revision;
  for (const segment of subpath.split('/')) {
    const tree = await getTree(sha);
    if (!tree) return false;
    const entry = tree.find(item => isRecord(item) && item.path === segment);
    if (!isRecord(entry) || entry.type !== 'tree' || entry.mode !== '040000' ||
      typeof entry.sha !== 'string' || !commitPattern.test(entry.sha)) {
      throw new Error('The selected plugin source is not a directory.');
    }
    sha = entry.sha;
  }
  const tree = await getTree(sha, true);
  if (!tree) return false;
  const files: GitBlob[] = [];
  const names = new Set<string>();
  let bytes = 0;
  for (const entry of tree) {
    if (!isRecord(entry) || typeof entry.path !== 'string') throw new Error('The GitHub plugin file tree is invalid.');
    const path = entry.path;
    const key = path.normalize('NFC').toLowerCase();
    if (!safePath(path) || names.has(key) || names.size >= maxMembers) throw new Error('The GitHub plugin archive contains unsafe paths.');
    names.add(key);
    if (entry.type === 'tree' && entry.mode === '040000') continue;
    if (entry.type !== 'blob' || (entry.mode !== '100644' && entry.mode !== '100755') ||
      typeof entry.size !== 'number' || !Number.isSafeInteger(entry.size) || entry.size < 0 || entry.size > maxFile ||
      typeof entry.sha !== 'string' || !commitPattern.test(entry.sha)) throw new Error('The GitHub plugin archive contains an unsafe member.');
    bytes += entry.size;
    if (bytes > maxTotal) throw new Error('The GitHub plugin archive exceeds the requested size limit.');
    files.push({ path, size: entry.size, sha: entry.sha, executable: entry.mode === '100755' });
  }
  if (!files.length) throw new Error('The selected plugin directory does not exist in this commit.');

  async function fetchBlob(file: GitBlob): Promise<Buffer> {
    const raw = `https://raw.githubusercontent.com/${repository}/${revision}/${encodePath(subpath + '/' + file.path)}`;
    const blob = `https://api.github.com/repos/${repository}/git/blobs/${file.sha}`;
    // A CDN interruption or an API rate limit should not permanently rule out the other official source.
    const candidates = [
      { url: raw, options: requests },
      { url: blob, options: { ...requests, accept: 'application/vnd.github.raw+json' } },
      { url: raw, options: requests },
    ];
    let failure: unknown;
    for (const candidate of candidates) {
      try {
        return await fetchPluginBytes(candidate.url, file.size, candidate.options, 25_000);
      } catch (error) {
        signal.throwIfAborted();
        if (!(error instanceof PluginSourceError)) throw error;
        failure = error;
      }
    }
    throw failure;
  }

  let index = 0;
  let failure: Error | undefined;
  async function worker() {
    try {
      while (index < files.length) {
        const file = files[index++];
        const content = await fetchBlob(file);
        const digest = createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex');
        if (content.byteLength !== file.size || digest !== file.sha) throw new Error('The GitHub plugin file failed its integrity check.');
        const target = join(destination, file.path);
        await mkdir(dirname(target), { recursive: true, mode: 0o700 });
        await writeFile(target, content, { flag: 'wx', mode: file.executable ? 0o700 : 0o600, signal });
      }
    } catch (error) {
      failure ??= error instanceof Error ? error : new Error(String(error));
      owner.abort(error);
    }
  }
  await Promise.all(Array.from({ length: Math.min(files.length, 4) }, worker));
  if (failure) throw failure;
  return true;
}
