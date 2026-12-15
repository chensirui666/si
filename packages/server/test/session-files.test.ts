import { execFileSync } from 'node:child_process'
import { chmod, link, mkdir, mkdtemp, readFile, realpath, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionStore } from '@agent-learning/coding-agent'
import { desktopSessionFile, sessionFileMetadata } from '../src/webserver/session-files.js'
import { WebServer } from '../src/webserver/index.js'

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8xkAAAAASUVORK5CYII=', 'base64')
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close() })

async function fixture(desktop = true, legacyAuth?: string) {
  const dir = await mkdtemp(join(tmpdir(), 'agent-session-files-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const workspace = join(dir, 'workspace')
  const memoryDirectory = join(workspace, 'memory')
  await mkdir(workspace, { mode: 0o700 })
  await mkdir(memoryDirectory)
  const modelAuthPath = join(workspace, 'credentials.json')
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
  const store = SessionStore.open(join(dir, 'sessions.sqlite'))
  try {
    const parent = { id: 'parent', workspaceId: 'test', name: 'Parent', createdAt: new Date().toISOString() }
    store.save(parent.id, { summary: parent })
    store.save('child', { summary: { ...parent, id: 'child', subagent: { parentSessionId: parent.id, cwd: workspace, allowedTools: [] } } })
  } finally { store.close() }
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
  const workspaceBase = app.url + '/api/workspaces/' + workspaceId + '/files/'
  const get = (action: string, path: string, query = '', route = base) => fetch(route + action + '?' + new URLSearchParams({ path }) + query, {
    headers: { Cookie: cookie },
  })
  const post = (action: string, path: string, origin: string | null = app.url, contentType = 'application/json', route = base) => fetch(route + action, {
    method: 'POST', headers: { Cookie: cookie, ...(origin && { Origin: origin }), 'Content-Type': contentType },
    body: JSON.stringify({ path }),
  })
  return { dir, workspace, memoryDirectory, modelAuthPath, execute, base, get, post, cookie, workspaceBase, workspaceId, id }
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

it('serves safe Markdown, verified in-workspace bitmaps, and attachment downloads', async () => {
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
  await expectError(await app.get('content', outside, '&image=1'), 403, 'outside_workspace')
  for (const path of ['image.png', join(app.workspace, 'image.png')]) {
    const image = await app.get('content', path, '&image=1')
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
  }
  if (process.platform === 'darwin') {
    const throughAlias = '/tmp/../..' + await realpath(join(app.workspace, 'image.png'))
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
  const pdf = join(app.workspace, 'report.pdf')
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
    'vector.svgz': '<svg xmlns="http://www.w3.org/2000/svg"/>',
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
  for (const path of ['vector.svgz', 'unknown.bin']) await expectError(await app.get('content', path), 415, 'unsupported_content')
  expect(await (await app.get('content', 'script.sh')).text()).toBe(files['script.sh'])
  expect((await (await app.get('metadata', 'vector.svgz')).json()).kind).toBe('unsupported')
  await writeFile(join(app.workspace, 'wrong.png'), '<svg/>')
  await expectError(await app.get('content', 'wrong.png', '&image=1'), 415, 'unsupported_content')
  await writeFile(join(app.workspace, 'document.html'), '<script>document.title = "example"</script>')
  expect(await (await app.get('content', 'document.html')).text()).toContain('<script>')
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

it('uses the same fenced routes and filtered one-level listing for drafts and sessions', async () => {
  const app = await fixture()
  const { workspace, modelAuthPath } = app
  for (const action of ['list', 'metadata', 'content', 'download']) {
    await expectError(await app.get(action, '.', '', app.base.replace(app.id, 'child')), 404, 'not_found')
  }
  await writeFile(modelAuthPath, '{}')
  await link(modelAuthPath, join(workspace, 'secret-alias'))
  await writeFile(modelAuthPath + '.lock.' + 'a'.repeat(24) + '.tmp', '')
  execFileSync('mkfifo', [join(workspace, 'pipe')])
  await mkdir(join(workspace, '.git'))
  await mkdir(join(workspace, 'src'))
  await symlink(workspace, join(workspace, 'link'))
  await writeFile(join(workspace, '.DS_Store'), 'metadata')
  await writeFile(join(workspace, 'report.txt'), 'hello')
  await writeFile(join(app.dir, 'outside.pdf'), '%PDF')
  await Promise.all(Array.from({ length: 501 }, (_, i) => writeFile(join(workspace, 'src', String(i)), '')))
  for (const route of [app.base, app.workspaceBase]) {
    for (const action of ['list', 'content', 'metadata', 'download', 'open', 'reveal']) {
      const url = route + action + '?path=.'
      expect((await fetch(url)).status).toBe(401)
      await expectError(await fetch(url, { headers: { Cookie: app.cookie, Origin: 'https://external.example' } }), 403, 'invalid_origin')
      const request = (path: string) => ['open', 'reveal'].includes(action)
        ? app.post(action, path, undefined, undefined, route) : app.get(action, path, '', route)
      await expectError(await request('../outside.pdf'), 403, 'outside_workspace')
      await expectError(await request('secret-alias'), 403, 'protected_path')
    }
    const list = (path: string) => app.get('list', path, '', route)
    await expectError(await app.get('metadata', 'pipe', '', route), 403, 'not_file')
    await expectError(await list('link'), 403, 'symlink')
    await expectError(await list('memory'), 403, 'protected_path')
    const listing = await (await list('.')).json()
    expect(listing).toEqual({ path: await realpath(workspace), truncated: false, entries: [
      { name: '.git', kind: 'directory' }, { name: 'src', kind: 'directory' },
      { name: '.DS_Store', kind: 'file' }, { name: 'report.txt', kind: 'file' },
    ] })
    const large = await (await list('src')).json()
    expect(large.entries).toHaveLength(500)
    expect(large.truncated).toBe(true)
    expect(await (await app.get('download', 'report.txt', '', route)).text()).toBe('hello')
    await expectError(await app.post('open', 'report.txt', null, undefined, route), 403, 'invalid_origin')
    await expectError(await app.post('open', 'report.txt', undefined, 'text/plain', route), 415, 'invalid_path')
  }
  expect(app.execute).not.toHaveBeenCalled()
})

it('checks full text before opening source documents and sandboxes inline source on both routes', async () => {
  const app = await fixture()
  await writeFile(join(app.workspace, 'prefix.csv'), 'GIF89a,b')
  expect((await app.get('content', 'prefix.csv')).headers.get('content-type')).toBe('text/plain; charset=utf-8')
  await writeFile(join(app.workspace, 'script.html'), ' '.repeat(9000) + '#!/bin/sh')
  await expectError(await app.post('open', 'script.html'), 403, 'open_blocked')
  for (const extension of ['html', 'htm', 'csv', 'tsv', 'svg', 'mdx']) {
    const path = 'source.' + extension
    const file = join(app.workspace, path)
    const text = extension === 'svg' ? '<svg><script/></svg>' : extension === 'mdx' ? '# Title' : '<script>data</script>'
    await writeFile(file, text)
    for (const route of [app.base, app.workspaceBase]) {
      const metadata = await (await app.get('metadata', path, '', route)).json()
      expect(metadata).toMatchObject({ kind: extension === 'mdx' ? 'markdown' : 'text', canOpen: extension !== 'mdx' })
      const content = await app.get('content', path, '', route)
      expect(content.headers.get('content-type')).toBe('text/plain; charset=utf-8')
      expect(content.headers.get('content-security-policy')).toContain('sandbox')
      expect(content.headers.get('x-content-type-options')).toBe('nosniff')
      expect(await content.text()).toBe(text)
      const opened = await app.post('open', path, undefined, undefined, route)
      if (extension === 'mdx') await expectError(opened, 403, 'open_blocked')
      else expect(await opened.json()).toEqual({ status: 'opened' })
    }
    await writeFile(file, Buffer.concat([Buffer.alloc(9000, 65), Buffer.from([255])]))
    expect((await (await app.get('metadata', path)).json()).canOpen).toBe(false)
    await expectError(await app.post('open', path), 403, 'open_blocked')
    await expectError(await app.get('content', path), 415, 'unsupported_content')
    await writeFile(file, 'a'.repeat(2 * 1024 * 1024 + 1))
    await expectError(await app.get('content', path), 413, 'too_large')
    const canOpenLarge = extension !== 'svg' && extension !== 'mdx'
    expect((await (await app.get('metadata', path)).json()).canOpen).toBe(canOpenLarge)
    if (!canOpenLarge) await expectError(await app.post('open', path), 403, 'open_blocked')
    else expect((await app.post('open', path)).status).toBe(200)
    await chmod(file, 0o755)
    await expectError(await app.post('open', path), 403, 'open_blocked')
  }
})

it('keeps MDX preview-only while allowing regular Markdown to open at both sizes', async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'agent-mdx-'))
  cleanup.push(() => rm(cwd, { recursive: true, force: true }))
  const desktop = vi.fn(async () => {})
  for (const text of ['# hello', 'a'.repeat(2 * 1024 * 1024 + 1)]) {
    for (const path of ['page.md', 'page.markdown', 'page.mdx']) {
      await writeFile(join(cwd, path), text)
      const input = { cwd, path, desktop, protectedPaths: [], signal: new AbortController().signal }
      const canOpen = path !== 'page.mdx'
      await expect(sessionFileMetadata(input)).resolves.toMatchObject({ kind: 'markdown', canOpen })
      if (canOpen) await expect(desktopSessionFile(input, 'open')).resolves.toEqual({ status: 'opened' })
      else await expect(desktopSessionFile(input, 'open')).rejects.toMatchObject({ status: 403, code: 'open_blocked' })
    }
  }
  expect(desktop).toHaveBeenCalledTimes(4)
})
