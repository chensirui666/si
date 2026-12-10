import { randomBytes } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { lstat } from 'node:fs/promises';
import { validateHeaderValue } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { watchFileChanges } from './watch-file.js';
import { readCredentialFile, withCredentialFileLock, writeCredentialFile } from './credential-file.js';
import { CredentialReconfirmationError, normalizeCredentialBaseUrl, validateCredentialEndpoint } from './credential-endpoint.js';
import type { BrowserAuthFile, Credential, CredentialEndpoint, CredentialInfo, CredentialReadOptions, CredentialStatus, StoredCredential } from './types.js';

function parseSecret(contents: string): Buffer {
  let value: unknown;
  try {
    value = JSON.parse(contents);
  } catch {
    throw new Error('Browser signing file contains invalid JSON. Repair the file before restarting.');
  }
  if (typeof value !== 'object' || value === null || !('version' in value) || value.version !== 1
    || !('secret' in value) || typeof value.secret !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value.secret)) {
    throw new Error('Browser signing file has an invalid version or secret format.');
  }
  const secret = Buffer.from(value.secret, 'base64url');
  if (secret.byteLength !== 32 || secret.toString('base64url') !== value.secret) {
    throw new Error('Browser signing file contains an invalid secret.');
  }
  return secret;
}

export async function loadOrCreateBrowserSecret(
  filename = join(homedir(), '.agent-learning', 'browser-auth.json'),
): Promise<Buffer> {
  const existing = await readCredentialFile(filename);
  if (existing !== undefined) return parseSecret(existing);
  return withCredentialFileLock(filename, async () => {
    const current = await readCredentialFile(filename);
    if (current !== undefined) return parseSecret(current);
    const secret = randomBytes(32);
    const file: BrowserAuthFile = { version: 1, secret: secret.toString('base64url') };
    await writeCredentialFile(filename, `${JSON.stringify(file)}\n`);
    return secret;
  });
}


function validateApiKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !key.trim()) throw new Error('API Key must be a non-empty string.');
  try {
    validateHeaderValue('Authorization', `Bearer ${key}`);
  } catch {
    throw new Error('API Key contains characters that cannot be used in an authentication header.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseAuthFile(contents: string | undefined): Record<string, unknown> {
  if (contents === undefined) return {};
  let value: unknown;
  try {
    value = JSON.parse(contents.replace(/^\uFEFF/, ''));
  } catch {
    throw new Error('Model credential file contains invalid JSON. Repair it before updating credentials.');
  }
  if (!isRecord(value)) {
    throw new Error('Model credential file must contain an object.');
  }
  return value;
}

function validateProviderId(providerId: string): void {
  if (!/^[a-z][a-z0-9-]*$/.test(providerId)) throw new Error('Invalid credential provider.');
}

function providerEntry(file: Record<string, unknown>, providerId: string): StoredCredential | undefined {
  validateProviderId(providerId);
  if (!Object.hasOwn(file, providerId)) return undefined;
  const entry = file[providerId];
  if (isRecord(entry)) {
    if (entry.type === 'api_key') {
      const env = entry.env;
      if (entry.key !== undefined) validateApiKey(entry.key);
      if ((env === undefined || isRecord(env) && Object.values(env).every(value => typeof value === 'string'))
        && (entry.key !== undefined || env !== undefined)) {
        const endpoint = entry.endpoint;
        if (endpoint === undefined) return entry as StoredCredential;
        if (isRecord(endpoint) && typeof endpoint.api === 'string' && endpoint.api
          && typeof endpoint.baseUrl === 'string' && entry.key !== undefined) {
          normalizeCredentialBaseUrl(endpoint.baseUrl);
          return entry as StoredCredential;
        }
      }
    }
    if (entry.type === 'oauth' && typeof entry.access === 'string' && entry.access.trim()
      && typeof entry.refresh === 'string' && typeof entry.expires === 'number' && Number.isFinite(entry.expires)) {
      return entry as StoredCredential;
    }
  }
  throw new Error('Provider credentials have an invalid format. Repair or replace the entry.');
}

function toCredential(entry: StoredCredential | undefined, endpoint?: CredentialEndpoint): Credential | undefined {
  if (entry?.type !== 'api_key') return entry;
  if (entry.endpoint) validateCredentialEndpoint(entry.endpoint, endpoint);
  return { type: 'api_key', ...(entry.key !== undefined && { key: entry.key }), ...(entry.env && { env: entry.env }) };
}

function operationSignal(options?: CredentialReadOptions | AbortSignal) {
  return options instanceof AbortSignal ? options : options?.signal;
}

// pi-ai bounds its refresh callback at 15 seconds. Other credential edits may wait for it.
const authLockWaitMs = 20_000;

function trusted(providerId: string, entry?: StoredCredential): boolean {
  return providerId !== 'zai' || !entry || entry.nativeZai === true;
}

export class Credentials {
  readonly filename: string;

  constructor(filename = join(homedir(), '.agent-learning', 'auth.json')) {
    this.filename = filename;
  }

  private async readFile(): Promise<Record<string, unknown>> {
    return parseAuthFile(await readCredentialFile(this.filename));
  }

  private get migrationMarker() { return `${this.filename}.native-providers-v1`; }

  get migrationBackupPath() { return `${this.filename}.before-native-providers-v1`; }

  private async migrated(): Promise<boolean> {
    const marker = await readCredentialFile(this.migrationMarker);
    if (marker !== undefined && marker !== '1\n') throw new Error('Invalid provider migration state.');
    return marker !== undefined;
  }

  async readStored(providerId: string): Promise<StoredCredential | undefined> {
    return providerEntry(await this.readFile(), providerId);
  }

  async replaceStored(providerId: string, expected: StoredCredential | undefined, next: StoredCredential | undefined): Promise<boolean> {
    validateProviderId(providerId);
    return withCredentialFileLock(this.filename, async () => {
      const file = await this.readFile();
      if (!isDeepStrictEqual(providerEntry(file, providerId), expected)) return false;
      if (isDeepStrictEqual(expected, next)) return true;
      if (next === undefined) delete file[providerId];
      else {
        file[providerId] = next;
        providerEntry(file, providerId);
      }
      await writeCredentialFile(this.filename, `${JSON.stringify(file, null, 2)}\n`);
      return true;
    }, undefined, authLockWaitMs);
  }

  async read(providerId: string, options?: CredentialReadOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    const entry = await this.readStored(providerId);
    if (!trusted(providerId, entry)) {
      throw new CredentialReconfirmationError('Reconfigure Z.AI for its native endpoint.');
    }
    options?.signal?.throwIfAborted();
    return toCredential(entry, options?.endpoint);
  }

  async list(options?: { signal?: AbortSignal }): Promise<CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const file = await this.readFile();
    options?.signal?.throwIfAborted();
    return Object.keys(file).flatMap(providerId => {
      try {
        const entry = providerEntry(file, providerId);
        return entry ? [{ providerId, type: entry.type }] : [];
      } catch {
        return [];
      }
    });
  }

  modify(providerId: string, updater: (current: Credential | undefined) => Credential | undefined | Promise<Credential | undefined>,
    options?: CredentialReadOptions | AbortSignal): Promise<Credential | undefined> {
    validateProviderId(providerId);
    const signal = operationSignal(options);
    const endpoint = options instanceof AbortSignal ? undefined : options?.endpoint;
    return new Promise((resolve, reject) => {
      void withCredentialFileLock(this.filename, async () => {
        const file = await this.readFile();
        const entry = providerEntry(file, providerId);
        const current = trusted(providerId, entry) ? toCredential(entry, endpoint) : undefined;
        signal?.throwIfAborted();
        // A cancelled waiter can leave promptly. The updater keeps ownership until it settles.
        const listener = signal && addAbortListener(signal, () => reject(signal.reason));
        let next: Credential | undefined;
        try {
          next = await updater(structuredClone(current));
        } finally {
          listener?.[Symbol.dispose]();
        }
        signal?.throwIfAborted();
        if (next === undefined) return current === undefined ? undefined : toCredential(entry, endpoint);
        const stored = next.type === 'api_key' && entry?.type === 'api_key' && entry.endpoint
          ? { ...next, endpoint: entry.endpoint } : next;
        file[providerId] = providerId === 'zai' && stored.type === 'api_key' ? { ...stored, nativeZai: true } : stored;
        const result = toCredential(providerEntry(file, providerId), endpoint);
        await writeCredentialFile(this.filename, `${JSON.stringify(file, null, 2)}\n`, signal);
        return result;
      }, signal, authLockWaitMs).then(resolve, reject);
    });
  }

  async delete(providerId: string, options?: { signal?: AbortSignal }): Promise<void> {
    validateProviderId(providerId);
    await this.remove(providerId, false, options?.signal);
  }

  private async remove(providerId: string, validate: boolean, signal?: AbortSignal): Promise<void> {
    await withCredentialFileLock(this.filename, async () => {
      const file = await this.readFile();
      if (!Object.hasOwn(file, providerId)) return;
      if (validate) providerEntry(file, providerId);
      delete file[providerId];
      await writeCredentialFile(this.filename, `${JSON.stringify(file, null, 2)}\n`, signal);
    }, signal, authLockWaitMs);
  }

  async migrateLegacyProviders(customProviders: readonly string[] = []): Promise<void> {
    await withCredentialFileLock(this.filename, async () => {
      if (await this.migrated()) return;
      const contents = await readCredentialFile(this.filename);
      const file = parseAuthFile(contents);
      if (contents !== undefined) {
        const backup = this.migrationBackupPath;
        if (await readCredentialFile(backup) === undefined) await writeCredentialFile(backup, contents);
      }
      const legacy = (['qwen', 'zai'] as const).filter(id => {
        if (customProviders.includes(id) || !Object.hasOwn(file, id)) return false;
        const entry = file[id];
        return !isRecord(entry) || (!(entry.type === 'api_key' && Object.hasOwn(entry, 'endpoint'))
          && !(id === 'zai' && entry.nativeZai === true));
      });
      if (legacy.length) {
        for (const id of legacy) delete file[id];
        await writeCredentialFile(this.filename, `${JSON.stringify(file, null, 2)}\n`);
      }
      await writeCredentialFile(this.migrationMarker, '1\n');
    }, undefined, authLockWaitMs);
  }

  async readStatus(providerId: string, options?: CredentialReadOptions): Promise<CredentialStatus> {
    try {
      return { state: await this.read(providerId, options) ? 'configured' : 'missing' };
    } catch (error) {
      options?.signal?.throwIfAborted();
      if (error instanceof CredentialReconfirmationError) return { state: 'needs-confirmation', message: error.message };
      return { state: 'error', message: (error as Error).message };
    }
  }

  async readApiKey(providerId: string, options?: CredentialReadOptions): Promise<string> {
    const entry = await this.read(providerId, options);
    if (entry?.type !== 'api_key' || !entry.key) throw new Error(`${providerId} API Key is not configured.`);
    return entry.key;
  }

  async saveApiKey(providerId: string, key: string, endpoint?: CredentialEndpoint, options?: { replaceOAuth?: boolean }): Promise<void> {
    validateProviderId(providerId);
    validateApiKey(key);
    const binding = endpoint && { baseUrl: normalizeCredentialBaseUrl(endpoint.baseUrl), api: endpoint.api };
    await withCredentialFileLock(this.filename, async () => {
      const file = await this.readFile();
      const previous = providerEntry(file, providerId);
      if (previous?.type === 'oauth' && options?.replaceOAuth !== true) throw new OAuthReplacementRequiredError();
      file[providerId] = {
        type: 'api_key', key,
        ...(previous?.type === 'api_key' && previous.env && { env: previous.env }),
        ...(binding && { endpoint: binding }), ...(providerId === 'zai' && { nativeZai: true }),
      };
      providerEntry(file, providerId);
      await writeCredentialFile(this.filename, `${JSON.stringify(file, null, 2)}\n`);
    }, undefined, authLockWaitMs);
  }

  async deleteApiKey(providerId: string): Promise<void> {
    validateProviderId(providerId);
    await this.remove(providerId, true);
  }

  watch(onChange: () => void): () => void {
    return watchFileChanges(this.filename, onChange);
  }
}

export class OAuthReplacementRequiredError extends Error {
  constructor() { super('Confirm replacement of the current OAuth credential.'); }
}
