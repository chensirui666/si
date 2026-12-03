import { realpath } from 'node:fs/promises';
import { join } from 'node:path';
import sharp from 'sharp';
import { githubPackageUrl, manifestIconPaths, packageAssetPath, pluginAssetVersion, type PluginAssetPaths, type PluginAssetVariant } from './icon-paths.js';
import { parsePackageObject, readLocalPluginManifest, readPackageFile, readPluginManifest } from './package.js';
import { fetchPluginBytes, packageSubpath, PluginSourceError, type PluginPackageSource, type PluginFetchOptions } from './source.js';

type RemoteSource = Extract<PluginPackageSource, { kind: 'github' }>;
export type PluginImage = { bytes: Buffer; contentType: string };

const maxAssetBytes = 512 * 1024;
const maxManifestBytes = 512 * 1024;
const formats = {
  '.svg': ['svg', 'image/svg+xml'],
  '.png': ['png', 'image/png'],
  '.jpeg': ['jpeg', 'image/jpeg'],
  '.jpg': ['jpeg', 'image/jpeg'],
  '.webp': ['webp', 'image/webp'],
  '.gif': ['gif', 'image/gif'],
} as const;

function extension(path: string) {
  const ext = /\.[a-z]+$/i.exec(path)?.[0].toLowerCase();
  return ext && Object.hasOwn(formats, ext) ? ext as keyof typeof formats : undefined;
}

function filtered(paths: PluginAssetPaths): PluginAssetPaths {
  return Object.fromEntries(Object.entries(paths).filter(([, path]) => extension(path)));
}

async function verifiedImage(path: string, bytes: Buffer | undefined): Promise<PluginImage | undefined> {
  const ext = extension(path);
  if (!ext || !bytes?.length || bytes.length > maxAssetBytes) return;
  try {
    const info = await sharp(bytes, { failOn: 'warning', limitInputPixels: 16_777_216 }).metadata();
    const [format, contentType] = formats[ext];
    if (info.format !== format || !info.width || !info.height || info.width * info.height > 16_777_216) return;
    return { bytes, contentType };
  } catch {
    return;
  }
}

async function readRemote(source: RemoteSource, path: string, bytes: number, options: PluginFetchOptions) {
  const safe = packageAssetPath(path);
  if (!safe) return;
  try {
    const url = githubPackageUrl(source) + safe.split('/').map(encodeURIComponent).join('/');
    return await fetchPluginBytes(url, bytes, options, 5_000);
  } catch (error) {
    if (error instanceof PluginSourceError && error.status === 404) return;
    throw error;
  }
}

export async function localPackageRoot(applicationRoot: string, source: Extract<PluginPackageSource, { kind: 'local' }>) {
  const root = await realpath(applicationRoot);
  const path = join(root, packageSubpath(source.path));
  return await realpath(path) === path ? path : undefined;
}

export async function localPluginIcons(root: string, id: string): Promise<PluginAssetPaths> {
  try {
    const { manifest, standard } = await readLocalPluginManifest(root, id);
    return filtered(manifestIconPaths(manifest, standard));
  } catch {
    return {};
  }
}

export async function localImage(root: string, candidates: string[]): Promise<PluginImage | undefined> {
  for (const path of candidates) {
    if (!extension(path)) continue;
    try {
      const image = await verifiedImage(path, await readPackageFile(root, path, maxAssetBytes));
      if (image) return image;
    } catch {
      // Malformed or absent artwork should not prevent a plugin from loading.
    }
  }
}

type CacheEntry<T> = { value: Promise<T | undefined>; expiry: number; resolved?: T };

function remember<T>(cache: Map<string, CacheEntry<T>>, key: string, load: () => Promise<T | undefined>): CacheEntry<T> {
  const existing = cache.get(key);
  if (existing && existing.expiry > Date.now()) return existing;
  if (cache.size >= 64) cache.delete(cache.keys().next().value!);
  const entry: CacheEntry<T> = { expiry: Number.POSITIVE_INFINITY, value: Promise.resolve(undefined) };
  entry.value = load().catch(() => undefined).then(value => {
    entry.resolved = value;
    // Retry temporary failures; immutable pinned successes remain until bounded eviction.
    entry.expiry = value === undefined ? Date.now() + 30_000 : Number.POSITIVE_INFINITY;
    return value;
  });
  cache.set(key, entry);
  return entry;
}

export class RemotePluginIcons {
  private readonly manifests = new Map<string, CacheEntry<PluginAssetPaths>>();
  private readonly images = new Map<string, CacheEntry<PluginImage>>();

  constructor(private readonly options: PluginFetchOptions) {}

  knownPaths(id: string, source: RemoteSource): PluginAssetPaths | undefined {
    return this.manifests.get(id + ':' + pluginAssetVersion(source))?.resolved;
  }

  read(id: string, source: RemoteSource, variant: PluginAssetVariant, hints?: PluginAssetPaths) {
    const key = id + ':' + pluginAssetVersion(source);
    return remember(this.images, key + ':' + variant, async () => {
      const options = {
        ...this.options, signal: AbortSignal.any([
          AbortSignal.timeout(12_000), ...(this.options.signal ? [this.options.signal] : []),
        ]),
      };
      let path = hints?.[variant];
      if (!path) {
        const known = remember(this.manifests, key, async () => {
          const { manifest, standard } = await readPluginManifest(async file => {
            const bytes = await readRemote(source, file, maxManifestBytes, options);
            return bytes ? parsePackageObject(bytes) : undefined;
          }, id);
          return filtered(manifestIconPaths(manifest, standard));
        });
        path = (await known.value)?.[variant];
      }
      if (path && extension(path)) return verifiedImage(path, await readRemote(source, path, maxAssetBytes, options));
    }).value;
  }
}
