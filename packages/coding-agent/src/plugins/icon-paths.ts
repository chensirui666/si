import { createHash } from 'node:crypto';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { isRecord, packageSubpath, within, type PluginPackageSource } from './source.js';

export const pluginAssetVariants = ['logo', 'logo-dark', 'composer-icon'] as const;
export type PluginAssetVariant = typeof pluginAssetVariants[number];
export type PluginAssetPaths = Partial<Record<PluginAssetVariant, string>>;

const pathFields = { logo: 'logo', 'logo-dark': 'logoDark', 'composer-icon': 'composerIcon' } as const;

export function githubPackageUrl(source: Extract<PluginPackageSource, { kind: 'github' }>): string {
  const path = packageSubpath(source.path);
  const encoded = path && path.split('/').map(encodeURIComponent).join('/') + '/';
  return `https://raw.githubusercontent.com/${source.repository}/${source.revision}/${encoded}`;
}

export function packageAssetPath(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  try { return packageSubpath(value) || undefined; }
  catch { return; }
}

function declaredIconPaths(fields: Record<string, unknown>, normalize: (value: unknown) => string | undefined) {
  const paths: PluginAssetPaths = {};
  for (const variant of pluginAssetVariants) {
    const path = normalize(fields[pathFields[variant]]);
    if (path) paths[variant] = path;
  }
  return paths;
}

export function manifestIconPaths(manifest: Record<string, unknown>, standard: boolean): PluginAssetPaths {
  if (!standard) return isRecord(manifest.interface) ? declaredIconPaths(manifest.interface, packageAssetPath) : {};
  const extension = isRecord(manifest.extensions) ? manifest.extensions['com.chensirui.si'] : undefined;
  return isRecord(extension) ? declaredIconPaths(extension, packageAssetPath) : {};
}

export function marketplaceIconPaths(value: unknown, source: PluginPackageSource): PluginAssetPaths | undefined {
  if (source.kind !== 'github' || !isRecord(value)) return;
  const fields: Record<string, unknown> = {};
  const prefix = githubPackageUrl(source);
  for (const field of Object.values(pathFields)) {
    const remote = value[field + 'Url'];
    if (typeof remote === 'string' && remote.startsWith(prefix) && !/[?#]/.test(remote.slice(prefix.length))) {
      try { fields[field] = decodeURIComponent(remote.slice(prefix.length)); }
      catch { /* Only pinned URLs inside the package can be used. */ }
    }
  }
  const paths = declaredIconPaths(fields, packageAssetPath);
  return Object.keys(paths).length ? paths : undefined;
}

export function skillAssetPath(root: string, skill: string, value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || isAbsolute(value) || /[\\:\u0000-\u001f]/u.test(value)) return;
  const path = resolve(dirname(skill), value);
  if (!within(root, path)) return;
  return packageAssetPath(relative(root, path).split(sep).join('/'));
}

export function pluginAssetVersion(source: PluginPackageSource): string {
  const identity = [source.kind, source.kind === 'github' ? source.repository : null, source.path, source.revision];
  return createHash('sha256').update(JSON.stringify(identity)).digest('hex').slice(0, 24);
}
