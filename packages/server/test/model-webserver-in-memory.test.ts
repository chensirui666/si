import { randomUUID } from 'node:crypto'
import { Workspaces } from '../src/workspaces.js'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { Server as HttpServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, expect, it, vi } from 'vitest'
import { SessionStore } from '@agent-learning/coding-agent'
import { Credentials } from '@agent-learning/credentials'
import { ModelRegistry } from '@agent-learning/model'
import { ScheduleRunner, Schedules, type ScheduledRun, type ScheduledSubmission } from '@agent-learning/scheduler'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { BrowserAuth } from '../src/webserver/browser-auth.js'
import { WebServer, type WebServerOptions } from '../src/webserver/index.js'
import type { ModelSettings } from '../src/webserver/model-settings.js'
import type { ClientFrame, ModelLoginState, ServerFrame } from '../src/webserver/protocol.js'
import { classifyScheduleHandoffError } from '../src/webserver/schedule-handoff.js'

const cleanups: (() => Promise<unknown>)[] = []
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close() })

class Socket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  readonly sent: ServerFrame[] = []
  send(message: string, complete: () => void) { this.sent.push(JSON.parse(message)); complete() }
  frame(frame: ClientFrame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false) }
  terminate() { this.readyState = 3; this.emit('close') }
}

async function fixture(login?: (prompt: (request: { type: 'manual_code'; message: string }) => Promise<string>) => Promise<void>,
  webProviders?: WebServerOptions['webProviders'], modelOptions?: WebServerOptions['modelOptions'], migrateLegacyModelProviders?: boolean,
  oauthProvider = 'openai-codex') {
  const dir = await mkdtemp(join(tmpdir(), 'si-memory-webserver-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  const credentials = new Credentials(join(dir, 'auth.json'))
  const native = builtinProviders().find(provider => provider.id === oauthProvider)!
  const registry = new ModelRegistry({ credentials, ...(login && { providers: [{
    ...native,
    auth: { ...native.auth, oauth: { ...native.auth.oauth!, login: async interaction => {
      await login(interaction.prompt)
      return { type: 'oauth' as const, access: 'test-native-token', refresh: 'test-native-refresh', expires: Date.now() + 3600000 }
    } } },
  }] }) })
  const openPath = vi.fn(async (_path: string) => {})
  const probe = vi.fn<typeof fetch>(async () => Response.json({ data: [{ id: 'test/model' }] }))
  const web = new WebServer({ modelAuthPath: credentials.filename, modelRegistry: registry, openModelsConfig: openPath,
    modelDiscoveryFetch: probe, webProviders, modelOptions, migrateLegacyModelProviders, workspacePath: join(dir, 'workspaces.json'),
    sessionPath: join(dir, 'sessions.sqlite'), globalContextDirectory: dir, memoryDirectory: join(dir, 'memory'), skillHome: dir,
    browserSecretPath: join(dir, 'browser-auth.json'), plugins: { refreshOnStart: false } })
  const internal = web as unknown as {
    origins: Set<string>; auth: BrowserAuth; ws: { clients: Set<Socket> } | undefined
    connect(socket: Socket): void; handleHttp(req: IncomingMessage, res: ServerResponse, onRelease: (release: () => void) => void): Promise<void>
    initializeModelDirectory(): Promise<void>
    modelSettings: Pick<ModelSettings, 'changeBuiltin' | 'start'>
    prepareScheduled(run: ScheduledRun): Promise<ScheduledSubmission>
    submitScheduled(run: ScheduledRun, signal: AbortSignal): Promise<void>
    store?: SessionStore
    sessions: ReturnType<WebServer['createSessions']>
    createSessions(extensions: []): ReturnType<WebServer['createSessions']>
  }
  const host = '127.0.0.1:37111'
  internal.auth = new BrowserAuth(Buffer.alloc(32, 7))
  internal.origins = new Set([`http://${host}`])
  const sockets = new Set<Socket>()
  const socket = () => {
    const client = new Socket()
    sockets.add(client)
    internal.connect(client)
    client.on('close', () => sockets.delete(client))
    return client
  }
  internal.ws = { clients: sockets }
  cleanups.push(async () => {
    for (const socket of sockets) socket.terminate()
    if (internal.ws?.clients === sockets) internal.ws = undefined
    await web.close()
  })
  const request = async (url: string, method = 'GET', body?: unknown, extra?: Record<string, string | undefined>) => {
    const cookie = internal.auth.issue(host).split(';')[0]
    const request = Object.assign(Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]), {
      url, method, headers: { host, cookie, 'content-type': 'application/json', ...extra },
    })
    const result = { status: 0, body: undefined as any }
    const response = Object.assign(new EventEmitter(), {
      destroyed: false,
      writeHead(status: number) { result.status = status },
      end(value: string) { try { result.body = JSON.parse(value) } catch { result.body = value } },
    })
    const releases: (() => void)[] = []
    try { await internal.handleHttp(request as unknown as IncomingMessage, response as unknown as ServerResponse, release => releases.push(release)) }
    finally { for (const release of releases) release() }
    return result
  }
  return { request, credentials, registry, openPath, probe, socket, dir, internal, web, host }
}

it('starts WebServer with a corrupt auth file, serves existing sessions and retries the migration after repair', async () => {
  const f = await fixture(undefined, undefined, undefined, true)
  const initial = SessionStore.open(join(f.dir, 'sessions.sqlite'))
  const run = { id: 'old-message', sessionId: 'old-session', clientMessageId: 'old-request',
    modelId: 'qwen-old', kind: 'task' as const, status: 'completed' as const, text: 'Previously saved message',
    acceptedSeq: 1, startedAt: 1, finishedAt: 2 }
  try {
    initial.save('old-session', { summary: { id: 'old-session', workspaceId: 'workspace', name: 'Old chat', createdAt: new Date(0).toISOString() },
      run, messages: [{ id: run.id, clientMessageId: run.clientMessageId, message: { role: 'user', content: run.text, timestamp: 1 } }] })
  } finally { initial.close() }
  await writeFile(f.credentials.filename, 'private-corrupt-credential-contents', { mode: 0o600 })
  // Exercise startup, HTTP routing and disk repair without requiring the sandbox to bind a socket.
  const listen = vi.spyOn(HttpServer.prototype, 'listen').mockImplementationOnce(function (this: HttpServer, ...args: unknown[]) {
    queueMicrotask(args.at(-1) as () => void)
    return this
  })
  const address = vi.spyOn(HttpServer.prototype, 'address').mockReturnValueOnce({ address: '127.0.0.1', family: 'IPv4', port: 37111 })
  try {
    await expect(f.web.start()).resolves.toMatchObject({ url: `http://${f.host}` })
  } finally { listen.mockRestore(); address.mockRestore() }
  const models = await f.request('/api/models')
  expect(models).toMatchObject({ status: 200, body: { credentialFileError: 'unreadable' } })
  expect(JSON.stringify(models.body)).not.toContain('private-corrupt-credential-contents')
  expect((await f.request('/api/sessions')).body.sessions).toContainEqual(expect.objectContaining({ id: 'old-session', name: 'Old chat' }))
  const transcript = await f.request('/api/sessions/old-session/export?format=markdown')
  expect(transcript.status).toBe(200)
  expect(transcript.body).toContain('Previously saved message')
  const marker = f.credentials.filename + '.native-providers-v1'
  await expect(stat(marker)).rejects.toMatchObject({ code: 'ENOENT' })
  await writeFile(f.credentials.filename, JSON.stringify({ qwen: { type: 'api_key', key: 'obsolete' } }))
  await vi.waitFor(async () => expect(await readFile(marker, 'utf8')).toBe('1\n'))
  expect(await f.credentials.readStored('qwen')).toBeUndefined()
  expect((await f.request('/api/models')).body.credentialFileError).toBeUndefined()
})

it('returns the original invalid web-provider capability error', async () => {
  const f = await fixture(undefined, [{ id: 'search-only', name: 'Search Only', search: async () => [] }])
  expect(await f.request('/api/web/settings', 'PUT', { searchProvider: 'search-only', fetchProvider: 'search-only' })).toEqual({
    status: 400, body: { error: '请选择支持对应能力的网页服务商。' },
  })
  expect(await f.request('/api/web/providers/search-only', 'PUT', { apiKey: '' })).toEqual({
    status: 400, body: { error: 'API Key 须非空且可用于认证头' },
  })
})

it('keeps the credential of a registered web provider when its ID is submitted to custom model routes', async () => {
  const id = 'fixture-web-provider'
  const f = await fixture(undefined, [{ id, name: 'Fixture web provider', search: async () => [], fetch: async () => [] }])
  expect((await f.request('/api/web/providers/' + id, 'PUT', { apiKey: 'tool-key' })).status).toBe(200)
  const view = await f.request('/api/models')
  expect(view.body.reservedProviderIds).toContain(id)
  expect(JSON.stringify(view.body)).not.toContain('tool-key')
  const custom = '/api/custom-providers/' + id
  expect(await f.request(custom, 'PUT', {
    mode: 'create', configVersion: view.body.configVersion,
    definition: { baseUrl: 'https://gateway.example/v1', api: 'openai-completions', models: [{ id: 'chat' }] },
    key: { action: 'replace', apiKey: 'replacement-key' },
  })).toMatchObject({ status: 400, body: { errorCode: 'provider_reserved' } })
  expect((await f.request(custom, 'DELETE', { configVersion: view.body.configVersion })).status).toBe(400)
  expect(await f.credentials.readApiKey(id)).toBe('tool-key')
  await expect(stat(f.registry.filename)).rejects.toMatchObject({ code: 'ENOENT' })
})

it('06, 09, 11 and 16: serves authenticated model settings, fixed-path opening and non-mutating discovery', async () => {
  const f = await fixture()
  const base = '/api/custom-providers/local'
  const draft = { baseUrl: 'http://localhost/gateway/v1', api: 'openai-completions', models: [{ id: 'test/model' }] }
  const save = { mode: 'create', configVersion: 'missing', definition: draft, key: { action: 'replace', apiKey: 'test-local-key' } }
  expect((await f.request(base, 'PUT', save, { cookie: undefined })).status).toBe(401)
  expect((await f.request(base, 'PUT', save, { origin: 'https://another.example' })).status).toBe(403)
  const first = f.socket(), second = f.socket()
  expect((await f.request(base, 'PUT', save)).status).toBe(200)
  await vi.waitFor(() => expect(first.sent).toEqual([{ type: 'models_changed' }]))
  expect(second.sent).toEqual(first.sent)
  const discovery = await f.request('/api/models')
  expect(discovery.body.models).toContainEqual(expect.objectContaining({ id: 'test/model', provider: 'local' }))
  expect(JSON.stringify(discovery.body)).not.toContain('test-local-key')
  expect(await f.request(base, 'PUT', { ...save, mode: 'edit' }))
    .toMatchObject({ status: 409, body: { errorCode: 'config_conflict' } })
  const before = [await readFile(f.registry.filename), await readFile(f.credentials.filename)]
  const probe = { baseUrl: draft.baseUrl + '/', api: draft.api, reuseCredentialFor: 'local' }
  expect(await f.request('/api/providers/discover-models', 'POST', probe)).toEqual({
    status: 200, body: { models: [{ id: 'test/model', name: 'test/model' }] },
  })
  expect(new Headers(f.probe.mock.calls[0][1]?.headers).get('authorization')).toBe('Bearer test-local-key')
  expect((await f.request('/api/providers/discover-models', 'POST', { ...probe, baseUrl: 'http://other.test/v1' })).status).toBe(409)
  f.probe.mockResolvedValueOnce(new Response('controlled failure', { status: 404 }))
  expect(await f.request('/api/providers/discover-models', 'POST', probe))
    .toMatchObject({ status: 422, body: { errorCode: 'discovery_http_error', upstreamStatus: 404 } })
  expect([await readFile(f.registry.filename), await readFile(f.credentials.filename)]).toEqual(before)
  await expect(f.request('/api/models-config/open', 'POST', { path: '/arbitrary/path', command: 'ignored' }))
    .resolves.toMatchObject({ body: { opened: true, path: f.registry.filename } })
  expect(f.openPath).toHaveBeenCalledExactlyOnceWith(f.registry.filename)
  expect(await readFile(f.registry.filename)).toEqual(before[0])
  await rm(f.registry.filename)
  f.openPath.mockRejectedValueOnce(new Error('editor unavailable'))
  expect((await f.request('/api/models-config/open', 'POST')).body).toEqual({ opened: false, path: f.registry.filename })
  expect(JSON.parse(await readFile(f.registry.filename, 'utf8'))).toEqual({ providers: {} })
})

it('02 and 12: serves pending Z.AI reconfiguration and records a scheduled model removal as a failure', async () => {
  const f = await fixture()
  await writeFile(f.credentials.filename, '{"zai":{"type":"api_key","key":"unknown-key"}}', { mode: 0o600 })
  await f.internal.initializeModelDirectory()
  expect((await f.request('/api/models')).body.providers.find((p: { id: string }) => p.id === 'zai').status.state)
    .toBe('needs-confirmation')
  expect((await f.request('/api/providers/zai', 'PUT', { apiKey: 'native-key' })).status).toBe(200)
  await f.credentials.saveApiKey('deepseek', 'known-key')
  const store = f.internal.store = SessionStore.open(':memory:')
  const owner = { sessionId: 'owner', workspaceId: 'workspace', runId: 'initial-run' }
  store.save(owner.sessionId, { summary: { id: owner.sessionId, workspaceId: owner.workspaceId, name: 'Schedule owner', createdAt: new Date(0).toISOString() } })
  const invalidSelection = { provider: 'deleted-gateway', modelId: 'known-model', directoryVersion: 1 as const }
  store.saveModelSelection(invalidSelection)
  expect((await f.request('/api/models')).body.defaultSelection).toMatchObject({ provider: 'deepseek', directoryVersion: 1 })
  let now = Date.UTC(2026, 10, 25)
  const schedules = new Schedules(store.schedules, () => now, () => {})
  const created = schedules.manageFromChat(owner, { action: 'create', prompt: 'Scheduled work', schedule: { kind: 'daily', time: '09:00' } })
  // A claimed run can already carry its frozen model when the service restarts.
  const claimed = store.schedules.claim(created, created.nextRunAt! + 86_400_000, created.nextRunAt!)!
  expect(store.schedules.prepare(claimed.id, {
    ...claimed.submission!, modelSelection: invalidSelection, permissionMode: 'normal',
  })).toBe(true)
  now = created.nextRunAt!
  const dispatch = vi.fn(async () => {})
  const runner = new ScheduleRunner({ store: store.schedules, now: () => now,
    prepare: run => f.internal.prepareScheduled(run), submit: dispatch, classifyError: classifyScheduleHandoffError,
    changed: () => {}, report: error => { throw error },
  })
  try {
    await runner.start()
    expect(schedules.runs(created.id)).toContainEqual(expect.objectContaining({ status: 'failed', errorCode: 'schedule_model_invalid' }))
    expect(dispatch).not.toHaveBeenCalled()
  } finally { await runner.stop() }
})

it('18 and 19: uses the actual HTTP and WebSocket routing for OAuth, including reconnect and cancellation', async () => {
  const f = await fixture(async prompt => { await prompt({ type: 'manual_code', message: 'Paste authorization code.' }) })
  const one = f.socket(), unrelated = f.socket()
  expect(await f.request('/api/providers/openai/oauth/start', 'POST'))
    .toMatchObject({ status: 404, body: { errorCode: 'unsupported' } })
  const start = await f.request('/api/providers/openai-codex/oauth/start', 'POST')
  expect(start.status).toBe(202)
  expect(await f.request('/api/providers/openai-codex/oauth/start', 'POST'))
    .toMatchObject({ status: 409, body: { errorCode: 'provider_busy' } })
  const state = start.body as ModelLoginState
  const path = '/api/oauth/' + state.loginId
  one.frame({ type: 'subscribe_model_oauth', loginId: state.loginId })
  await vi.waitFor(async () => expect((await f.request(path)).body.prompt?.type).toBe('manual_code'))
  one.terminate()
  const reconnect = f.socket()
  reconnect.frame({ type: 'subscribe_model_oauth', loginId: state.loginId })
  await vi.waitFor(() => expect(reconnect.sent).toContainEqual(expect.objectContaining({
    type: 'model_oauth_state', loginId: state.loginId, state: expect.objectContaining({ prompt: expect.objectContaining({ type: 'manual_code' }) }),
  })))
  const current = (await f.request(path)).body as ModelLoginState
  expect((await f.request(path + '/respond', 'POST', { promptId: current.prompt!.promptId, answer: 'private-answer' })).status).toBe(200)
  await vi.waitFor(() => expect(reconnect.sent.at(-1)).toMatchObject({ type: 'model_oauth_state', state: { status: 'done' } }))
  expect(unrelated.sent.every(frame => frame.type === 'models_changed')).toBe(true)
  expect(JSON.stringify(reconnect.sent)).not.toMatch(/test-native-token|private-answer/)
  const second = (await f.request('/api/providers/openai-codex/oauth/start', 'POST')).body as ModelLoginState
  expect((await f.request('/api/oauth/' + second.loginId, 'DELETE')).body)
    .toMatchObject({ status: 'cancelled', errorCode: 'cancelled' })
  expect(await f.credentials.read('openai-codex')).toMatchObject({ type: 'oauth', access: 'test-native-token' })
  expect((await stat(f.credentials.filename)).mode & 0o777).toBe(0o600)
})

it.each(['DELETE', 'PUT'])('rejects a queued %s when OAuth writes the new credential before the queue drains', async method => {
  const provider = 'anthropic'
  const f = await fixture(async prompt => { await prompt({ type: 'manual_code', message: 'Paste authorization code.' }) },
    undefined, undefined, undefined, provider)
  const opening = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  f.openPath.mockImplementationOnce(() => { opening.resolve(); return release.promise })
  const occupied = f.request('/api/models-config/open', 'POST')
  const change = vi.spyOn(f.internal.modelSettings, 'changeBuiltin')
  const url = '/api/providers/' + provider
  try {
    await opening.promise
    const queued = f.request(url, method, method === 'PUT' ? { apiKey: 'stale-write', replaceOAuth: true } : undefined)
    await vi.waitFor(() => expect(change).toHaveBeenCalledOnce())
    const started = await f.request(url + '/oauth/start', 'POST')
    expect(started.status).toBe(202)
    const path = '/api/oauth/' + started.body.loginId
    const { body: state } = await f.request(path)
    expect((await f.request(path + '/respond', 'POST', { promptId: state.prompt.promptId, answer: 'controlled' })).status).toBe(200)
    await vi.waitFor(async () => expect(await f.credentials.readStored(provider))
      .toMatchObject({ type: 'oauth', access: 'test-native-token' }))
    expect((await f.request(path)).body.status).toBe('waiting')
    release.resolve()
    await expect(queued).resolves.toMatchObject({ status: 409, body: { errorCode: 'provider_busy' } })
    await vi.waitFor(async () => expect((await f.request(path)).body.status).toBe('done'))
    expect(await f.credentials.readStored(provider)).toMatchObject({ type: 'oauth', access: 'test-native-token' })
  } finally {
    release.resolve()
    await occupied
    change.mockRestore()
  }
})

it('keeps OAuth from starting while a credential deletion is already in progress', async () => {
  const f = await fixture(async () => {})
  const provider = 'openai-codex'
  const deleting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const remove = Credentials.prototype.delete
  const spy = vi.spyOn(Credentials.prototype, 'delete').mockImplementationOnce(async function (this: Credentials, id) {
    deleting.resolve()
    await release.promise
    return remove.call(this, id)
  })
  const url = '/api/providers/' + provider
  const request = f.request(url, 'DELETE')
  try {
    await deleting.promise
    expect(await f.request(url + '/oauth/start', 'POST')).toMatchObject({ status: 409, body: { errorCode: 'provider_busy' } })
    release.resolve()
    expect((await request).status).toBe(200)
    const started = await f.request(url + '/oauth/start', 'POST')
    expect(started.status).toBe(202)
    await vi.waitFor(async () => expect((await f.request('/api/oauth/' + started.body.loginId)).body.status).toBe('done'))
    expect(await f.credentials.readStored(provider)).toMatchObject({ type: 'oauth', access: 'test-native-token' })
  } finally {
    release.resolve()
    await request
    spy.mockRestore()
  }
})

it('02: the startup path migrates an identified legacy directory once and keeps native credentials on restart', async () => {
  const f = await fixture()
  const old = JSON.stringify({
    qwen: { type: 'api_key', key: 'old-qwen' }, zai: { type: 'api_key', key: 'old-zai' },
    deepseek: { type: 'api_key', key: 'unrelated-key' },
  })
  await writeFile(f.credentials.filename, old, { mode: 0o600 })
  await f.internal.initializeModelDirectory()
  const backup = f.credentials.filename + '.before-native-providers-v1'
  expect(await readFile(backup, 'utf8')).toBe(old)
  expect((await stat(backup)).mode & 0o777).toBe(0o600)
  expect(await f.credentials.list()).toEqual([{ providerId: 'deepseek', type: 'api_key' }])
  expect((await f.request('/api/providers/zai', 'PUT', { apiKey: 'new-native' })).status).toBe(200)
  await f.internal.initializeModelDirectory()
  expect(await f.credentials.readApiKey('zai')).toBe('new-native')
  expect(await f.credentials.readApiKey('deepseek')).toBe('unrelated-key')
})

it('defers legacy migration during corrupt startup and restores the bound custom Qwen after repair', async () => {
  const f = await fixture()
  const endpoint = { baseUrl: 'http://localhost/v1', api: 'openai-completions' } as const
  const original = JSON.stringify({
    qwen: { type: 'api_key', key: 'custom-qwen', endpoint },
    zai: { type: 'api_key', key: 'legacy-zai' },
  })
  await writeFile(f.credentials.filename, original, { mode: 0o600 })
  await writeFile(f.registry.filename, '{broken', { mode: 0o600 })
  await f.internal.initializeModelDirectory()
  expect(f.registry.snapshot.configError).toBeDefined()
  await expect(stat(f.credentials.filename + '.native-providers-v1')).rejects.toMatchObject({ code: 'ENOENT' })
  expect(await readFile(f.credentials.filename, 'utf8')).toBe(original)

  await writeFile(f.registry.filename, JSON.stringify({ providers: { qwen: { ...endpoint, models: [{ id: 'custom/chat' }] } } }))
  await f.internal.initializeModelDirectory()
  const view = await f.request('/api/models')
  expect(view.body.configError).toBeUndefined()
  expect(view.body.models).toContainEqual(expect.objectContaining({ provider: 'qwen', id: 'custom/chat' }))
  expect(await f.credentials.readApiKey('qwen', { endpoint })).toBe('custom-qwen')
})

it('completes pending migration on a repaired config file without a restart or a model-list request', async () => {
  const f = await fixture(undefined, undefined, undefined, true)
  const endpoint = { baseUrl: 'https://fixture.invalid/v1', api: 'openai-completions' } as const
  const old = { type: 'api_key', key: 'unbound-qwen' }
  const bound = { type: 'api_key', key: 'bound-zai', endpoint }
  await writeFile(f.credentials.filename, JSON.stringify({ qwen: old, zai: bound }), { mode: 0o600 })
  await writeFile(f.registry.filename, '{broken', { mode: 0o600 })
  await f.internal.initializeModelDirectory()
  expect(await f.credentials.readStored('qwen')).toEqual(old)
  expect(f.registry.snapshot.configError).toBeTruthy()
  const stop = await f.internal.modelSettings.start(() => {})
  try {
    await writeFile(f.registry.filename, JSON.stringify({ providers: { gateway: { ...endpoint, models: [{ id: 'custom/chat' }] } } }))
    await vi.waitFor(async () => expect(await f.credentials.readStored('qwen')).toBeUndefined())
    await vi.waitFor(() => expect(f.registry.snapshot.configError).toBeUndefined())
    expect(await f.credentials.readStored('zai')).toEqual(bound)
    expect(await readFile(f.credentials.filename + '.native-providers-v1', 'utf8')).toBe('1\n')
    const view = await f.request('/api/models')
    expect(view.body.providers.find((item: { id: string }) => item.id === 'gateway')).toMatchObject({ authSource: 'local' })
  } finally { stop() }
})

it('migrates an old Z.AI selection while preserving the unbound Key for an explicitly configured custom Qwen', async () => {
  const f = await fixture()
  const store = f.internal.store = SessionStore.open(':memory:')
  store.save('old-zai', { summary: { id: 'old-zai', workspaceId: 'workspace', name: 'Old Z.AI', createdAt: new Date(0).toISOString() } })
  store.saveModelSelection({ provider: 'zai', modelId: 'old-glm' }, 'old-zai')
  await writeFile(f.credentials.filename, JSON.stringify({
    qwen: { type: 'api_key', key: 'manual-qwen' }, zai: { type: 'api_key', key: 'legacy-zai' },
  }), { mode: 0o600 })
  const endpoint = { baseUrl: 'https://fixture.invalid/v1', api: 'openai-completions' } as const
  await writeFile(f.registry.filename, JSON.stringify({ providers: { qwen: { ...endpoint, models: [{ id: 'custom/chat' }] } } }), { mode: 0o600 })
  await f.internal.initializeModelDirectory()
  expect(await f.credentials.readStored('zai')).toBeUndefined()
  expect(await f.credentials.readStored('qwen')).toEqual({ type: 'api_key', key: 'manual-qwen' })
  expect((await f.request('/api/models')).body.providers.find((item: { id: string }) => item.id === 'qwen')).toMatchObject({ authSource: 'file' })
})

it('requires OAuth replacement confirmation when the credential changed since the settings page loaded', async () => {
  const f = await fixture()
  expect((await f.request('/api/models')).body.providers.find((item: { id: string }) => item.id === 'anthropic').status.state).toBe('missing')
  const oauth = { type: 'oauth' as const, access: 'new-login', refresh: 'refresh', expires: Date.now() + 3600_000 }
  await f.credentials.modify('anthropic', () => oauth)
  const url = '/api/providers/anthropic'
  expect(await f.request(url, 'PUT', { apiKey: 'replacement' })).toMatchObject({
    status: 409, body: { errorCode: 'oauth_replace_required' },
  })
  expect(await f.credentials.readStored('anthropic')).toEqual(oauth)
  expect((await f.request(url, 'PUT', { apiKey: 'replacement', replaceOAuth: true })).status).toBe(200)
  expect(await f.credentials.readApiKey('anthropic')).toBe('replacement')
})

it('rejects first and subsequent submissions before dispatch when credential loss removes the selected model', async () => {
  const fetcher = vi.fn<typeof fetch>()
  const f = await fixture(undefined, undefined, { fetch: fetcher })
  const { workspaceId } = await new Workspaces(join(f.dir, 'workspaces.json')).register(f.dir)
  f.internal.store = SessionStore.open(':memory:')
  f.internal.sessions = f.internal.createSessions([])
  const selection = { provider: 'local-gemini', modelId: 'test/model' }
  expect((await f.request('/api/custom-providers/' + selection.provider, 'PUT', {
    mode: 'create', configVersion: 'missing',
    definition: { baseUrl: 'http://localhost/v1beta', api: 'google-generative-ai', models: [{ id: selection.modelId }] },
    key: { action: 'replace', apiKey: 'controlled-key' },
  })).status).toBe(200)
  const { body: { id: sessionId } } = await f.request('/api/sessions', 'POST', { workspaceId })
  expect((await f.request('/api/model-selection', 'PUT', { ...selection, sessionId })).status).toBe(200)
  await f.credentials.delete(selection.provider)
  expect((await f.request('/api/models')).body.models)
    .not.toContainEqual(expect.objectContaining({ provider: selection.provider }))

  for (const [path, target] of [['/api/sessions/start', { workspaceId }], ['/api/messages', { sessionId }]] as const) {
    expect(await f.request(path, 'POST', { ...selection, ...target, clientMessageId: randomUUID(), text: 'Send after key removal.' }))
      .toMatchObject({ status: 400, body: { errorCode: 'model_reselection_required' } })
  }
  expect(f.internal.store.loadSession(sessionId)?.runs).toEqual([])
  expect(fetcher).not.toHaveBeenCalled()
})

it('enforces the same provider and model ID limits across save, selection and dispatch', async () => {
  const modelId = 'gateway/' + 'long-model-'.repeat(20) + ':v2'
  const fetcher = vi.fn<typeof fetch>(async (_url, init) => {
    expect(JSON.parse(String(init?.body)).model).toBe(modelId)
    const events = [
      { choices: [{ index: 0, delta: { content: 'Controlled reply.' }, finish_reason: null }] },
      { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] },
    ]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const f = await fixture(undefined, undefined, { fetch: fetcher })
  const { workspaceId } = await new Workspaces(join(f.dir, 'workspaces.json')).register(f.dir)
  f.internal.store = SessionStore.open(':memory:')
  f.internal.sessions = f.internal.createSessions([])
  const save = { mode: 'create', configVersion: 'missing', definition: {
    baseUrl: 'http://localhost/v1', api: 'openai-completions', models: [{ id: modelId }],
  }, key: { action: 'clear' } }
  const provider = 'p'.repeat(128)
  const tooLong = provider + 'x'
  expect((await f.request('/api/custom-providers/' + tooLong, 'PUT', save)).status).toBe(400)
  expect((await f.request('/api/custom-providers/' + provider, 'PUT', save)).status).toBe(200)
  const selection = { provider, modelId }
  expect((await f.request('/api/model-selection', 'PUT', { ...selection, provider: tooLong })).status).toBe(400)
  expect((await f.request('/api/sessions/start', 'POST', {
    ...selection, provider: tooLong, workspaceId, clientMessageId: randomUUID(), text: 'Invalid provider.',
  })).status).toBe(400)
  expect(await f.request('/api/model-selection', 'PUT', selection)).toMatchObject({ status: 200, body: selection })
  const started = await f.request('/api/sessions/start', 'POST', {
    ...selection, workspaceId, clientMessageId: randomUUID(), text: 'First controlled request.',
  })
  expect(started.status).toBe(202)
  const sessionId = started.body.session.id
  const waitForRun = async (clientMessageId: string) => vi.waitFor(() => expect(f.internal.store!.loadSession(sessionId)?.runs
    .find(run => run.clientMessageId === clientMessageId)).toMatchObject({ status: 'completed', modelId }))
  await waitForRun(started.body.accepted.clientMessageId)
  const clientMessageId = randomUUID()
  expect((await f.request('/api/messages', 'POST', { ...selection, sessionId, clientMessageId, text: 'Controlled follow-up.' })).status).toBe(202)
  await waitForRun(clientMessageId)
  expect(fetcher.mock.calls.length).toBeGreaterThanOrEqual(2)
})
