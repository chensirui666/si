import { mkdtemp, rm } from 'node:fs/promises'
import { once } from 'node:events'
import { channel } from 'node:diagnostics_channel'
import { createServer, type Server } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { Credentials } from '@agent-learning/credentials'
import { ModelRegistry } from '@agent-learning/model'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { ModelOAuth } from '../src/webserver/model-oauth.js'
import type { ModelLoginState } from '../src/webserver/protocol.js'

const token = { type: 'oauth' as const, access: 'controlled-token', refresh: 'controlled-refresh', expires: Date.now() + 3600000 }
const native = builtinProviders().find(provider => provider.id === 'openai-codex')!
type Login = NonNullable<NonNullable<typeof native.auth.oauth>['login']>
const cleanup: (() => Promise<unknown>)[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

async function fixture(login: Login, timing?: { timeoutMs: number; retainMs: number }, providerId = 'openai-codex') {
  const dir = await mkdtemp(join(tmpdir(), 'si-web-oauth-'))
  cleanup.push(() => rm(dir, { recursive: true, force: true }))
  const credentials = new Credentials(join(dir, 'auth.json'))
  const base = builtinProviders().find(item => item.id === providerId)!
  const provider = { ...base, auth: { oauth: { ...base.auth.oauth!, login } } }
  const registry = new ModelRegistry({ credentials, providers: [provider] })
  const published = vi.fn(async (id: string) => {
    expect((await credentials.read(id))?.type).toBe('oauth')
  })
  const manager = new ModelOAuth(registry, published, timing)
  cleanup.push(() => manager.close())
  return { credentials, manager, published }
}

it('18: keeps prompt and notice state on reconnect, scopes subscribers, then publishes after credentials are saved', async () => {
  const f = await fixture(async interaction => {
    interaction.notify({ type: 'device_code', verificationUri: 'https://provider.test/device', userCode: 'TEST-CODE' })
    expect(await interaction.prompt({ type: 'secret', message: 'Authorization input' })).toBe('private-answer')
    return token
  })
  const started = f.manager.start('openai-codex')
  expect(started.status).toBe('waiting')
  expect(() => f.manager.start('openai-codex')).toThrow(/正在登录/)
  expect(() => f.manager.start('openai')).toThrow(/不支持/)
  const earlier: ModelLoginState[] = []
  const stop = f.manager.subscribe(started.loginId, state => earlier.push(state))
  await vi.waitFor(() => expect(f.manager.state(started.loginId).prompt?.type).toBe('secret'))
  stop()
  const later: ModelLoginState[] = []
  const stopLater = f.manager.subscribe(started.loginId, state => later.push(state))
  const prompt = later[0].prompt!
  expect(later[0].notice).toMatchObject({ code: 'TEST-CODE' })
  expect(f.manager.respond(started.loginId, 'stale', 'ignored')).toEqual(later[0])
  f.manager.respond(started.loginId, prompt.promptId, 'private-answer')
  await vi.waitFor(() => expect(later.at(-1)?.status).toBe('done'))
  expect(later.map(state => state.version)).toEqual([...new Set(later.map(state => state.version))].sort((a, b) => a - b))
  expect(earlier.at(-1)?.status).toBe('waiting')
  expect(JSON.stringify(later)).not.toMatch(/private-answer|controlled-token|controlled-refresh/)
  expect(await f.credentials.read('openai-codex')).toEqual(token)
  expect(f.published).toHaveBeenCalledOnce()
  expect(f.manager.respond(started.loginId, prompt.promptId, 'late')).toEqual(later.at(-1))
  stopLater()
})

it('19: stops pending prompts, preserves previous credentials, and expires recoverable terminal states', async () => {
  const f = await fixture(async interaction => {
    await interaction.prompt({ type: 'manual_code', message: 'Paste the callback.' })
    return token
  }, { timeoutMs: 100, retainMs: 250 })
  const previous = { ...token, access: 'previous' }
  await f.credentials.modify('openai-codex', () => previous)
  const first = f.manager.start('openai-codex')
  await vi.waitFor(() => expect(f.manager.state(first.loginId).prompt).toBeDefined())
  const promptId = f.manager.state(first.loginId).prompt!.promptId
  expect(await f.manager.cancel(first.loginId)).toMatchObject({ status: 'cancelled', errorCode: 'cancelled' })
  expect(f.manager.respond(first.loginId, promptId, 'late').status).toBe('cancelled')
  expect(await f.credentials.read('openai-codex')).toEqual(previous)
  const second = f.manager.start('openai-codex')
  await vi.waitFor(() => expect(f.manager.state(second.loginId)).toMatchObject({ status: 'failed', errorCode: 'expired' }))
  await vi.waitFor(() => expect(() => f.manager.state(second.loginId)).toThrow(/失效/))
  expect(f.published).not.toHaveBeenCalled()
})

it('19: discards a prompt when the native browser callback wins the race', async () => {
  const callback = Promise.withResolvers<void>()
  const f = await fixture(async interaction => {
    const prompt = new AbortController()
    const manual = interaction.prompt({ type: 'manual_code', message: 'Paste the code.', signal: prompt.signal }).catch(() => undefined)
    await callback.promise
    prompt.abort()
    await manual
    return token
  })
  const { loginId } = f.manager.start('openai-codex')
  await vi.waitFor(() => expect(f.manager.state(loginId).prompt).toBeDefined())
  const { promptId } = f.manager.state(loginId).prompt!
  callback.resolve()
  await vi.waitFor(() => expect(f.manager.state(loginId).status).toBe('done'))
  expect(f.manager.respond(loginId, promptId, 'late')).toMatchObject({ status: 'done', prompt: undefined })
  expect(await f.credentials.read('openai-codex')).toEqual(token)
})

it('19: cancellation waits for an already committed credential write to be acknowledged', async () => {
  const f = await fixture(async () => token)
  const written = Promise.withResolvers<void>()
  const acknowledge = Promise.withResolvers<void>()
  const original = f.credentials.modify.bind(f.credentials)
  vi.spyOn(f.credentials, 'modify').mockImplementation(async (...args) => {
    const value = await original(...args)
    written.resolve()
    await acknowledge.promise
    return value
  })
  const { loginId } = f.manager.start('openai-codex')
  await written.promise
  let settled = false
  const cancel = f.manager.cancel(loginId).finally(() => { settled = true })
  await new Promise(resolve => setImmediate(resolve))
  expect(settled).toBe(false)
  acknowledge.resolve()
  expect(await cancel).toMatchObject({ status: 'done' })
  expect(await f.credentials.read('openai-codex')).toEqual(token)
})

const bindBusy = () => Object.assign(new Error('internal callback address'), { code: 'EADDRINUSE' })

it('starts native GitHub Copilot device authorization on github.com when the domain is left blank', async () => {
  const provider = builtinProviders().find(item => item.id === 'github-copilot')!
  const fetcher = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe('https://github.com/login/device/code')
    expect(init?.method).toBe('POST')
    return Response.json({
      device_code: 'fixture-device', user_code: 'FIXTURE-CODE', verification_uri: 'https://github.com/login/device',
      interval: 60, expires_in: 900,
    })
  })
  const f = await fixture(provider.auth.oauth!.login!, undefined, provider.id)
  const { loginId } = f.manager.start(provider.id)
  await vi.waitFor(() => expect(f.manager.state(loginId).prompt?.type).toBe('text'))
  const prompt = f.manager.state(loginId).prompt!
  expect(prompt).toMatchObject({ type: 'text', allowEmpty: true })
  expect(fetcher).not.toHaveBeenCalled()
  f.manager.respond(loginId, prompt.promptId, '')
  await vi.waitFor(() => expect(f.manager.state(loginId)).toMatchObject({
    status: 'waiting', notice: { type: 'device_code', url: 'https://github.com/login/device', code: 'FIXTURE-CODE' },
  }))
  expect(fetcher).toHaveBeenCalledOnce()
  expect((await f.manager.cancel(loginId)).status).toBe('cancelled')
})

it.each(['github-copilot', 'kimi-coding', 'meta', 'xai'])('19: %s starts with device instructions without a browser callback', async provider => {
  const completed = Promise.withResolvers<void>()
  const f = await fixture(async interaction => {
    interaction.notify({ type: 'device_code', verificationUri: 'https://provider.test/device', userCode: 'TEST-DEVICE' })
    await completed.promise
    return token
  }, undefined, provider)
  const { loginId } = f.manager.start(provider)
  expect(f.manager.state(loginId)).toMatchObject({
    status: 'waiting', notice: { type: 'device_code', url: 'https://provider.test/device', code: 'TEST-DEVICE' },
  })
  expect(f.manager.state(loginId).prompt).toBeUndefined()
  completed.resolve()
  await vi.waitFor(() => expect(f.manager.state(loginId).status).toBe('done'))
  expect(await f.credentials.read(provider)).toEqual(token)
})

it('19: reports a simulated callback bind failure without leaking provider errors', async () => {
  const race = await fixture(async interaction => {
    await interaction.prompt({ type: 'select', message: 'Login method', options: [{ id: 'browser', label: 'Browser' }] })
    throw bindBusy()
  })
  const attempt = race.manager.start('openai-codex')
  await vi.waitFor(() => expect(race.manager.state(attempt.loginId).prompt).toBeDefined())
  const prompt = race.manager.state(attempt.loginId).prompt!
  race.manager.respond(attempt.loginId, prompt.promptId, 'browser')
  await vi.waitFor(() => expect(race.manager.state(attempt.loginId)).toMatchObject({ status: 'failed', errorCode: 'port_busy' }))
  expect(JSON.stringify(race.manager.state(attempt.loginId))).not.toContain('internal callback address')
})

const bind = (server: Server, port: number) => once(server.listen(port, '127.0.0.1'), 'listening')
const closeServer = (server: Server) => new Promise<void>(resolve => server.close(() => resolve()))

it('19: reports port_busy when a real loopback listener occupies the OAuth callback port', async ctx => {
  const occupied = createServer()
  try { await bind(occupied, 0) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EPERM') {
      ctx.skip(true, 'Sandbox denies binding 127.0.0.1 (EPERM)')
      return
    }
    throw error
  }
  cleanup.push(() => closeServer(occupied))
  const address = occupied.address()
  if (!address || typeof address === 'string') throw new Error('Missing test callback port')
  const f = await fixture(async () => {
    const callback = createServer()
    try { await bind(callback, address.port); return token }
    finally { if (callback.listening) await closeServer(callback) }
  })
  const { loginId } = f.manager.start('openai-codex')
  await vi.waitFor(() => expect(f.manager.state(loginId)).toMatchObject({ status: 'failed', errorCode: 'port_busy' }))
  expect(f.published).not.toHaveBeenCalled()
})

it('reports a credential write failure as a code without including disk details', async () => {
  const f = await fixture(async () => token)
  vi.spyOn(f.credentials, 'modify').mockRejectedValue(new Error('private credential path'))
  const { loginId } = f.manager.start('openai-codex')
  await vi.waitFor(() => expect(f.manager.state(loginId)).toMatchObject({ status: 'failed', errorCode: 'write_failed' }))
  expect(JSON.stringify(f.manager.state(loginId))).not.toContain('private credential path')
})

it('automatically selects the Codex browser flow and keeps its occupied-port manual fallback', async () => {
  const diagnostics = channel('tracing:net.server.listen:error')
  const signalBindFailure = (port: number) => diagnostics.publish({ server: createServer(), error: Object.assign(bindBusy(), { port }) })
  const f = await fixture(async interaction => {
    const answer = await interaction.prompt({ type: 'select', message: 'Select OpenAI Codex login method:',
      options: [{ id: 'browser', label: 'Browser login (default)' }, { id: 'device_code', label: 'Device code login (headless)' }],
    })
    expect(answer).toBe('browser')
    // Pi continues with an auth URL and a manual prompt after swallowing the bind error.
    signalBindFailure(1455)
    interaction.notify({ type: 'auth_url', url: 'https://provider.test/authorize' })
    expect(await interaction.prompt({ type: 'manual_code',
      message: 'Complete login in your browser, or paste the authorization code / redirect URL here:',
      placeholder: 'http://localhost:1455/auth/callback',
    })).toBe('manual-confirmation')
    return token
  })
  const { loginId } = f.manager.start('openai-codex')
  const state = () => f.manager.state(loginId)
  await vi.waitFor(() => expect(state()).toMatchObject({ noticeCode: 'port_busy_manual', status: 'waiting', prompt: { type: 'manual_code' } }))
  f.manager.respond(loginId, state().prompt!.promptId, 'manual-confirmation')
  await vi.waitFor(() => expect(state().status).toBe('done'))
})

it.each([['anthropic', 'copy_code'], ['radius', 'device-code']])('automatically chooses browser login for %s', async (provider, fallback) => {
  const f = await fixture(async interaction => {
    const answer = await interaction.prompt({ type: 'select', message: 'Choose a method', options: [
      { id: fallback, label: 'Headless' }, { id: 'browser', label: 'Browser' },
    ] })
    expect(answer).toBe('browser')
    interaction.notify({ type: 'auth_url', url: 'https://provider.test/authorize' })
    await interaction.prompt({ type: 'manual_code', message: 'Authorization code' })
    return token
  }, undefined, provider)
  const { loginId } = f.manager.start(provider)
  await vi.waitFor(() => expect(f.manager.state(loginId)).toMatchObject({
    notice: { type: 'auth_url', url: 'https://provider.test/authorize' }, prompt: { type: 'manual_code' },
  }))
  f.manager.respond(loginId, f.manager.state(loginId).prompt!.promptId, 'confirmation')
  await vi.waitFor(() => expect(f.manager.state(loginId).status).toBe('done'))
})
