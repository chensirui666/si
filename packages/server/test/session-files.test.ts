import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { WebServer } from '../src/webserver/index.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8xkAAAAASUVORK5CYII=', 'base64')
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture(desktop = true, legacyAuth?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-files-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'workspace')
  const memoryDirectory = join(dir, 'memory')
  await mkdir(workspace)
  await mkdir(memoryDirectory)
  const modelAuthPath = join(dir, 'credentials.json')
  if (legacyAuth !== undefined) await writeFile(modelAuthPath, legacyAuth, { mode: 0o600 })
  const execute = vi.fn(async (_command: string, _args: string[], signal: AbortSignal) => { signal.throwIfAborted() })
  const server = new WebServer({
    port: 0, browserSecretPath: join(dir, 'browser.json'), modelAuthPath,
    modelsConfigPath: join(dir, 'models.json'), sessionPath: join(dir, 'sessions.sqlite'),
    workspacePath: join(dir, 'workspaces.json'), webSettingsPath: join(dir, 'settings.json'),
    memoryDirectory, globalContextDirectory: join(dir, 'context'), skillHome: dir,
    directoryPicker: async () => workspace, plugins: { refreshOnStart: false },
    ...(legacyAuth !== undefined && { migrateLegacyModelProviders: true }),
    fileDesktop: desktop ? execute : false,
  })
  const app = await server.start()
  cleanup.push(() => server.close())
  const auth = await fetch(app.authUrl, { redirect: 'manual' })
  const cookie = auth.headers.getSetCookie()[0]!.split(';', 1)[0]!
  const pick = await fetch(app.url + '/api/workspaces/pick', { method: 'POST', headers: { Cookie: cookie } })
  const { workspaceId } = await pick.json()
  const session = await fetch(app.url + '/api/sessions', {
    method: 'POST', headers: { Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify({ workspaceId }),
  })
  expect(session.status).toBe(201)
  const { id } = await session.json()
  const base = app.url + '/api/sessions/' + id + '/files/'
  const get = (action: string, path: string, query = '') => fetch(base + action + '?' + new URLSearchParams({ path }) + query, {
    headers: { Cookie: cookie },
  })
  const post = (action: string, path: string, origin: string | null = app.url, contentType = 'application/json') => fetch(base + action, {
    method: 'POST', headers: { Cookie: cookie, ...(origin && { Origin: origin }), 'Content-Type': contentType },
    body: JSON.stringify({ path }),
  })
  return { dir, workspace, memoryDirectory, modelAuthPath, execute, base, get, post }
}

async function expectError(res: Response, status: number, code: string) {
  expect(res.status).toBe(status)
  expect(await res.json()).toEqual({ code })
}

it('requires cookie authentication and a same-origin JSON POST for desktop actions', async () => {
  const app = await fixture()
  const path = 'report.pdf'
  await writeFile(join(app.workspace, path), '%PDF-1.4')
  for (const action of ['metadata', 'content', 'download']) {
    const unauthenticated = await fetch(app.base + action + '?path=report.pdf')
    expect(unauthenticated.status).toBe(401)
  }
  for (const action of ['open', 'reveal']) {
    const unauthenticated = await fetch(app.base + action, { method: 'POST' })
    expect(unauthenticated.status).toBe(401)
    await expectError(await app.post(action, path, null), 403, 'invalid_origin')
    await expectError(await app.post(action, path, 'https://external.example'), 403, 'invalid_origin')
    await expectError(await app.post(action, path, undefined, 'text/plain'), 415, 'invalid_path')
    await expectError(await app.get(action, path), 405, 'request_failed')
  }
  expect(app.execute).not.toHaveBeenCalled()
})

it('serves safe Markdown, verified in-workspace and external bitmaps, and attachment downloads', async () => {
  const app = await fixture()
  const md = '报告 "2026".md'
  const markdown = '# 交付报告\n\n内容'
  const outside = join(app.dir, 'outside.png')
  await writeFile(join(app.workspace, md), markdown)
  await writeFile(join(app.workspace, 'image.png'), png)
  await writeFile(outside, png)
  const metadata = await app.get('metadata', md)
  const original = await metadata.json()
  expect(original).toMatchObject({ name: md, kind: 'markdown', size: Buffer.byteLength(markdown), desktopAvailable: true, canOpen: true })
  expect(original.path).toBe(await realpath(join(app.workspace, md)))
  const content = await app.get('content', md)
  expect(content.headers.get('content-type')).toBe('text/plain; charset=utf-8')
  expect(await content.text()).toBe(markdown)
  for (const path of ['image.png', outside]) {
    const image = await app.get('content', path, '&image=1')
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
  }
  if (process.platform === 'darwin') {
    const throughAlias = '/tmp/../..' + await realpath(outside)
    const image = await app.get('content', throughAlias, '&image=1')
    expect(image.status).toBe(200)
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
  }
  const download = await app.get('download', md)
  expect(download.headers.get('content-type')).toBe('application/octet-stream')
  expect(download.headers.get('content-disposition')).toMatch(/^attachment; filename="[ -~]+"; filename\*=UTF-8''%E6%8A%A5%E5%91%8A%20%222026%22.md$/)
  expect(await download.text()).toBe(markdown)
  for (const response of [metadata, content, download]) {
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('x-content-type-options')).toBe('nosniff')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    expect(response.headers.get('content-security-policy')).toContain('sandbox')
  }
  await writeFile(join(app.workspace, md), markdown + ' updated')
  const updated = await (await app.get('metadata', md)).json()
  expect(updated.version).not.toBe(original.version)
  await expectError(await app.get('content', md, '&v=' + encodeURIComponent(original.version)), 409, 'changed')
})

it('dispatches open and reveal only after validating the path and file contents', async () => {
  const app = await fixture()
  const pdf = join(app.dir, 'report.pdf')
  await writeFile(pdf, '%PDF-1.4')
  expect(await (await app.post('open', pdf)).json()).toEqual({ status: 'opened' })
  expect(await (await app.post('reveal', pdf)).json()).toEqual({ status: 'revealed' })
  const expected = await realpath(pdf)
  expect(app.execute.mock.calls).toEqual([
    ['/usr/bin/open', [expected], expect.any(AbortSignal)],
    ['/usr/bin/open', ['-R', expected], expect.any(AbortSignal)],
  ])
  app.execute.mockRejectedValueOnce(new Error('OS error'))
  await expectError(await app.post('open', pdf), 502, 'open_failed')
})

it('protects the migration backup next to a custom credentials file', async () => {
  const original = JSON.stringify({ qwen: { type: 'api_key', key: 'fixture' } })
  const app = await fixture(true, original)
  const backup = app.modelAuthPath + '.before-native-providers-v1'
  expect(await readFile(backup, 'utf8')).toBe(original)
  for (const action of ['metadata', 'content', 'download']) {
    await expectError(await app.get(action, backup), 403, 'protected_path')
  }
  await expectError(await app.post('reveal', backup), 403, 'protected_path')
  expect(app.execute).not.toHaveBeenCalled()
})

it('rejects symlinks including parent components, protected paths, special files and oversized responses', async () => {
  const app = await fixture()
  await writeFile(app.modelAuthPath, '{}')
  await writeFile(join(app.memoryDirectory, 'memory.md'), '# Private')
  await writeFile(join(app.workspace, 'file.txt'), 'text')
  await symlink(join(app.workspace, 'file.txt'), join(app.workspace, 'linked.txt'))
  await symlink(app.workspace, join(app.workspace, 'linked-dir'))
  await writeFile(join(app.workspace, 'oversized.txt'), 'text')
  await truncate(join(app.workspace, 'oversized.txt'), 129 * 1024 * 1024)
  await writeFile(join(app.workspace, 'large-preview.txt'), 'a'.repeat(2 * 1024 * 1024 + 1))
  await writeFile(join(app.workspace, 'large-image.png'), png)
  await truncate(join(app.workspace, 'large-image.png'), 21 * 1024 * 1024)
  for (const path of ['linked.txt', 'linked-dir/file.txt', 'linked-dir/../file.txt']) {
    await expectError(await app.get('metadata', path), 403, 'symlink')
    await expectError(await app.post('reveal', path), 403, 'symlink')
  }
  for (const path of [app.modelAuthPath, join(app.memoryDirectory, 'memory.md')]) {
    await expectError(await app.get('content', path), 403, 'protected_path')
    await expectError(await app.post('reveal', path), 403, 'protected_path')
  }
  await expectError(await app.get('metadata', 'file\0.txt'), 400, 'invalid_path')
  await expectError(await app.get('metadata', '.'), 403, 'not_file')
  await expectError(await app.get('metadata', 'missing.txt'), 404, 'not_found')
  await expectError(await app.get('content', 'oversized.txt'), 413, 'too_large')
  await expectError(await app.get('download', 'oversized.txt'), 413, 'too_large')
  for (const path of ['large-preview.txt', 'large-image.png']) {
    await expectError(await app.get('content', path), 413, 'too_large')
  }
})

it('blocks script files, executable permissions and magic, and active or unknown inline content', async () => {
  const app = await fixture()
  const files = {
    'script.sh': '#!/bin/sh\necho example',
    'script.command': '#!/bin/sh\necho example',
    executable: '#!/bin/sh\necho example',
    'mode.pdf': '%PDF-1.4',
    'magic.pdf': Buffer.from([0x7f, 0x45, 0x4c, 0x46]),
    'script.pdf': '\uFEFF#!/bin/sh\necho example',
    'vector.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
    'unknown.bin': Buffer.from([0x80, 0x00, 0xff]),
  }
  for (const [path, bytes] of Object.entries(files)) await writeFile(join(app.workspace, path), bytes)
  await chmod(join(app.workspace, 'executable'), 0o755)
  await chmod(join(app.workspace, 'mode.pdf'), 0o755)
  for (const path of Object.keys(files)) {
    await expectError(await app.post('open', path), 403, 'open_blocked')
    expect(await (await app.post('reveal', path)).json()).toEqual({ status: 'revealed' })
  }
  expect(app.execute.mock.calls.every(([, args]) => args[0] === '-R')).toBe(true)
  for (const path of ['vector.svg', 'unknown.bin']) await expectError(await app.get('content', path), 415, 'unsupported_content')
  expect(await (await app.get('content', 'script.sh')).text()).toBe(files['script.sh'])
  await writeFile(join(app.workspace, 'wrong.png'), '<svg/>')
  await expectError(await app.get('content', 'wrong.png', '&image=1'), 415, 'unsupported_content')
  await writeFile(join(app.workspace, 'document.html'), '<script>document.title = "example"</script>')
  await expectError(await app.get('content', 'document.html'), 415, 'unsupported_content')
  expect((await app.get('download', 'document.html')).headers.get('content-disposition')).toMatch(/^attachment/)
})

it('falls back to a download when there is no desktop executor', async () => {
  const app = await fixture(false)
  await writeFile(join(app.workspace, 'report.pdf'), '%PDF-1.4')
  const metadata = await (await app.get('metadata', 'report.pdf')).json()
  expect(metadata).toMatchObject({ kind: 'external', desktopAvailable: false, canOpen: true })
  for (const action of ['open', 'reveal']) {
    expect(await (await app.post(action, 'report.pdf')).json()).toEqual({ status: 'download' })
  }
  expect(app.execute).not.toHaveBeenCalled()
})
