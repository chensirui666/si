import { watch as watchFile } from 'chokidar';
import { existsSync, unwatchFile, watchFile as pollFile } from 'node:fs';
import { lstat } from 'node:fs/promises';
import { dirname, resolve, sep } from 'node:path';

export function watchFileChanges(path: string, onChange: () => void): () => void {
  let active = true;
  const notify = () => { if (active) onChange(); };
  const filename = resolve(path);
  let directory = dirname(filename);
  while (!existsSync(directory)) directory = dirname(directory);
  const watcher = watchFile(directory, {
    ignoreInitial: true,
    followSymlinks: false,
    // Watch an existing ancestor so initial creation cannot race missing-path setup.
    ignored: path => {
      const candidate = resolve(path);
      return candidate !== filename && !filename.startsWith(`${candidate}${sep}`);
    },
    awaitWriteFinish: { stabilityThreshold: 100, pollInterval: 25 },
  });
  const parent = dirname(filename);
  const modes = new Map<string, number>();
  watcher.on('all', (_event, path, stats) => {
    const target = resolve(path);
    if (target !== filename && target !== parent) return;
    if (stats) modes.set(target, stats.mode);
    else modes.delete(target);
    if (target === filename) notify();
  });
  // Chokidar can suppress chmod after a read; raw metadata checks preserve permission updates.
  watcher.on('raw', (_event, path, details) => {
    const target = (details as { watchedPath?: string })?.watchedPath ?? path;
    if (target !== filename && target !== parent) return;
    void lstat(target).then(stats => {
      const changed = modes.has(target) && modes.get(target) !== stats.mode;
      modes.set(target, stats.mode);
      if (changed) notify();
    }, () => {});
  });
  // Recheck after setup to cover edits between the first read and watcher readiness.
  watcher.on('ready', () => {
    void Promise.all([filename, parent].map(async path => {
      try { modes.set(path, (await lstat(path)).mode); } catch {}
    })).then(notify);
  });
  let polling = false;
  watcher.on('error', () => {
    if (!active || polling) return;
    polling = true;
    // Native file events can run out of file descriptors.
    for (const path of [filename, parent]) pollFile(path, { interval: 100, persistent: false }, notify);
    notify();
  });
  return () => {
    if (!active) return;
    active = false;
    if (polling) for (const path of [filename, parent]) unwatchFile(path, notify);
    void watcher.close().catch(notify);
  };
}
