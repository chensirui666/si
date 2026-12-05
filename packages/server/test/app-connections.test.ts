import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, test } from 'vitest'
import { composioFixture, gate } from './composio-fixture.js'
import { WebServer, type WebServerOptions } from '../src/webserver/index.js'

const dispose: (() => Promise<void>)[] = []
afterEach(async () => { for (const close of dispose.splice(0).reverse()) await close() })

async function setup(options: WebServerOptions['appConnections'] = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'si-app-connections-'))
  dispose.push(() => rm(dir, { force: true, recursive: true }))
  const config: WebServerOptions = {
    port: 0, plugins: { refreshOnStart: false }, appConnections: options,
    globalContextDirectory: dir, skillHome: dir, mcpConfigDirectory: join(dir, 'mcp'),
    browserSecretPath: join(dir, 'browser.json'), sessionPath: join(dir, 'sessions.sqlite'),
    workspacePath: join(dir, 'workspaces.json'), webSettingsPath: join(dir, 'settings.json'), modelAuthPath: join(dir, 'auth.json'),
  }
  const server = new WebServer(config)
  const admit = async () => {
    const entry = await server.start()
    const authorization = await fetch(entry.authUrl, { redirect: 'manual' })
    const cookie = authorization.headers.get('set-cookie')?.split(';')[0] ?? ''
    return {
      request(path: string, method = 'GET', body?: unknown) {
        return fetch(entry.url + path, {
          method, headers: { cookie, origin: entry.url, 'content-type': 'application/json' },
          ...(body !== undefined && { body: JSON.stringify(body) }),
        })
      },
      restart: async () => { await server.close(); return admit() },
    }
  }
  dispose.push(() => server.close())
  return admit()
}

test('01–03: persists the latest project key locally and only exercises it when connecting', async () => {
  const requestedKeys: string[] = []
  const app = await setup({
    provider: apiKey => {
      requestedKeys.push(apiKey)
      throw new Error('Private upstream error and key: ' + apiKey)
    },
  })
  const list = await app.request('/api/app-connections')
  expect(list.status).toBe(200)
  expect((await list.json()).apps).toHaveLength(11)
  const attemptId = randomUUID()
  const connect = () => app.request('/api/app-connections/gmail/connect', 'POST', { attemptId })
  expect(await (await connect()).json()).toMatchObject({ app: { status: 'disconnected', error: 'configuration_required' } })
  expect(requestedKeys).toEqual([])
  const status = () => app.request('/api/settings/composio')
  expect(await (await status()).json()).toEqual({ configured: false })
  for (const apiKey of ['fixture-key-1', 'fixture-key-2']) {
    const response = await app.request('/api/settings/composio', 'PUT', { apiKey })
    expect(response.status).toBe(200)
    expect(await response.json()).toEqual({ configured: true })
  }
  expect(requestedKeys).toEqual([])
  expect(await (await status()).json()).toEqual({ configured: true })
  const result = await (await connect()).json()
  expect(result).toMatchObject({ app: { status: 'disconnected', error: 'connection_failed' } })
  expect(JSON.stringify(result)).not.toMatch(/fixture-key|upstream/)
  expect(requestedKeys).toEqual(['fixture-key-2'])
})

type TestApp = Awaited<ReturnType<typeof setup>>
async function action(app: TestApp, id: string, operation: string, body = {}) {
  const response = await app.request('/api/app-connections/' + id + '/' + operation, 'POST', body)
  expect(response.status).toBe(200)
  return response.json()
}
async function status(app: TestApp, id: string) {
  const { apps } = await (await app.request('/api/app-connections')).json()
  return apps.find((item: { id: string }) => item.id === id)
}
async function authorized(app: TestApp, fixture: ReturnType<typeof composioFixture>, id: string) {
  const started = await action(app, id, 'connect', { attemptId: randomUUID() })
  expect(started.authorization?.url).toMatch(/^https:\/\/connect.composio.dev\//)
  fixture.links.at(-1)!.active = true
  await expect.poll(() => status(app, id)).toMatchObject({ status: 'enabled', hasAccount: true })
}

test('04–06, 10: enables only after tools are ready, reuses valid accounts and ignores old authorization', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  const firstAttempt = randomUUID()
  expect((await action(app, 'gmail', 'connect', { attemptId: firstAttempt })).app.status).toBe('connecting')
  const cancelled = fixture.links[0]!
  const delayedGmailCheck = gate()
  fixture.heldChecks.set(cancelled.id, delayedGmailCheck)
  try {
    await expect.poll(() => fixture.activeChecks).toContain(cancelled.id)
    await action(app, 'gmail', 'cancel', { attemptId: firstAttempt })
    cancelled.active = true
  } finally { delayedGmailCheck.release() }
  await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disconnected', hasAccount: false })
  expect(fixture.created).toHaveLength(0)
  await action(app, 'slack', 'connect', { attemptId: randomUUID() })
  const slack = fixture.links[1]!
  const delayedSlackCheck = gate()
  fixture.heldChecks.set(slack.id, delayedSlackCheck)
  try {
    await expect.poll(() => fixture.activeChecks).toContain(slack.id)
    await app.request('/api/settings/composio', 'PUT', { apiKey: 'rotated-fixture-key' })
    slack.active = true
  } finally { delayedSlackCheck.release() }
  expect(await status(app, 'slack')).toMatchObject({ status: 'disconnected', hasAccount: false })
  expect(fixture.created).toHaveLength(0)

  const list = gate()
  fixture.toolLists.set('gmail', list)
  try {
    // The canceled grant cannot be silently reused by a later Connect.
    const second = await action(app, 'gmail', 'connect', { attemptId: randomUUID() })
    expect(second.authorization?.url).toBeTruthy()
    fixture.links.at(-1)!.active = true
    await expect.poll(() => fixture.requests.some(request => request.method === 'tools/list')).toBe(true)
    expect(await status(app, 'gmail')).toMatchObject({ status: 'connecting', hasAccount: true })
    list.release()
    await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
  } finally { list.release() }

  const generic = await app.request('/api/mcp/servers')
  expect((await generic.json()).servers).toEqual([])
  expect((await app.request('/api/mcp/servers/app-gmail/enabled', 'PUT', { enabled: false })).status).toBe(404)
  const gmailAccount = fixture.links.at(-1)!.id
  await action(app, 'gmail', 'disable')
  await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disabled', hasAccount: true, cleanupPending: false })
  const relaunch = await action(app, 'gmail', 'connect', { attemptId: randomUUID() })
  expect(relaunch).not.toHaveProperty('authorization')
  expect(relaunch.app.status).toBe('enabled')
  expect(fixture.created.map(session => session.account)).toEqual([gmailAccount, gmailAccount])
})

test('expires an unanswered authorization even when its upstream check is still pending', async () => {
  const fixture = composioFixture()
  const app = await setup({ ...fixture.options, authorizationTimeoutMs: 500 })
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  const attemptId = randomUUID()
  const held = gate()
  fixture.heldChecks.set('ca_gmail_1', held)
  try {
    const started = await action(app, 'gmail', 'connect', { attemptId })
    const progress = { phase: 'authorizing', expiresAt: expect.any(Number) }
    expect(started.app).toMatchObject({ status: 'connecting', attemptId, progress })
    expect(await status(app, 'gmail')).toEqual(started.app)
    expect(JSON.stringify(started.app)).not.toContain(started.authorization.url)
    await expect.poll(() => fixture.activeChecks).toContain('ca_gmail_1')
    await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disconnected', error: 'authorization_expired' })
    fixture.links[0]!.active = true
    held.release()

    const retry = await action(app, 'gmail', 'connect', { attemptId: randomUUID() })
    expect(retry.authorization?.url).toContain('ca_gmail_2')
    expect(fixture.created).toHaveLength(0)
  } finally { held.release() }
})

test('a popup-close hint wakes the existing authorization poll without replacing its deadline', async () => {
  const fixture = composioFixture()
  const app = await setup({ ...fixture.options, pollMs: 15_000 })
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  const attemptId = randomUUID()
  const held = gate()
  try {
    const started = await action(app, 'gmail', 'connect', { attemptId })
    const account = fixture.links[0]!
    fixture.heldChecks.set(account.id, held)
    const close = () => action(app, 'gmail', 'authorization-closed', { attemptId })
    expect(fixture.activeChecks).toEqual([])
    expect((await close()).app).toEqual(started.app)
    await expect.poll(() => fixture.activeChecks).toEqual([account.id])
    expect((await close()).app).toEqual(started.app)
    expect(fixture.activeChecks).toEqual([account.id])

    account.active = true
    held.release()
    await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'enabled', hasAccount: true })
    expect((await close()).app).toMatchObject({ status: 'enabled' })
  } finally { held.release() }
})

test.each([true, false])('cancels replacement during tool preparation and keeps the original binding (enabled=%s)', async enabled => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  await authorized(app, fixture, 'gmail')
  const original = fixture.created[0]!
  if (!enabled) {
    await action(app, 'gmail', 'disable')
    await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: false })
  }

  const tools = gate()
  fixture.toolLists.set('gmail', tools)
  const attemptId = randomUUID()
  try {
    await action(app, 'gmail', 'connect', { attemptId, replaceAccount: true })
    fixture.links.at(-1)!.active = true
    await expect.poll(() => fixture.requests.some(request => request.id === fixture.created[1]?.id && request.method === 'tools/list')).toBe(true)
    expect(await status(app, 'gmail')).toMatchObject({ status: 'connecting', progress: { phase: 'preparing' } })
    const cancelled = await action(app, 'gmail', 'cancel', { attemptId })
    expect(cancelled.app).toMatchObject({ status: enabled ? 'enabled' : 'disabled', hasAccount: true, enabled })
    if (enabled) expect(fixture.deleted).not.toContain(original.id)
  } finally {
    fixture.toolLists.delete('gmail')
    tools.release()
  }

  const candidate = fixture.created[1]!
  await expect.poll(() => fixture.deleted).toContain(candidate.id)
  const restarted = await app.restart()
  expect(await status(restarted, 'gmail')).toMatchObject({ status: enabled ? 'enabled' : 'disabled', enabled })
  const reopened = await action(restarted, 'gmail', 'connect', { attemptId: randomUUID() })
  expect(reopened).not.toHaveProperty('authorization')
  expect(reopened.app.status).toBe('enabled')
  if (enabled) {
    expect(fixture.restored).toContain(original.id)
    expect(fixture.deleted).not.toContain(original.id)
    expect(fixture.created).toHaveLength(2)
  } else {
    expect(fixture.created[2]?.account).toBe(original.account)
  }
})

test('reports a completed switch when its cancellation arrives after commit', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  await authorized(app, fixture, 'gmail')
  const attemptId = randomUUID()
  await action(app, 'gmail', 'connect', { attemptId, replaceAccount: true })
  fixture.links.at(-1)!.active = true
  await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'enabled' })
  expect(await action(app, 'gmail', 'cancel', { attemptId })).toMatchObject({
    outcome: 'already_switched', app: { status: 'enabled', enabled: true },
  })
  expect(await action(app, 'gmail', 'cancel', { attemptId: randomUUID() })).not.toHaveProperty('outcome')
  expect(fixture.created[1]?.account).toBe(fixture.links[1]?.id)
})

test('11–15: app sessions stop independently, survive restart, and track retryable cleanup and revoke', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  for (const id of ['gmail', 'slack', 'googlecalendar']) await authorized(app, fixture, id)
  const [gmail, slack, calendar] = fixture.created
  const heldDelete = gate()
  fixture.deletionGates.set(calendar!.id, heldDelete)
  try {
    const { app: disabled } = await action(app, 'googlecalendar', 'disable')
    expect(disabled).toMatchObject({ status: 'disabled', cleanupPending: true })
    expect(await status(app, 'slack')).toMatchObject({ status: 'enabled', cleanupPending: false })
    expect(await status(app, 'gmail')).toMatchObject({ status: 'enabled', cleanupPending: false })
  } finally { heldDelete.release() }
  await expect.poll(() => status(app, 'googlecalendar')).toMatchObject({ status: 'disabled', cleanupPending: false })

  const restarted = await app.restart()
  await expect.poll(() => [...fixture.restored].sort()).toEqual([gmail!.id, slack!.id].sort())
  expect(fixture.created).toHaveLength(3)
  expect(await status(restarted, 'googlecalendar')).toMatchObject({ status: 'disabled' })

  fixture.failDelete(true)
  await action(restarted, 'gmail', 'disable')
  await expect.poll(() => status(restarted, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: true, error: 'cleanup_failed' })
  fixture.failDelete(false)
  await action(restarted, 'gmail', 'retry-cleanup')
  expect(await status(restarted, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: false, hasAccount: true })

  fixture.failRevoke(true)
  expect((await action(restarted, 'gmail', 'disconnect')).app).toMatchObject({ status: 'disconnect_pending', error: 'revoke_failed', hasAccount: true })
  expect((await action(restarted, 'gmail', 'connect', { attemptId: randomUUID() })).app.status).toBe('disconnect_pending')
  fixture.failRevoke(false)
  expect((await action(restarted, 'gmail', 'disconnect')).app).toMatchObject({ status: 'disconnected', hasAccount: false })
  expect(fixture.revoked).toEqual([gmail!.account, gmail!.account])
  expect(fixture.sessions.has(slack!.id)).toBe(true)
  expect((await action(restarted, 'gmail', 'connect', { attemptId: randomUUID() })).authorization?.url).toBeTruthy()
})

test('keeps cleanup failure actionable after a failed re-enable', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  await authorized(app, fixture, 'gmail')
  fixture.failDelete(true)
  await action(app, 'gmail', 'disable')
  await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: true, error: 'cleanup_failed' })

  const blocked = await action(app, 'gmail', 'connect', { attemptId: randomUUID() })
  expect(blocked.app).toMatchObject({ status: 'disabled', cleanupPending: true, error: 'cleanup_failed', enabled: false })
  expect(fixture.created).toHaveLength(1)
  expect(fixture.deleted).toEqual([fixture.created[0]!.id, fixture.created[0]!.id])

  fixture.failDelete(false)
  const cleanup = await action(app, 'gmail', 'retry-cleanup')
  expect(cleanup.app).toMatchObject({ status: 'disabled', cleanupPending: false })
  expect(cleanup.app).not.toHaveProperty('error')
  const enabled = await action(app, 'gmail', 'connect', { attemptId: randomUUID() })
  expect(enabled.app).toMatchObject({ status: 'enabled', enabled: true })
  expect(fixture.created[1]?.account).toBe(fixture.created[0]?.account)
})

test('cleans up a disabled session and revokes its binding with a verified replacement project key', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  await authorized(app, fixture, 'gmail')
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'rotated-fixture-key' })
  fixture.acceptedKeys.delete('fixture-key')
  await action(app, 'gmail', 'disable')
  await expect.poll(() => status(app, 'gmail')).toMatchObject({ status: 'disabled', cleanupPending: false })
  expect(fixture.deleted).toEqual([fixture.created[0]!.id])
  const { app: revoked } = await action(app, 'gmail', 'disconnect')
  expect(revoked).toMatchObject({ status: 'disconnected', hasAccount: false })
  expect(fixture.revoked).toEqual([fixture.links[0]!.id])
})

test('controlled supplement to 30: eleven apps use separate scoped sessions', async () => {
  const fixture = composioFixture()
  const app = await setup(fixture.options)
  await app.request('/api/settings/composio', 'PUT', { apiKey: 'fixture-key' })
  const ids = ['gmail', 'slack', 'discord', 'googlephotos', 'youtube', 'googlesheets', 'googledrive', 'googlecalendar', 'linkedin', 'elevenlabs', 'reddit']
  for (const id of ids) await authorized(app, fixture, id)
  expect(new Set(fixture.created.map(session => session.id)).size).toBe(11)
  expect(fixture.created.map(session => session.toolkit)).toEqual(ids)
  for (const [index, session] of fixture.created.entries()) {
    expect(session.account).toBe(fixture.links[index]!.id)
    expect(fixture.requests.some(request => request.id === session.id && request.method === 'tools/list')).toBe(true)
  }
  const original = fixture.created.map(session => session.id)
  await action(app, 'gmail', 'disable')
  await expect.poll(() => fixture.sessions.size).toBe(10)
  expect([...fixture.sessions.keys()]).toEqual(original.slice(1))
})
