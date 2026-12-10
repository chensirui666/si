import { mkdtemp, readFile, rm, unlink, writeFile } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { Credentials } from '@agent-learning/credentials'
import { builtinModels, builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { createModelStream, discoverModels, ModelRegistry, type CustomProviderDefinition } from '../src/index.js'
import { composeConfiguredModels } from '../src/models-config.js'

vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>() }))

let scratch: string
let filename: string
let authFile: string
let credentials: Credentials
let registry: ModelRegistry
const env: Record<string, string> = {}
const authContext = { env: async (key: string) => env[key], fileExists: async (path: string) => path === '/controlled/adc.json' }
const context = { messages: [{ role: 'user' as const, content: 'hello', timestamp: 1 }] }
const gateway: CustomProviderDefinition = {
  baseUrl: 'http://localhost:8787/v1/', api: 'openai-completions', models: [{ id: 'vendor/model:14b' }],
}
const oauth = { type: 'oauth' as const, access: 'old-private-access', refresh: 'old-private-refresh', expires: 0, accountId: 'test' }

beforeEach(async () => {
  scratch = await mkdtemp(join(tmpdir(), 'agent-learning-discovery-'))
  filename = join(scratch, 'models.json')
  authFile = join(scratch, 'auth.json')
  credentials = new Credentials(authFile)
  registry = new ModelRegistry({ filename, credentials, authContext })
})
afterEach(async () => {
  vi.restoreAllMocks()
  for (const key of Object.keys(env)) delete env[key]
  await rm(scratch, { recursive: true, force: true })
})

async function writeConfig(providers: Record<string, unknown>) {
  await writeFile(filename, JSON.stringify({ providers }), { mode: 0o600 })
  await registry.reload()
}

it('01: uses all 42 native chat providers, native routes, and the supported OAuth methods', async () => {
  vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request') }))
  try {
    const discovery = await discoverModels(registry)
    const native = builtinModels()
    const expected = native.getProviders().filter(provider => provider.getModels().some(model => model.input.includes('text')) || provider.refreshModels)
    expect(discovery.providers.map(provider => provider.id)).toEqual(expected.map(provider => provider.id))
    expect(discovery.providers).toHaveLength(42)
    expect(discovery.models).toEqual([])
    for (const [provider, id] of [
      ['deepseek', 'deepseek-flash'], ['google', 'gemini-4-carbon'], ['google', 'gemini-4-hydrogen'],
      ['zai', native.getModels('zai')[0].id], ['zai-coding-cn', native.getModels('zai-coding-cn')[0].id],
      ['qwen-token-plan-cn', native.getModels('qwen-token-plan-cn')[0].id],
    ]) {
      const original = native.getModel(provider, id)!
      expect(registry.snapshot.models.getModel(provider, id)).toMatchObject({ api: original.api, baseUrl: original.baseUrl })
    }
    expect(registry.findModel('deepseek', 'deepseek-flash')?.api).toBe('openai-completions')
    expect(registry.findModel('minimax-cn', 'MiniMax-M4')).toBeUndefined()
    expect(discovery.providers.find(item => item.id === 'openai')?.authMethods).toEqual(['api_key'])
    expect(discovery.providers.find(item => item.id === 'openai-codex')?.authMethods).toEqual(['oauth'])
    expect(discovery.providers.filter(item => item.authMethods.includes('oauth')).map(item => item.id)).toEqual([
      'anthropic', 'github-copilot', 'kimi-coding', 'meta', 'openai-codex', 'openrouter', 'radius', 'xai',
    ])
    await credentials.saveApiKey('deepseek', 'test-key')
    expect((await discoverModels(registry)).defaultSelection).toMatchObject({ provider: 'deepseek', modelId: 'deepseek-flash' })
    await credentials.delete('deepseek')
    expect((await discoverModels(registry)).models).toEqual([])
    expect(fetch).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('03: merges an already-native M4 by exact model ID and applies explicit overrides last', () => {
  const minimax = builtinProviders().find(provider => provider.id === 'minimax-cn')!
  const native = minimax.getModels()
  const m4 = { ...native[0], id: 'MiniMax-M4', name: 'Native M4' }
  const models = composeConfiguredModels(minimax.id, [...native, m4], {
    models: [{ id: m4.id, name: 'Configured M4', contextWindow: 1_000_000, maxTokens: 262_144 }],
    modelOverrides: { [m4.id]: { name: 'Final M4' } },
  })
  expect(models.filter(model => model.id === m4.id)).toEqual([expect.objectContaining({
    name: 'Final M4', api: m4.api, baseUrl: m4.baseUrl, maxTokens: 262_144,
  })])
  expect(models).toHaveLength(native.length + 1)
})

it.each([
  ['invalid JSON', '{"secret-do-not-print":'],
  ['unknown protocol', JSON.stringify({ providers: { gateway: { ...gateway, api: 'bedrock-converse-stream' } } })],
  ['provider ID longer than 128 characters', JSON.stringify({ providers: { ['p'.repeat(129)]: gateway } })],
  ['max output larger than context', JSON.stringify({ providers: { gateway: { ...gateway, models: [{ id: 'm', maxTokens: 100, contextWindow: 10 }] } } })],
  ['fractional capacity', JSON.stringify({ providers: { gateway: { ...gateway, models: [{ id: 'm', contextWindow: 100_000.5 }] } } })],
  ['compat for the wrong protocol', JSON.stringify({ providers: { gateway: { ...gateway, compat: { forceAdaptiveThinking: true } } } })],
  ['URL embeds credentials', JSON.stringify({ providers: { gateway: { ...gateway, baseUrl: 'https://user:secret-do-not-print@host.test/v1' } } })],
])('degrades on %s, preserves the broken file, and reloads after repair', async (_name, bad) => {
  await writeConfig({ gateway })
  const previous = registry.snapshot
  await writeFile(filename, bad)
  await registry.reload()
  const discovery = await discoverModels(registry)
  expect(discovery.configError).toBeTruthy()
  expect(JSON.stringify(discovery)).not.toContain('secret-do-not-print')
  expect(registry.findModel('gateway', gateway.models[0].id)).toBeUndefined()
  expect(previous.models.getModel('gateway', gateway.models[0].id)).toBeDefined()
  expect(registry.findModel('deepseek', 'deepseek-flash')).toBeDefined()
  await expect(registry.updateConfig({ providerId: 'gateway', configVersion: discovery.configVersion, definition: gateway })).rejects.toThrow()
  expect(await readFile(filename, 'utf8')).toBe(bad)
  await writeConfig({ gateway })
  expect(registry.findModel('gateway', gateway.models[0].id)).toMatchObject({
    supportsImages: true, contextWindow: 128_000, maxTokens: 16_384,
  })
  expect(registry.findModel('gateway', gateway.models[0].id)?.reasoningEfforts).toBeUndefined()
  await unlink(filename)
  await registry.reload()
  expect((await discoverModels(registry)).configError).toBeUndefined()
  expect(registry.findModel('gateway', gateway.models[0].id)).toBeUndefined()
})

it('rejects a stale edit and preserves file-owned fields in a current edit', async () => {
  await writeConfig({ gateway, other: { ...gateway, name: 'Other' } })
  const stale = registry.snapshot.configVersion
  const config = {
    ...gateway, compat: { supportsUsageInStreaming: false }, headers: { 'X-Deploy': '${GATEWAY_TOKEN}' },
    models: gateway.models.map(model => ({ ...model, input: ['text'], headers: { 'x-model': 'private-setting' } })),
  }
  await writeFile(filename, JSON.stringify({ providers: { gateway: config, other: { ...gateway, name: 'Other' } } }))
  const definition = { ...gateway, name: 'Renamed', models: [{ id: gateway.models[0].id, contextWindow: 40_000, maxTokens: 2_000 }] }
  await expect(registry.updateConfig({ providerId: 'gateway', configVersion: stale, definition })).rejects.toMatchObject({ code: 'conflict' })
  await registry.reload()
  await registry.updateConfig({ providerId: 'gateway', configVersion: registry.snapshot.configVersion, definition })
  const file = JSON.parse(await readFile(filename, 'utf8'))
  expect(file.providers.gateway).toMatchObject({ name: 'Renamed', compat: config.compat, headers: config.headers,
    models: [{ ...definition.models[0], input: ['text'], headers: config.models[0].headers }] })
  expect(file.providers.other.name).toBe('Other')
  const discovery = await discoverModels(registry)
  expect(discovery.providers.find(item => item.id === 'gateway')?.definition).toEqual({ ...definition, baseUrl: 'http://localhost:8787/v1' })
  expect(JSON.stringify(discovery)).not.toMatch(/GATEWAY_TOKEN|private-setting|supportsUsageInStreaming/)
  env.GATEWAY_TOKEN = 'runtime-token'
  const model = registry.snapshot.models.getModels('gateway')[0]
  expect(await registry.snapshot.models.getAuth(model)).toMatchObject({ auth: { headers: { 'x-deploy': 'runtime-token', 'x-model': 'private-setting' } } })
})

it('10: detects mismatched bindings after an interrupted two-file save and recovers after reconfiguration', async () => {
  await writeConfig({ gateway })
  await credentials.saveApiKey('gateway', 'old-bound-key', gateway)
  const changed = { ...gateway, baseUrl: 'http://localhost:8788/v1' }
  await credentials.saveApiKey('gateway', 'new-bound-key', changed)
  const oldVersion = registry.snapshot.configVersion
  const rename = vi.spyOn(fs, 'rename').mockRejectedValueOnce(new Error('private rename failure'))
  await expect(registry.updateConfig({ providerId: 'gateway', configVersion: oldVersion, definition: changed }))
    .rejects.toThrow(/Unable to write/)
  rename.mockRestore()
  expect(registry.snapshot.configVersion).toBe(oldVersion)
  const restarted = new ModelRegistry({ filename, credentials, authContext })
  const status = async (source = registry) => (await discoverModels(source)).providers.find(item => item.id === 'gateway')?.status.state
  expect(await status(restarted)).toBe('needs-confirmation')
  const fetcher = vi.fn(async () => Response.json({}))
  const blocked = await createModelStream(restarted, { fetch: fetcher })(restarted.findModel('gateway', gateway.models[0].id)!, context).result()
  expect(blocked.stopReason).toBe('error')
  expect(fetcher).not.toHaveBeenCalled()
  await registry.updateConfig({ providerId: 'gateway', configVersion: registry.snapshot.configVersion, definition: changed })
  expect(await status()).toBe('configured')
  expect(await registry.snapshot.models.getAuth('gateway')).toMatchObject({ auth: { apiKey: 'new-bound-key' } })
  await writeConfig({ gateway: { ...changed, api: 'openai-responses' } })
  expect(await status()).toBe('needs-confirmation')
})

it('20: discovers native environment credentials and isolates invalid entries', async () => {
  await writeFile(authFile, '{"anthropic":{"type":"oauth","private":"secret-do-not-print"},"deepseek":{"type":"api_key","key":"deepseek-test"}}', { mode: 0o600 })
  Object.assign(env, {
    OPENAI_API_KEY: 'openai-test', AWS_ACCESS_KEY_ID: 'aws-test', AWS_SECRET_ACCESS_KEY: 'aws-test-secret',
    GOOGLE_CLOUD_PROJECT: 'project-test', GOOGLE_CLOUD_LOCATION: 'us-central1', GOOGLE_APPLICATION_CREDENTIALS: '/controlled/adc.json',
    AZURE_OPENAI_API_KEY: 'azure-test', CLOUDFLARE_API_KEY: 'cf-test', CLOUDFLARE_ACCOUNT_ID: 'account-id',
  })
  const discovery = await discoverModels(registry)
  const provider = (id: string) => discovery.providers.find(item => item.id === id)
  expect(provider('anthropic')?.status.state).toBe('error')
  expect(provider('deepseek')?.authSource).toBe('file')
  expect(provider('cloudflare-ai-gateway')?.status.state).toBe('missing')
  for (const id of ['openai', 'amazon-bedrock', 'google-vertex', 'azure', 'cloudflare-workers-ai']) {
    expect(provider(id)?.authSource).toBe('environment')
    expect(discovery.models.some(model => model.provider === id)).toBe(true)
  }
  expect(JSON.stringify(discovery)).not.toMatch(/secret-do-not-print|aws-test-secret/)
  expect(await registry.snapshot.models.getAuth('azure')).toMatchObject({ auth: { apiKey: 'azure-test' } })
  expect(await registry.snapshot.models.getAuth('cloudflare-workers-ai')).toMatchObject({ env: { CLOUDFLARE_ACCOUNT_ID: 'account-id' } })
  delete env.AWS_SECRET_ACCESS_KEY
  delete env.GOOGLE_CLOUD_LOCATION
  delete env.AZURE_OPENAI_API_KEY
  const missing = await discoverModels(registry)
  for (const id of ['amazon-bedrock', 'google-vertex', 'azure']) {
    expect(missing.providers.find(item => item.id === id)?.status.state).toBe('missing')
  }
})

it('reports the active Bedrock source even when an inactive local credential exists', async () => {
  await credentials.modify('amazon-bedrock', () => ({ type: 'api_key', env: { AWS_PROFILE: 'local-profile' } }))
  env.AWS_BEARER_TOKEN_BEDROCK = 'controlled-environment-token'
  const bedrock = async () => (await discoverModels(registry)).providers.find(item => item.id === 'amazon-bedrock')
  expect(await bedrock()).toMatchObject({ authSource: 'environment', status: { state: 'configured' } })
  delete env.AWS_BEARER_TOKEN_BEDROCK
  expect(await bedrock()).toMatchObject({ authSource: 'file', status: { state: 'configured' } })
})

it('20: native auth checks do not refresh, while concurrent calls share a single rotating refresh', async () => {
  const anthropic = builtinProviders().find(provider => provider.id === 'anthropic')!
  const refresh = vi.fn(async () => ({ ...oauth, access: 'rotated-access', refresh: 'rotated-refresh', expires: Date.now() + 3_600_000 }))
  const provider = { ...anthropic, auth: {
    ...anthropic.auth, oauth: { ...anthropic.auth.oauth!, refresh, toAuth: async (token: typeof oauth) => ({ apiKey: token.access }) },
  } }
  registry = new ModelRegistry({ filename, credentials, authContext, providers: [provider] })
  await credentials.modify('anthropic', () => oauth)
  const discovery = await discoverModels(registry)
  expect(discovery.providers[0]).toMatchObject({ authSource: 'file', authType: 'oauth' })
  expect(refresh).not.toHaveBeenCalled()
  const model = discovery.models[0]
  const keys: Array<string | null> = []
  const run = createModelStream(registry, { fetch: async (_, init) => {
    const headers = new Headers(init?.headers)
    keys.push(headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '') ?? null)
    return Response.json({ error: { message: 'controlled' } }, { status: 429 })
  } })
  await Promise.all([run(model, context).result(), run(model, context).result()])
  expect(keys).toEqual(['rotated-access', 'rotated-access'])
  expect(refresh).toHaveBeenCalledTimes(1)
  expect(await credentials.read('anthropic')).toMatchObject({ access: 'rotated-access', refresh: 'rotated-refresh' })
  await writeConfig({ anthropic: { baseUrl: 'https://alternate.invalid' } })
  expect((await discoverModels(registry)).models).toHaveLength(0)
  expect((await run(registry.findModel(model.provider, model.id)!, context).result()).stopReason).toBe('error')
  expect(keys).toHaveLength(2)
})

it('rejects reserved web and application credential IDs in hand-edited model configuration', async () => {
  registry.reserveProviderIds(['tavily', 'composio', 'extra-web-provider'])
  for (const id of ['tavily', 'composio', 'extra-web-provider']) {
    await writeFile(filename, JSON.stringify({ providers: { [id]: gateway } }))
    await registry.reload()
    const view = await discoverModels(registry)
    expect(view.configError).toMatch(/reserved for web tools or app credentials/)
    expect(view.reservedProviderIds).toContain(id)
    expect(view.providers.some(provider => provider.id === id)).toBe(false)
  }
  await writeConfig({ firecrawl: gateway, brave: gateway })
  const view = await discoverModels(registry)
  expect(view.configError).toBeUndefined()
  expect(view.models.map(model => model.provider)).toEqual(expect.arrayContaining(['firecrawl', 'brave']))
})

it.each([1, 2, 3])('keeps a one-token output budget for context window %s', async contextWindow => {
  const definition = { ...gateway, models: [{ id: 'small', contextWindow, maxTokens: 1 }] }
  await registry.updateConfig({ providerId: 'gateway', configVersion: 'missing', definition })
  const view = await discoverModels(registry)
  expect(view.configError).toBeUndefined()
  expect(view.models).toContainEqual(expect.objectContaining({ provider: 'gateway', id: 'small', contextWindow, maxTokens: 1 }))
})
