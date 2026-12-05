import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { marketplaceIconPaths, pluginAssetVersion } from './icon-paths.js';
import { readCredentialFile, withCredentialFileLock, writeCredentialFile } from '@agent-learning/credentials';
import {
  commitPattern, fetchPluginBytes, isRecord, localRevisionPattern, packageSubpath, repositoryPattern,
  resolveGitHubBranch, validPluginId, type PluginCatalogEntry, type PluginFetchOptions, type PluginPackageSource,
} from './source.js';

export type { PluginCatalogEntry } from './source.js';

type Market = { repository: string; branch: string; path: string; plugins: string[] };
type MarketSnapshot = Market & { revision: string; pluginsData: unknown };
type ValidatedSnapshot = { revision: string; entries: PluginCatalogEntry[] };
export type PluginCatalogOptions = {
  fetch?: typeof fetch;
  onChange?: () => void;
  resolveGitHubCommit?: typeof resolveGitHubBranch;
};

function repository(value: unknown): string {
  if (typeof value === 'string') {
    const name = /^https:\/\/github\.com\/(.+?)(?:\.git)?$/u.exec(value)?.[1];
    if (name && repositoryPattern.test(name) && !name.endsWith('/.') && !name.endsWith('/..')) return name;
  }
  throw new Error('Plugin source must be a public GitHub repository URL.');
}

function source(input: unknown, market?: Pick<MarketSnapshot, 'repository' | 'revision'>): PluginPackageSource {
  if (!isRecord(input)) throw new Error('Invalid marketplace plugin source.');
  if (input.source === 'local') {
    packageSubpath(input.path);
    const path = input.path as string;
    if (market) {
      const revision = input.sha === undefined ? market.revision : input.sha;
      if (typeof revision !== 'string' || !commitPattern.test(revision)) throw new Error('Plugin source requires a full commit SHA.');
      return { kind: 'github', repository: market.repository, path, revision };
    }
    const revision = input.version ?? '1';
    if (typeof revision !== 'string' || !localRevisionPattern.test(revision)) throw new Error('Invalid local plugin revision.');
    return { kind: 'local', path, revision };
  }
  if (input.source !== 'url' && input.source !== 'git-subdir') throw new Error('Unsupported marketplace plugin source.');
  const path = input.source === 'url' ? '.' : input.path as string;
  packageSubpath(path);
  const repo = repository(input.url);
  if (market && repo !== market.repository) throw new Error('Plugin source does not belong to its market.');
  const revision = input.sha === undefined ? market?.revision : input.sha;
  if (typeof revision !== 'string' || !commitPattern.test(revision)) throw new Error('Plugin source requires a full commit SHA.');
  return { kind: 'github', path, repository: repo, revision };
}

function marketConfig(input: unknown): Market {
  if (!isRecord(input) || typeof input.branch !== 'string' || !input.branch || input.branch.length > 255 ||
    !Array.isArray(input.plugins) || !input.plugins.every(validPluginId) ||
    new Set(input.plugins).size !== input.plugins.length) throw new Error('Invalid plugin market configuration.');
  const path = packageSubpath(input.path ?? './.agents/plugins/marketplace.json');
  if (!path) throw new Error('Invalid marketplace file path.');
  return { repository: repository(input.url), branch: input.branch, path, plugins: input.plugins };
}

function parseEntries(
  input: unknown,
  market?: MarketSnapshot,
  baseline?: ReadonlyMap<string, PluginCatalogEntry>,
): PluginCatalogEntry[] {
  if (!isRecord(input) || typeof input.name !== 'string' || !Array.isArray(input.plugins)) {
    throw new Error('Invalid plugin marketplace.');
  }
  const ids = new Set<string>();
  const items: PluginCatalogEntry[] = [];
  for (const raw of input.plugins) {
    if (!isRecord(raw) || !validPluginId(raw.name) || ids.has(raw.name)) throw new Error('Invalid or duplicate plugin ID in marketplace.');
    const id = raw.name;
    ids.add(id);
    if (market && !market.plugins.includes(id)) continue;
    if (market && isRecord(raw.policy) && raw.policy.installation === 'NOT_AVAILABLE') continue;
    const initial = baseline?.get(id);
    const entrySource = source(raw.source, market);
    if (initial?.source.kind === 'github' && entrySource.kind === 'github' &&
      initial.source.repository !== entrySource.repository) throw new Error('Marketplace cannot transfer plugin ownership.');
    const sameRelease = initial && pluginAssetVersion(initial.source) === pluginAssetVersion(entrySource);
    const icons = marketplaceIconPaths(raw.interface, entrySource) ?? (sameRelease ? initial.iconPaths : undefined);
    const entry = { ...initial, id, source: entrySource, iconPaths: icons };
    if (isRecord(raw.interface) && typeof raw.interface.displayName === 'string') entry.title = raw.interface.displayName;
    if (typeof raw.category === 'string') entry.category = raw.category;
    if (typeof raw.publisher === 'string') entry.publisher = raw.publisher;
    if (typeof raw.description === 'string') entry.description = raw.description;
    items.push(entry);
  }
  return items;
}

const snapshotName = (market: Market) =>
  `market-${createHash('sha256').update(JSON.stringify([market.repository, market.branch, market.path])).digest('hex')}.json`;

async function marketRevision(market: Market, options: PluginFetchOptions, resolveGitHubCommit: typeof resolveGitHubBranch) {
  options.signal?.throwIfAborted();
  const revision = await resolveGitHubCommit(market.repository, market.branch, options.signal).catch(() => undefined);
  if (revision && commitPattern.test(revision)) return revision;
  const commit = await fetchPluginBytes(
    `https://api.github.com/repos/${market.repository}/commits/${encodeURIComponent(market.branch)}`, 512 * 1024, options, 10_000,
  );
  const { sha } = JSON.parse(commit.toString('utf8'));
  if (typeof sha !== 'string' || !commitPattern.test(sha)) throw new Error('Marketplace revision is not a full commit SHA.');
  return sha;
}

export class PluginCatalog {
  private directory?: Promise<{ baseline: Map<string, PluginCatalogEntry>; markets: Market[] }>;
  private readonly snapshots = new Map<string, ValidatedSnapshot>();
  private refreshing?: Promise<void>;

  constructor(
    private readonly applicationRoot: string,
    private readonly settingsDirectory: string,
    private readonly options: PluginCatalogOptions = {},
  ) {}

  private load() {
    return this.directory ??= this.loadDirectory();
  }

  private async loadDirectory() {
    const input: unknown = JSON.parse(await readFile(join(this.applicationRoot, 'marketplace.json'), 'utf8'));
    const baseline = new Map(parseEntries(input).map(entry => [entry.id, entry]));
    const markets = isRecord(input) && Array.isArray(input.markets) ? input.markets.map(marketConfig) : [];
    const owners = new Set<string>();
    for (const market of markets) {
      for (const id of market.plugins) {
        if (owners.has(id)) throw new Error('Plugin belongs to multiple markets.');
        owners.add(id);
      }
      try {
        const key = snapshotName(market);
        const path = join(this.settingsDirectory, key);
        const saved = await readCredentialFile(path);
        if (saved === undefined) continue;
        const snapshot = JSON.parse(saved) as MarketSnapshot;
        if (snapshot.repository !== market.repository || snapshot.branch !== market.branch || snapshot.path !== market.path ||
          typeof snapshot.revision !== 'string' || !commitPattern.test(snapshot.revision)) throw new Error('Invalid marketplace snapshot.');
        const entries = parseEntries(snapshot.pluginsData, { ...market, revision: snapshot.revision, pluginsData: snapshot.pluginsData }, baseline);
        this.snapshots.set(key, { revision: snapshot.revision, entries });
      } catch (error) {
        console.warn(`Unable to load plugin market snapshot for ${market.repository}.`, error instanceof Error ? error.message : '');
      }
    }
    return { baseline, markets };
  }

  async entries(): Promise<PluginCatalogEntry[]> {
    const { baseline, markets } = await this.load();
    const entries = new Map(baseline);
    for (const market of markets) {
      const snapshot = this.snapshots.get(snapshotName(market));
      if (!snapshot) continue;
      for (const id of market.plugins) entries.delete(id);
      for (const entry of snapshot.entries) entries.set(entry.id, entry);
    }
    return [...entries.values()];
  }

  refresh(signal?: AbortSignal): Promise<void> {
    return this.refreshing ??= this.refreshMarkets(signal).finally(() => { this.refreshing = undefined; });
  }

  private async refreshMarkets(signal?: AbortSignal): Promise<void> {
    const { baseline, markets } = await this.load();
    const options = { fetch: this.options.fetch, signal };
    await Promise.all(markets.map(async market => {
      try {
        const key = snapshotName(market);
        const previous = this.snapshots.get(key);
        const revision = await marketRevision(market, options, this.options.resolveGitHubCommit ?? resolveGitHubBranch);
        if (previous?.revision === revision) return;
        const marketPath = market.path.split('/').map(encodeURIComponent).join('/');
        const content = await fetchPluginBytes(
          `https://raw.githubusercontent.com/${market.repository}/${revision}/${marketPath}`, 2 * 1024 * 1024, options, 10_000,
        );
        const snapshot = { ...market, revision, pluginsData: JSON.parse(content.toString('utf8')) };
        const entries = parseEntries(snapshot.pluginsData, snapshot, baseline);
        const path = join(this.settingsDirectory, key);
        await withCredentialFileLock(path, async () => {
          signal?.throwIfAborted();
          await writeCredentialFile(path, JSON.stringify(snapshot) + '\n');
        });
        this.snapshots.set(key, { revision, entries });
        if (JSON.stringify(previous?.entries) !== JSON.stringify(entries)) this.options.onChange?.();
      } catch (error) {
        if (!signal?.aborted) console.warn(`Unable to refresh plugin market ${market.repository}.`, error instanceof Error ? error.message : '');
      }
    }));
  }
}
