import { randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { errorCode, readRegularFile } from '../regular-file.js';
import { isRecord, localRevisionPattern, safePath, validPluginId } from './source.js';

const idPattern = '[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const finalPattern = new RegExp(`^([^/]+)/([^/]+)-(${idPattern})$`);
const pendingPattern = new RegExp(`^\\.pending-(${idPattern})\\.json$`);
const pendingName = (id: string) => `.pending-${id}.json`;
const stagingName = (id: string) => `.staging-${id}`;
const host = hostname();

function installationId(directory: string): string | undefined {
  const match = finalPattern.exec(directory);
  if (match && validPluginId(match[1]) && localRevisionPattern.test(match[2]) && safePath(directory)) return match[3];
}

async function packageDirectory(root: string) {
  const info = await lstat(root).catch(error => {
    if (errorCode(error) === 'ENOENT') return;
    throw error;
  });
  if (!info) return;
  if (!info.isDirectory()) throw new Error('Plugin package storage must be a real directory.');
  return realpath(root);
}

export async function beginPackageInstall(root: string, pluginId: string, revision: string) {
  const id = randomUUID();
  const directory = `${pluginId}/${revision}-${id}`;
  const temporary = join(root, stagingName(id));
  const marker = join(root, pendingName(id));
  // Publish ownership before either of the package directories can exist.
  await writeFile(marker, JSON.stringify({ pid: process.pid, host, platform: process.platform, directory }), {
    flag: 'wx', mode: 0o600, flush: true,
  });
  try {
    await mkdir(temporary, { mode: 0o700 });
    return { directory, temporary };
  } catch (error) {
    await rm(marker, { force: true });
    throw error;
  }
}

export async function finishPackageInstall(packageRoot: string, directory: string) {
  const id = installationId(directory);
  if (!id) return;
  const root = await packageDirectory(packageRoot);
  if (root) await rm(join(root, pendingName(id)), { force: true });
}

function ownerExited(pid: number) {
  try {
    process.kill(pid, 0);
  } catch (error) {
    return errorCode(error) === 'ESRCH';
  }
  return false;
}

async function removePackageDirectory(root: string, directory: string) {
  const path = join(root, directory);
  try {
    if (!(await lstat(path)).isDirectory() || await realpath(path) !== path) {
      throw new Error('The unregistered plugin package is not a real directory inside package storage.');
    }
    await rm(path, { recursive: true, force: true });
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

export async function recoverPackageInstalls(packageRoot: string, registeredDirectories: () => Promise<string[]>) {
  const root = await packageDirectory(packageRoot);
  if (!root) return;
  const candidates: { marker: string; id: string; directory: string; ino: number; dev: number }[] = [];
  for (const name of await readdir(root)) {
    if (!pendingPattern.test(name)) continue;
    const marker = join(root, name);
    try {
      const info = await lstat(marker);
      if (!info.isFile() || info.nlink !== 1) continue;
      const bytes = await readRegularFile(marker, 4096);
      if (!Buffer.isBuffer(bytes)) continue;
      const owner: unknown = JSON.parse(bytes.toString('utf8'));
      if (!isRecord(owner) || typeof owner.directory !== 'string') continue;
      const id = installationId(owner.directory);
      if (!id || pendingName(id) !== name) continue;
      if (owner.host !== host || owner.platform !== process.platform || typeof owner.pid !== 'number'
          || !Number.isSafeInteger(owner.pid) || owner.pid <= 0 || !ownerExited(owner.pid)) continue;
      candidates.push({ marker, id, directory: owner.directory, ino: info.ino, dev: info.dev });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') console.error('SI could not inspect an incomplete plugin installation.');
    }
  }
  if (!candidates.length) return;
  // Probe owners before reading settings. A live installer may commit while the
  // snapshot is read. Clearing a registered generation's marker precedes retiring it.
  const registered = new Set(await registeredDirectories());
  for (const { marker, id, directory, ino, dev } of candidates) {
    try {
      const current = await lstat(marker);
      if (!current.isFile() || current.nlink !== 1 || current.ino !== ino || current.dev !== dev) continue;
      if (!registered.has(directory)) {
        await removePackageDirectory(root, stagingName(id));
        await removePackageDirectory(root, directory);
      }
      await rm(marker, { force: true });
    } catch (error) {
      if (errorCode(error) !== 'ENOENT') console.error('SI could not recover an incomplete plugin installation.');
    }
  }
}
