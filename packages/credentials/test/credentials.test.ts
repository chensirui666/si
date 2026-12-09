import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Credentials, loadOrCreateBrowserSecret } from '../src/index.js';

vi.mock('node:fs/promises', async (original) => ({ ...await original<typeof import('node:fs/promises')>() }));

const exec = promisify(execFile);
let scratch: string;
let filename: string;
const fileContent = (secret = 'A'.repeat(43)) => JSON.stringify({ version: 1, secret });

beforeEach(async () => {
  scratch = await fs.mkdtemp(join(tmpdir(), 'agent-learning-credentials-'));
  filename = join(scratch, 'private', 'browser-auth.json');
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.chmod(dirname(filename), 0o700).catch(() => {});
  await fs.rm(scratch, { recursive: true, force: true });
});

async function existing(contents = fileContent(), mode = 0o600) {
  await fs.mkdir(dirname(filename), { mode: 0o700 });
  await fs.writeFile(filename, contents, { mode });
}

describe('loadOrCreateBrowserSecret', () => {
  it('creates a canonical 32-byte secret with owner-only directory and file permissions', async () => {
    const secret = await loadOrCreateBrowserSecret(filename);
    expect(Buffer.isBuffer(secret)).toBe(true);
    expect(secret.byteLength).toBe(32);
    expect(await fs.readFile(filename, 'utf8')).toBe(`${JSON.stringify({ version: 1, secret: secret.toString('base64url') })}\n`);
    expect(secret.toString('base64url')).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect((await fs.stat(dirname(filename))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json']);
  });

  it('returns one value to simultaneous callers without leaving lock or temporary files', async () => {
    const secrets = await Promise.all(Array.from({ length: 16 }, () => loadOrCreateBrowserSecret(filename)));
    expect(new Set(secrets.map(secret => secret.toString('hex'))).size).toBe(1);
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json']);
  });

  it('shares the first secret across real Node processes', async () => {
    const source = new URL('../src/index.ts', import.meta.url).href;
    const program = `
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(specifier, context, next) {
        return next(specifier.startsWith('.') && specifier.endsWith('.js') && !context.parentURL?.includes('/node_modules/') ? specifier.slice(0, -3) + '.ts' : specifier, context);
      }});
      const { loadOrCreateBrowserSecret } = await import(${JSON.stringify(source)});
      console.log((await loadOrCreateBrowserSecret(process.argv[1])).toString('hex'));
    `;
    const children = await Promise.all(Array.from({ length: 6 }, () => exec(process.execPath, ['--input-type=module', '-e', program, filename])));
    expect(new Set(children.map(child => child.stdout.trim())).size).toBe(1);
    expect(children[0].stdout.trim()).toMatch(/^[a-f0-9]{64}$/);
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json']);
  });

  it('does not rewrite an existing valid file or change its modification time', async () => {
    const text = fileContent(randomBytes(32).toString('base64url'));
    await existing(text);
    await fs.utimes(filename, 1_000, 1_000);
    const before = await fs.stat(filename);
    const secret = await loadOrCreateBrowserSecret(filename);
    expect(secret.toString('base64url')).toBe(JSON.parse(text).secret);
    expect(await fs.readFile(filename, 'utf8')).toBe(text);
    expect((await fs.stat(filename)).mtimeMs).toBe(before.mtimeMs);
  });

  it.each([
    ['bad JSON', '{"secret":"do-not-print-me",'],
    ['wrong version', JSON.stringify({ version: 2, secret: 'A'.repeat(43) })],
    ['missing version', JSON.stringify({ secret: 'A'.repeat(43) })],
    ['non-object', 'null'],
    ['wrong secret type', JSON.stringify({ version: 1, secret: 123 })],
    ['short secret', fileContent('A'.repeat(42))],
    ['long secret', fileContent('A'.repeat(44))],
    ['padded base64', fileContent(`${'A'.repeat(43)}=`)],
    ['non-url alphabet', fileContent(`${'A'.repeat(42)}+`)],
    ['non-canonical final bits', fileContent(`${'A'.repeat(42)}B`)],
  ])('rejects %s and preserves the original file', async (_description, text) => {
    await existing(text);
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/invalid/i);
    expect(await fs.readFile(filename, 'utf8')).toBe(text);
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json']);
  });

  it.each([0o644, 0o660, 0o600 & ~0o400])('rejects file permissions %i without rewriting', async (mode) => {
    await existing();
    await fs.chmod(filename, mode);
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/permission/i);
    expect((await fs.stat(filename)).mode & 0o777).toBe(mode);
  });

  it('rejects a shared directory rather than silently changing its permissions', async () => {
    await existing();
    await fs.chmod(dirname(filename), 0o755);
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/permission/i);
    expect((await fs.stat(dirname(filename))).mode & 0o777).toBe(0o755);
  });

  it('rejects a symlinked credential file and leaves its referent unchanged', async () => {
    await fs.mkdir(dirname(filename), { mode: 0o700 });
    const other = join(scratch, 'other.json');
    await fs.writeFile(other, fileContent(), { mode: 0o600 });
    await fs.symlink(other, filename);
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/regular file/i);
    expect((await fs.lstat(filename)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(other, 'utf8')).toBe(fileContent());
  });

  it('rejects a symlinked credential directory without creating a file in its referent', async () => {
    const other = join(scratch, 'other');
    await fs.mkdir(other, { mode: 0o700 });
    await fs.symlink(other, dirname(filename));
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/directory/i);
    expect(await fs.readdir(other)).toEqual([]);
  });

  it('rejects a non-regular credential path without waiting on it', async () => {
    await fs.mkdir(filename, { recursive: true, mode: 0o700 });
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/regular file/i);
  });

  it('re-reads under a contended lock and preserves the holder’s committed value', async () => {
    await fs.mkdir(dirname(filename), { mode: 0o700 });
    const lock = `${filename}.lock`;
    await fs.writeFile(lock, 'holder\n', { mode: 0o600 });
    const loading = loadOrCreateBrowserSecret(filename);
    await new Promise(resolve => setTimeout(resolve, 80));
    await fs.writeFile(filename, fileContent(), { mode: 0o600 });
    await fs.rm(lock);
    expect(await loading).toEqual(Buffer.alloc(32));
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json']);
  });

  it('times out on a leftover lock without deleting an unowned lock', async () => {
    await fs.mkdir(dirname(filename), { mode: 0o700 });
    const lock = `${filename}.lock`;
    await fs.writeFile(lock, 'leftover\n', { mode: 0o600 });
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/lock/i);
    expect(await fs.readFile(lock, 'utf8')).toBe('leftover\n');
    expect(await fs.readdir(dirname(filename))).toEqual(['browser-auth.json.lock']);
  });

  it('reports unreadable file failures without exposing file content or an underlying error', async () => {
    await existing();
    vi.spyOn(fs, 'open').mockRejectedValueOnce(new Error('do-not-print-me'));
    const failure = await loadOrCreateBrowserSecret(filename).then(() => undefined, error => error);
    expect(String(failure)).toMatch(/read/i);
    expect(String(failure)).not.toContain('do-not-print-me');
    expect(await fs.readFile(filename, 'utf8')).toBe(fileContent());
  });

  it('rejects an unwritable directory before creating a lock even for privileged users', async () => {
    await fs.mkdir(dirname(filename), { mode: 0o500 });
    await expect(loadOrCreateBrowserSecret(filename)).rejects.toThrow(/permission/i);
    expect(await fs.readdir(dirname(filename))).toEqual([]);
  });

  it('cleans its lock and temporary file when atomic rename fails, without exposing the error', async () => {
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('do-not-print-me'));
    const failure = await loadOrCreateBrowserSecret(filename).then(() => undefined, error => error);
    expect(String(failure)).toMatch(/write/i);
    expect(String(failure)).not.toContain('do-not-print-me');
    expect(await fs.readdir(dirname(filename))).toEqual([]);
  });

  it('does not expose a read handle close failure', async () => {
    await existing();
    const file = await fs.open(filename, 'r');
    const close = file.close.bind(file);
    vi.spyOn(file, 'close').mockImplementationOnce(async () => {
      await close();
      throw new Error('do-not-print-me');
    });
    vi.spyOn(fs, 'open').mockResolvedValueOnce(file);
    const failure = await loadOrCreateBrowserSecret(filename).then(() => undefined, error => error);
    expect(String(failure)).toMatch(/close/i);
    expect(String(failure)).not.toContain('do-not-print-me');
    expect(await fs.readFile(filename, 'utf8')).toBe(fileContent());
  });

  it('removes the unpublished lock candidate if its handle fails to close', async () => {
    const open = fs.open;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]).includes('.lock.') && String(args[0]).endsWith('.tmp')) {
        const close = file.close.bind(file);
        vi.spyOn(file, 'close').mockImplementationOnce(async () => {
          await close();
          throw new Error('do-not-print-me');
        });
      }
      return file;
    });
    const failure = await loadOrCreateBrowserSecret(filename).then(() => undefined, error => error);
    expect(String(failure)).toMatch(/lock/i);
    expect(String(failure)).not.toContain('do-not-print-me');
    expect(await fs.readdir(dirname(filename))).toEqual([]);
  });

  it('removes a partial temporary file when writing its contents fails', async () => {
    const open = fs.open;
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]).endsWith('.tmp') && !String(args[0]).includes('.lock.')) {
        vi.spyOn(file, 'writeFile').mockRejectedValueOnce(new Error('do-not-print-me'));
      }
      return file;
    });
    const failure = await loadOrCreateBrowserSecret(filename).then(() => undefined, error => error);
    expect(String(failure)).toMatch(/write/i);
    expect(String(failure)).not.toContain('do-not-print-me');
    expect(await fs.readdir(dirname(filename))).toEqual([]);
  });
});


describe('model credentials', () => {
  let credentials: Credentials;
  beforeEach(() => {
    filename = join(scratch, 'private', 'auth.json');
    credentials = new Credentials(filename);
  });

  it('starts missing without creating files, and saves, replaces, rereads and deletes the current Key', async () => {
    expect(await credentials.readStatus('deepseek')).toEqual({ state: 'missing' });
    await expect(credentials.readApiKey('deepseek')).rejects.toThrow(/not configured/i);
    await expect(fs.stat(filename)).rejects.toMatchObject({ code: 'ENOENT' });
    await credentials.saveApiKey('deepseek', 'first-test-key');
    expect((await fs.stat(dirname(filename))).mode & 0o777).toBe(0o700);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
    expect(await credentials.readStatus('deepseek')).toEqual({ state: 'configured' });
    expect(await credentials.readApiKey('deepseek')).toBe('first-test-key');
    await credentials.saveApiKey('deepseek', 'replacement-test-key');
    expect(await new Credentials(filename).readApiKey('deepseek')).toBe('replacement-test-key');
    await credentials.deleteApiKey('deepseek');
    expect(await credentials.readStatus('deepseek')).toEqual({ state: 'missing' });
    await expect(credentials.readApiKey('deepseek')).rejects.toThrow(/not configured/i);
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
  });

  it('keeps deployment env when replacing an API key and replaces an OAuth credential entirely', async () => {
    const env = { CLOUDFLARE_ACCOUNT_ID: 'account-id', CLOUDFLARE_GATEWAY_ID: 'gateway-id' };
    await credentials.modify('cloudflare-ai-gateway', () => ({ type: 'api_key', env }));
    await credentials.saveApiKey('cloudflare-ai-gateway', 'first-key');
    await credentials.saveApiKey('cloudflare-ai-gateway', 'replacement-key');
    expect(await credentials.readStored('cloudflare-ai-gateway')).toEqual({ type: 'api_key', key: 'replacement-key', env });
    const oauth = { type: 'oauth' as const, access: 'access', refresh: 'refresh', expires: 1 };
    await credentials.modify('anthropic', () => oauth);
    await expect(credentials.saveApiKey('anthropic', 'replacement-key')).rejects.toThrow(/confirm replacement/i);
    expect(await credentials.readStored('anthropic')).toEqual(oauth);
    await credentials.saveApiKey('anthropic', 'replacement-key', undefined, { replaceOAuth: true });
    expect(await credentials.readStored('anthropic')).toEqual({ type: 'api_key', key: 'replacement-key' });
  });

  it.each(['', '   ', 'bad\nkey', 'bad\rkey', 'bad\0key', '模型密钥'])('rejects invalid Key %j without creating a file', async key => {
    await expect(credentials.saveApiKey('deepseek', key)).rejects.toThrow(/key/i);
    expect(await credentials.readStatus('deepseek')).toEqual({ state: 'missing' });
    await expect(fs.stat(filename)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['invalid JSON', '{"deepseek":{"key":"secret-do-not-print"},'],
    ['non-object', 'null'],
    ['array', '[]'],
    ['invalid provider', '{"deepseek":null}'],
    ['wrong type', '{"deepseek":{"type":"oauth","key":"secret-do-not-print"}}'],
    ['non-string Key', '{"deepseek":{"type":"api_key","key":123}}'],
    ['empty Key', '{"deepseek":{"type":"api_key","key":""}}'],
    ['invalid header', '{"deepseek":{"type":"api_key","key":"bad\\nkey"}}'],
  ])('reports %s without exposing or overwriting the file', async (_name, text) => {
    await existing(text);
    const status = await credentials.readStatus('deepseek');
    expect(status.state).toBe('error');
    expect(JSON.stringify(status)).not.toContain('secret-do-not-print');
    await expect(credentials.readApiKey('deepseek')).rejects.toThrow();
    await expect(credentials.saveApiKey('deepseek', 'new-key')).rejects.toThrow();
    await expect(credentials.deleteApiKey('deepseek')).rejects.toThrow();
    expect(await fs.readFile(filename, 'utf8')).toBe(text);
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
  });

  it('preserves other provider entries under contended concurrent writes', async () => {
    await existing('{"other":{"type":"api_key","key":"unrelated-key"}}');
    const lock = `${filename}.lock`;
    await fs.writeFile(lock, 'holder\n', { mode: 0o600 });
    const saving = credentials.saveApiKey('deepseek', 'new-key');
    await new Promise(resolve => setTimeout(resolve, 60));
    await fs.writeFile(filename, '{"other":{"type":"api_key","key":"updated-by-lock-holder"}}');
    await fs.rm(lock);
    await saving;
    await Promise.all(Array.from({ length: 8 }, (_, index) => credentials.saveApiKey('deepseek', `key-${index}`)));
    const saved = JSON.parse(await fs.readFile(filename, 'utf8'));
    expect(saved.other).toEqual({ type: 'api_key', key: 'updated-by-lock-holder' });
    expect(saved.deepseek.key).toMatch(/^key-[0-7]$/);
    await credentials.deleteApiKey('deepseek');
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({ other: { type: 'api_key', key: 'updated-by-lock-holder' } });
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
  });

  it('serializes real process writers without dropping unrelated entries', async () => {
    await existing('{"other":{"type":"api_key","key":"unrelated-key"}}');
    const source = new URL('../src/index.ts', import.meta.url).href;
    const program = `
      import { registerHooks } from 'node:module';
      registerHooks({ resolve(specifier, context, next) {
        return next(specifier.startsWith('.') && specifier.endsWith('.js') && !context.parentURL?.includes('/node_modules/') ? specifier.slice(0, -3) + '.ts' : specifier, context);
      }});
      const { Credentials } = await import(${JSON.stringify(source)});
      await new Credentials(process.argv[1]).saveApiKey('deepseek', process.argv[2]);
    `;
    await Promise.all(Array.from({ length: 4 }, (_, index) => exec(process.execPath, ['--input-type=module', '-e', program, filename, `process-${index}`])));
    const saved = JSON.parse(await fs.readFile(filename, 'utf8'));
    expect(saved.other.key).toBe('unrelated-key');
    expect(saved.deepseek.key).toMatch(/^process-[0-3]$/);
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
  });

  it.each([0o644, 0o660, 0o200])('rejects unsafe file permissions %i without changing them', async mode => {
    await existing('{"deepseek":{"type":"api_key","key":"private-key"}}');
    await fs.chmod(filename, mode);
    expect(await credentials.readStatus('deepseek')).toMatchObject({ state: 'error' });
    await expect(credentials.saveApiKey('deepseek', 'new-key')).rejects.toThrow(/permission/i);
    await expect(credentials.deleteApiKey('deepseek')).rejects.toThrow(/permission/i);
    expect((await fs.stat(filename)).mode & 0o777).toBe(mode);
  });

  it('rejects unsafe directories and symbolic links for both reads and writes', async () => {
    await existing('{}');
    await fs.chmod(dirname(filename), 0o755);
    expect(await credentials.readStatus('deepseek')).toMatchObject({ state: 'error' });
    await expect(credentials.saveApiKey('deepseek', 'new-key')).rejects.toThrow(/permission/i);
    await fs.chmod(dirname(filename), 0o700);
    await fs.rename(filename, join(scratch, 'referent.json'));
    await fs.symlink(join(scratch, 'referent.json'), filename);
    expect(await credentials.readStatus('deepseek')).toMatchObject({ state: 'error' });
    await expect(credentials.saveApiKey('deepseek', 'new-key')).rejects.toThrow(/regular file/i);
    expect(await fs.readFile(join(scratch, 'referent.json'), 'utf8')).toBe('{}');
  });

  it('reports filesystem failures without exposing the cause and preserves existing data', async () => {
    await credentials.saveApiKey('deepseek', 'private-key');
    const text = await fs.readFile(filename, 'utf8');
    vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('private-key'));
    const failure = await credentials.saveApiKey('deepseek', 'replacement').then(() => undefined, error => error);
    expect(String(failure)).toMatch(/write/i);
    expect(String(failure)).not.toContain('private-key');
    expect(await fs.readFile(filename, 'utf8')).toBe(text);
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
    vi.spyOn(fs, 'open').mockRejectedValueOnce(new Error('private-key'));
    const status = await credentials.readStatus('deepseek');
    expect(status).toMatchObject({ state: 'error' });
    expect(JSON.stringify(status)).not.toContain('private-key');
  });

  it('does not return the previous Key after external corruption, removal or replacement', async () => {
    await credentials.saveApiKey('deepseek', 'old-key');
    expect(await credentials.readApiKey('deepseek')).toBe('old-key');
    await fs.writeFile(filename, '{');
    expect(await credentials.readStatus('deepseek')).toMatchObject({ state: 'error' });
    await expect(credentials.readApiKey('deepseek')).rejects.toThrow();
    await fs.rm(filename);
    expect(await credentials.readStatus('deepseek')).toEqual({ state: 'missing' });
    await expect(credentials.readApiKey('deepseek')).rejects.toThrow(/not configured/i);
    await fs.writeFile(filename, '{"deepseek":{"type":"api_key","key":"external-key"}}', { mode: 0o600 });
    expect(await credentials.readApiKey('deepseek')).toBe('external-key');
  });

  it('watches external creation, atomic replacement, permissions, invalid JSON, repair and deletion, then stops', async () => {
    let changes = 0;
    const stop = credentials.watch(() => { changes++; });
    try {
      await vi.waitFor(() => expect(changes).toBeGreaterThan(0), { timeout: 3_000 });
      async function changed(operation: () => Promise<unknown>, state: string, operationName = state) {
        const before = changes;
        await operation();
        await vi.waitFor(() => expect(changes, operationName).toBeGreaterThan(before), { timeout: 3_000 });
        expect(await credentials.readStatus('deepseek')).toMatchObject({ state });
      }
      await changed(async () => {
        await fs.mkdir(dirname(filename), { mode: 0o700 });
        await fs.writeFile(filename, '{"deepseek":{"type":"api_key","key":"outside-key"}}', { mode: 0o600 });
      }, 'configured', 'initial creation');
      await changed(async () => {
        const temporary = `${filename}.outside`;
        await fs.writeFile(temporary, '{"deepseek":{"type":"api_key","key":"replaced-key"}}', { mode: 0o600 });
        await fs.rename(temporary, filename);
      }, 'configured', 'atomic replacement');
      expect(await credentials.readApiKey('deepseek')).toBe('replaced-key');
      await changed(() => fs.chmod(dirname(filename), 0o755), 'error', 'directory permission change');
      await changed(() => fs.chmod(dirname(filename), 0o700), 'configured', 'directory permission repair');
      await changed(() => fs.chmod(filename, 0o644), 'error', 'file permission change');
      await changed(() => fs.chmod(filename, 0o600), 'configured', 'file permission repair');
      await changed(() => fs.writeFile(filename, '{'), 'error');
      await changed(() => fs.writeFile(filename, '{}'), 'missing');
      await changed(() => fs.rm(filename), 'missing');
      stop();
      const before = changes;
      await fs.writeFile(filename, '{}', { mode: 0o600 });
      await new Promise(resolve => setTimeout(resolve, 250));
      expect(changes).toBe(before);
    } finally {
      stop();
    }
  });
});

it('updates providers independently, including concurrent writes and a damaged unrelated entry', async () => {
  const credentials = new Credentials(filename);
  await Promise.all([
    credentials.saveApiKey('deepseek', 'model-test-key'),
    credentials.saveApiKey('tavily', 'web-test-key'),
  ]);
  expect(await credentials.readApiKey('deepseek')).toBe('model-test-key');
  expect(await credentials.readApiKey('tavily')).toBe('web-test-key');
  await credentials.deleteApiKey('tavily');
  expect(await credentials.readStatus('tavily')).toEqual({ state: 'missing' });
  expect(await credentials.readStatus('deepseek')).toEqual({ state: 'configured' });
  const invalid = JSON.stringify({ deepseek: { type: 'api_key', key: 'model-test-key' }, tavily: { key: 42 } });
  await fs.writeFile(filename, invalid);
  await expect(credentials.saveApiKey('tavily', 'replacement')).rejects.toThrow();
  expect(await fs.readFile(filename, 'utf8')).toBe(invalid);
  expect(await credentials.readApiKey('deepseek')).toBe('model-test-key');
});

describe('Pi credential store', () => {
  let credentials: Credentials;
  const oauth = { type: 'oauth' as const, access: 'old-access', refresh: 'old-refresh', expires: 42, accountId: 'native-account' };

  beforeEach(() => {
    filename = join(scratch, 'private', 'auth.json');
    credentials = new Credentials(filename);
  });

  it('re-reads OAuth tokens under the lock, preserves extensions, and omits secrets from metadata', async () => {
    await credentials.modify('openai-codex', () => oauth);
    const refresh = vi.fn(async () => ({ ...oauth, access: 'new-access', refresh: 'rotated-refresh', expires: Date.now() + 60_000 }));
    const updater = async (current: Awaited<ReturnType<Credentials['read']>>) =>
      current?.type === 'oauth' && current.expires < Date.now() ? refresh() : undefined;
    const second = new Credentials(filename);
    const [first, next] = await Promise.all([credentials.modify('openai-codex', updater), second.modify('openai-codex', updater)]);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(first).toEqual(next);
    expect(await second.read('openai-codex')).toMatchObject({ access: 'new-access', refresh: 'rotated-refresh', accountId: 'native-account' });
    expect(await second.modify('openai-codex', current => {
      if (current?.type === 'oauth') current.access = 'mutation-without-return';
      return undefined;
    })).toEqual(first);
    expect(await second.list()).toEqual([{ providerId: 'openai-codex', type: 'oauth' }]);
    expect((await fs.stat(filename)).mode & 0o777).toBe(0o600);
    await Promise.all([second.delete('openai-codex'), credentials.delete('openai-codex')]);
    expect(await credentials.read('openai-codex')).toBeUndefined();
  });

  it('cancels a lock waiter and prevents a late cancelled updater from being written', async () => {
    await credentials.modify('openai-codex', () => oauth);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const updating = new AbortController();
    const active = credentials.modify('openai-codex', async () => {
      entered.resolve();
      await release.promise;
      return { ...oauth, access: 'late-access' };
    }, updating.signal);
    await entered.promise;
    const waiting = new AbortController();
    const nextUpdate = vi.fn(() => undefined);
    const next = credentials.modify('openai-codex', nextUpdate, waiting.signal);
    waiting.abort();
    await expect(next).rejects.toMatchObject({ name: 'AbortError' });
    updating.abort();
    await expect(active).rejects.toMatchObject({ name: 'AbortError' });
    expect(await fs.stat(`${filename}.lock`)).toBeDefined();
    release.resolve();
    expect(await credentials.modify('openai-codex', () => undefined)).toEqual(oauth);
    expect(nextUpdate).not.toHaveBeenCalled();
  });

  it('honors cancellation before rename and reports the committed result when rename has started', async () => {
    await credentials.modify('openai-codex', () => oauth);
    const preparing = new AbortController();
    const open = fs.open;
    const stub = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const file = await open(...args);
      if (String(args[0]).endsWith('.tmp') && !String(args[0]).includes('.lock.')) {
        const close = file.close.bind(file);
        vi.spyOn(file, 'close').mockImplementationOnce(async () => { await close(); preparing.abort(); });
      }
      return file;
    });
    await expect(credentials.modify('openai-codex', () => ({ ...oauth, access: 'discarded' }), preparing.signal))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(await credentials.read('openai-codex')).toEqual(oauth);
    expect(await fs.readdir(dirname(filename))).toEqual(['auth.json']);
    stub.mockRestore();
    const committing = new AbortController();
    const rename = fs.rename;
    vi.spyOn(fs, 'rename').mockImplementationOnce(async (...args) => { committing.abort(); await rename(...args); });
    const newToken = { ...oauth, access: 'committed' };
    await expect(credentials.modify('openai-codex', () => newToken, committing.signal)).resolves.toEqual(newToken);
    expect(await credentials.read('openai-codex')).toEqual(newToken);
  });

  it('checks both binding fields before providing a standard credential and accepts unbound Pi keys', async () => {
    const endpoint = { baseUrl: 'https://GATEWAY.test:443/api///', api: 'openai-completions' };
    await credentials.saveApiKey('gateway', 'bound-key', endpoint);
    const normalized = { ...endpoint, baseUrl: 'https://gateway.test/api' };
    expect(await credentials.read('gateway', { endpoint: normalized })).toEqual({ type: 'api_key', key: 'bound-key' });
    for (const mismatch of [{ ...normalized, baseUrl: normalized.baseUrl + '2' }, { ...normalized, api: 'openai-responses' }]) {
      expect(await credentials.readStatus('gateway', { endpoint: mismatch })).toMatchObject({ state: 'needs-confirmation' });
      await expect(credentials.read('gateway', { endpoint: mismatch })).rejects.toThrow(/confirm/i);
    }
    await expect(credentials.read('gateway')).rejects.toThrow(/confirm/i);
    await fs.writeFile(filename, JSON.stringify({ gateway: { type: 'api_key', key: 'manual-key', env: { REGION: 'local' } }, malformed: { type: 'oauth' } }));
    expect(await credentials.list()).toEqual([{ providerId: 'gateway', type: 'api_key' }]);
    expect(await credentials.read('gateway', { endpoint })).toEqual({ type: 'api_key', key: 'manual-key', env: { REGION: 'local' } });
    expect(await credentials.readStatus('malformed')).toMatchObject({ state: 'error' });
    expect(await credentials.readStatus('missing')).toEqual({ state: 'missing' });
    await credentials.delete('malformed');
    expect(await credentials.read('gateway', { endpoint })).toMatchObject({ key: 'manual-key' });
  });

  it('backs up the exact old file before migrating, retries a failed write, and preserves new native Z.AI after restart', async () => {
    const key = (value: string) => ({ type: 'api_key', key: value });
    const original = JSON.stringify({ zai: key('old-glm'), qwen: key('old-bailian'), deepseek: { ...key('deepseek'), unrelated: true } });
    await existing(original);
    expect(await credentials.readStatus('zai')).toMatchObject({ state: 'needs-confirmation' });
    const rename = fs.rename;
    const spy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to === filename) throw new Error('test write failure');
      return rename(from, to);
    });
    await expect(credentials.migrateLegacyProviders()).rejects.toThrow(/write/);
    expect(await fs.readFile(filename, 'utf8')).toBe(original);
    const backup = `${filename}.before-native-providers-v1`;
    expect(await fs.readFile(backup, 'utf8')).toBe(original);
    expect((await fs.stat(backup)).mode & 0o777).toBe(0o600);
    spy.mockRestore();
    await Promise.all([credentials.migrateLegacyProviders(), new Credentials(filename).migrateLegacyProviders()]);
    expect(JSON.parse(await fs.readFile(filename, 'utf8'))).toEqual({ deepseek: { ...key('deepseek'), unrelated: true } });
    await credentials.saveApiKey('zai', 'native-glm');
    const restarted = new Credentials(filename);
    await restarted.migrateLegacyProviders();
    expect(await restarted.read('zai')).toEqual(key('native-glm'));
    expect(await fs.readFile(backup, 'utf8')).toBe(original);
    await fs.writeFile(filename, original);
    expect(await restarted.readStatus('zai')).toMatchObject({ state: 'needs-confirmation' });
  });

  it('replaces an ambiguous Z.AI entry only through reconfiguration', async () => {
    await existing('{"zai":{"type":"api_key","key":"unknown-origin"}}');
    expect(await credentials.readStatus('zai')).toMatchObject({ state: 'needs-confirmation' });
    await credentials.saveApiKey('zai', 'confirmed-key');
    expect(await new Credentials(filename).readApiKey('zai')).toBe('confirmed-key');
  });

  it('never removes endpoint-bound credentials when migrating old provider IDs', async () => {
    const endpoint = { baseUrl: 'https://custom-model.test/v1', api: 'openai-completions' };
    const qwen = { type: 'api_key', key: 'custom-qwen', endpoint };
    const zai = { type: 'api_key', key: 'custom-zai', endpoint };
    const original = JSON.stringify({ qwen, zai });
    await existing(original);
    await credentials.migrateLegacyProviders();
    expect(await fs.readFile(filename, 'utf8')).toBe(original);
    expect(await credentials.readApiKey('qwen', { endpoint })).toBe('custom-qwen');
  });
});

it('recovers a dead owner with concurrent waiters and never takes an old live lock', async () => {
  const directory = await fs.mkdtemp(join(tmpdir(), 'si-dead-lock-'));
  try {
    const filename = join(directory, 'auth.json');
    const lock = filename + '.lock';
    await fs.writeFile(lock, '2147483647 1\n', { mode: 0o600 });
    const first = new Credentials(filename), second = new Credentials(filename);
    await Promise.all([first.saveApiKey('deepseek', 'first-key'), second.saveApiKey('tavily', 'second-key')]);
    expect(await first.readApiKey('deepseek')).toBe('first-key');
    expect(await second.readApiKey('tavily')).toBe('second-key');
    await fs.writeFile(lock, `${process.pid} 1\n`, { mode: 0o600 });
    await expect(first.modify('deepseek', () => ({ type: 'api_key', key: 'unexpected' }), AbortSignal.timeout(80))).rejects.toThrow();
    expect(await fs.readFile(lock, 'utf8')).toBe(`${process.pid} 1\n`);
    expect(await first.readApiKey('deepseek')).toBe('first-key');
    await fs.writeFile(lock, '');
    const expired = new Date(Date.now() - 6 * 60_000);
    await fs.utimes(lock, expired, expired);
    await first.saveApiKey('deepseek', 'recovered-orphan');
    expect(await first.readApiKey('deepseek')).toBe('recovered-orphan');
  } finally { await fs.rm(directory, { recursive: true, force: true }); }
});
