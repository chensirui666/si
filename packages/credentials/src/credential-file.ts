import { randomBytes } from 'node:crypto';
import { constants, type Stats } from 'node:fs';
import { link, lstat, mkdir, open, rename, rm, type FileHandle } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function inspectDirectory(directory: string, writable = false): Promise<boolean> {
  let stats: Stats;
  try {
    stats = await lstat(directory);
  } catch (error) {
    if (missing(error)) return false;
    throw new Error('Unable to read credential directory.');
  }
  if (!stats.isDirectory()) throw new Error('Credential directory must be a real directory.');
  const required = writable ? 0o700 : 0o500;
  if ((stats.mode & 0o077) !== 0 || (stats.mode & required) !== required) {
    throw new Error('Credential directory permissions must allow only its owner to access it.');
  }
  return true;
}

function inspectFile(stats: Stats, ownerOnly: boolean): void {
  if (!stats.isFile()) throw new Error('Credential path must be a regular file, without symbolic links.');
  if (ownerOnly && ((stats.mode & 0o077) !== 0 || (stats.mode & 0o400) === 0)) {
    throw new Error('Credential file permissions must be owner-only and readable.');
  }
}

export async function readCredentialFile(filename: string, { ownerOnly = true } = {}): Promise<string | undefined> {
  if (!await inspectDirectory(dirname(filename))) return undefined;
  let stats: Stats;
  try {
    stats = await lstat(filename);
  } catch (error) {
    if (missing(error)) return undefined;
    throw new Error('Unable to read credential file.');
  }
  inspectFile(stats, ownerOnly);
  let file: FileHandle | undefined;
  try {
    // O_NOFOLLOW closes the symlink race; O_NONBLOCK prevents a swapped FIFO from hanging startup.
    file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    inspectFile(await file.stat(), ownerOnly);
    return await file.readFile('utf8');
  } catch {
    throw new Error('Unable to read credential file.');
  } finally {
    try {
      await file?.close();
    } catch {
      throw new Error('Unable to close credential file.');
    }
  }
}

const orphanLockAgeMs = 5 * 60_000;

async function publishLock(candidate: string, path: string): Promise<boolean> {
  try {
    await link(candidate, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') return false;
    throw error;
  }
}

function ownerIsGone(contents: string, stats: Stats): boolean {
  const owner = /^(\d+)(?: \d+)?\n?$/.exec(contents);
  const pid = Number(owner?.[1]);
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) {
    // Older writers could leave an empty lock between creating it and writing their PID.
    return Date.now() - stats.mtimeMs >= orphanLockAgeMs;
  }
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code === 'ESRCH';
  }
}

async function reapLock(path: string, candidate: string): Promise<void> {
  const victim = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (!missing(error)) throw error;
    return undefined;
  });
  if (!victim) return;
  try {
    const stats = await victim.stat();
    inspectFile(stats, true);
    const header = Buffer.alloc(128);
    const { bytesRead } = await victim.read(header, 0, header.length, 0);
    if (!ownerIsGone(header.toString('utf8', 0, bytesRead), stats)) return;
    // Only one live reaper can unlink this inode. Keeping its handle open prevents inode reuse.
    const guard = join(dirname(path), `.credential-reap-${stats.dev}-${stats.ino}`);
    if (!await publishLock(candidate, guard)) {
      await reapLock(guard, candidate);
      return;
    }
    try {
      const current = await lstat(path).catch(error => {
        if (!missing(error)) throw error;
        return undefined;
      });
      if (current?.dev === stats.dev && current.ino === stats.ino) await rm(path);
    } finally { await rm(guard); }
  } finally { await victim.close(); }
}

export async function withCredentialFileLock<T>(filename: string, operation: () => Promise<T>, signal?: AbortSignal, waitMs = 2_000): Promise<T> {
  signal?.throwIfAborted();
  try {
    await mkdir(dirname(filename), { recursive: true, mode: 0o700 });
  } catch {
    throw new Error('Unable to create credential directory.');
  }
  await inspectDirectory(dirname(filename), true);
  const lockPath = `${filename}.lock`;
  const candidate = `${lockPath}.${randomBytes(12).toString('hex')}.tmp`;
  const deadline = performance.now() + waitMs;
  let acquired = false;
  let candidateExists = true;
  const entry = await open(candidate, 'wx', 0o600);
  try {
    try { await entry.writeFile(`${process.pid} ${Date.now()}\n`); }
    catch { throw new Error('Unable to write credential file lock.'); }
    finally {
      try { await entry.close(); } catch { throw new Error('Unable to close credential file lock.'); }
    }
    for (;;) {
      signal?.throwIfAborted();
      acquired = await publishLock(candidate, lockPath);
      if (acquired) break;
      await reapLock(lockPath, candidate);
      if (performance.now() >= deadline) throw new Error('Timed out waiting for credential file lock.');
      await wait(25, undefined, { signal });
    }
    await rm(candidate);
    candidateExists = false;
    signal?.throwIfAborted();
    return await operation();
  } finally {
    try { if (acquired) await rm(lockPath); }
    finally { if (candidateExists) await rm(candidate); }
  }
}

export async function writeCredentialFile(filename: string, contents: string, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const temporary = `${filename}.${randomBytes(12).toString('hex')}.tmp`;
  let file: FileHandle | undefined;
  let created = false;
  let committed = false;
  let renaming = false;
  try {
    file = await open(temporary, 'wx', 0o600);
    created = true;
    await file.writeFile(contents, 'utf8');
    await file.close();
    file = undefined;
    signal?.throwIfAborted();
    renaming = true;
    await rename(temporary, filename);
    committed = true;
  } catch {
    if (!renaming) signal?.throwIfAborted();
    throw new Error('Unable to write credential file. The existing file was preserved.');
  } finally {
    try {
      try {
        await file?.close();
      } finally {
        if (created && !committed) await rm(temporary, { force: true });
      }
    } catch {
      throw new Error('Unable to clean up credential temporary file.');
    }
  }
}
