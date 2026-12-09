import { mkdtemp, readFile, rm } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { expect, it, vi } from 'vitest'
import { Credentials } from '@agent-learning/credentials'
import { ModelRegistry } from '@agent-learning/model'
import { ModelSettings } from '../src/webserver/model-settings.js'

vi.mock('node:fs/promises', async original => ({ ...await original<typeof import('node:fs/promises')>() }))

it('saves a bound custom key, returns a redacted directory and rejects stale writes', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-settings-'))
  try {
    const credentials = new Credentials(join(folder, 'auth.json'))
    const registry = new ModelRegistry({ credentials })
    const changed = vi.fn()
    const settings = new ModelSettings(registry, credentials, changed)
    const definition = { baseUrl: 'http://localhost:8787/v1/', api: 'openai-completions' as const, models: [{ id: 'test/model' }] }
    const saved = await settings.saveCustom('gateway', { mode: 'create', configVersion: 'missing', definition,
      key: { action: 'replace', apiKey: 'controlled-key' } })
    expect(saved.models).toContainEqual(expect.objectContaining({ provider: 'gateway', id: 'test/model' }))
    expect(JSON.stringify(saved)).not.toContain('controlled-key')
    expect(JSON.parse(await readFile(credentials.filename, 'utf8')).gateway.endpoint).toEqual({
      api: 'openai-completions', baseUrl: 'http://localhost:8787/v1',
    })
    await expect(settings.saveCustom('gateway', { mode: 'edit', configVersion: 'missing', definition, key: { action: 'clear' } }))
      .rejects.toMatchObject({ code: 'conflict' })
    expect(await credentials.readApiKey('gateway', { endpoint: definition })).toBe('controlled-key')
    expect(changed).toHaveBeenCalledTimes(1)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('preserves existing env when rotating a custom API key and binds the new endpoint', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-settings-'))
  try {
    const credentials = new Credentials(join(folder, 'auth.json'))
    const settings = new ModelSettings(new ModelRegistry({ credentials }), credentials, vi.fn())
    const definition = { baseUrl: 'http://localhost/v1', api: 'openai-completions' as const, models: [{ id: 'test/model' }] }
    const saved = await settings.saveCustom('gateway', { mode: 'create', configVersion: 'missing', definition, key: { action: 'clear' } })
    const env = { GATEWAY_REGION: 'controlled-region' }
    await credentials.modify('gateway', () => ({ type: 'api_key', key: 'manual-key', env }))
    const next = { ...definition, baseUrl: 'https://gateway.example/v2/' }
    const view = await settings.saveCustom('gateway', { mode: 'edit', configVersion: saved.configVersion, definition: next,
      key: { action: 'replace', apiKey: 'rotated-key' } })
    expect(await credentials.readStored('gateway')).toEqual({
      type: 'api_key', key: 'rotated-key', env, endpoint: { baseUrl: 'https://gateway.example/v2', api: next.api },
    })
    expect(JSON.stringify(view)).not.toMatch(/rotated-key|controlled-region/)
  } finally {
    await rm(folder, { recursive: true, force: true })
  }
})

it('07, 08: watches file creation, replacement, corruption and deletion without exposing file content', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-watch-'))
  const credentials = new Credentials(join(folder, 'auth.json'))
  const registry = new ModelRegistry({ credentials })
  const changed = vi.fn()
  const settings = new ModelSettings(registry, credentials, changed)
  const stop = await settings.start(vi.fn())
  const config = { providers: { local: { baseUrl: 'http://localhost/v1', api: 'openai-completions', models: [{ id: 'local/default' }] } } }
  try {
    const atomic = async (path: string, value: string) => {
      const temporary = path + '.new'
      await fs.writeFile(temporary, value, { mode: 0o600 })
      await fs.rename(temporary, path)
    }
    await atomic(registry.filename, JSON.stringify(config))
    await atomic(credentials.filename, '{"local":{"type":"api_key","key":"private-manual-key"}}')
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 3000 })
    const first = await settings.view()
    expect(first.models).toContainEqual(expect.objectContaining({ id: 'local/default', contextWindow: 128000, maxTokens: 16384 }))
    expect(JSON.stringify(first)).not.toContain('private-manual-key')
    changed.mockClear()
    await atomic(registry.filename, '{"secret-content":')
    await vi.waitFor(() => expect(changed).toHaveBeenCalled(), { timeout: 3000 })
    expect((await settings.view()).configError).toBeTruthy()
    expect(JSON.stringify(await settings.view())).not.toContain('secret-content')
    expect((await settings.view()).models.some(model => model.provider === 'local')).toBe(false)
    await fs.unlink(registry.filename)
    await fs.unlink(credentials.filename)
    await vi.waitFor(async () => expect((await settings.view()).configVersion).toBe('missing'))
  } finally { stop(); await settings.close(); await rm(folder, { recursive: true, force: true }) }
})

it.each([false, true])('10: handles a failed second write and respects an external credential edit (external=%s)', async external => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-rollback-'))
  try {
    const credentials = new Credentials(join(folder, 'auth.json'))
    const registry = new ModelRegistry({ credentials })
    const changed = vi.fn()
    const settings = new ModelSettings(registry, credentials, changed)
    const definition = { baseUrl: 'https://old.example/v1', api: 'openai-completions' as const, models: [{ id: 'local/model' }] }
    const first = await settings.saveCustom('gateway', { mode: 'create', configVersion: 'missing', definition,
      key: { action: 'replace', apiKey: 'original-key' } })
    changed.mockClear()
    const rename = fs.rename
    const failWrite = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (to !== registry.filename) return rename(from, to)
      expect(await credentials.readStored('gateway')).toMatchObject({ key: 'replacement-key' })
      if (external) await credentials.saveApiKey('gateway', 'external-key', { ...definition, baseUrl: 'https://external.example/v1' })
      throw new Error('controlled write failure')
    })
    const next = { ...definition, baseUrl: 'https://new.example/v1' }
    const saving = settings.saveCustom('gateway', { mode: 'edit', configVersion: first.configVersion, definition: next,
      key: { action: 'replace', apiKey: 'replacement-key' } })
    if (external) await expect(saving).rejects.toMatchObject({ code: 'conflict' })
    else await expect(saving).rejects.toThrow(/Unable to write/)
    failWrite.mockRestore()
    const view = await settings.view()
    expect(view.providers.find(provider => provider.id === 'gateway')).toMatchObject({
      definition, status: { state: external ? 'needs-confirmation' : 'configured' },
    })
    expect(await credentials.readStored('gateway')).toMatchObject({ key: external ? 'external-key' : 'original-key' })
    await expect(settings.saveCustom('gateway', { mode: 'edit', configVersion: view.configVersion, definition: next,
      key: { action: 'replace', apiKey: 'final-key' } })).resolves.toMatchObject({
      providers: expect.arrayContaining([expect.objectContaining({ id: 'gateway', status: { state: 'configured' } })]),
    })
  } finally { vi.restoreAllMocks(); await rm(folder, { recursive: true, force: true }) }
})

it('10: deletes the definition before clearing the Key and restores it if removal fails', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-delete-'))
  try {
    const credentials = new Credentials(join(folder, 'auth.json'))
    const registry = new ModelRegistry({ credentials })
    const settings = new ModelSettings(registry, credentials, vi.fn())
    const definition = { baseUrl: 'https://old.example/v1', api: 'openai-completions' as const, models: [{ id: 'local/model' }] }
    const saved = await settings.saveCustom('gateway', { mode: 'create', configVersion: 'missing', definition,
      key: { action: 'replace', apiKey: 'original-key' } })
    const failure = vi.spyOn(credentials, 'replaceStored').mockImplementationOnce(async () => {
      expect(JSON.parse(await readFile(registry.filename, 'utf8'))).toEqual({ providers: {} })
      throw new Error('controlled deletion failure')
    })
    await expect(settings.deleteCustom('gateway', { configVersion: saved.configVersion })).rejects.toThrow(/controlled deletion failure/)
    expect((await settings.view()).configVersion).toBe(saved.configVersion)
    expect(await credentials.readApiKey('gateway', { endpoint: definition })).toBe('original-key')
    failure.mockRestore()
    expect((await settings.deleteCustom('gateway', { configVersion: saved.configVersion })).models).toEqual([])
    expect(await credentials.readStored('gateway')).toBeUndefined()
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('refreshes the native in-memory catalog after saving and falls back to the builtin list on refresh failure', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-model-refresh-'))
  try {
    const { builtinProviders } = await import('@earendil-works/pi-ai/providers/all')
    const native = builtinProviders().find(provider => provider.id === 'radius')!
    const initial = native.getModels()
    let models = initial
    let fail = false
    const provider: typeof native = {
      ...native,
      auth: { apiKey: { ...native.auth.apiKey!, resolve: async ({ credential }) =>
        credential?.key ? { auth: { apiKey: credential.key } } : undefined } },
      getModels: () => models,
      refreshModels: async context => {
        if (!context.allowNetwork) return
        if (fail) throw new Error('controlled refresh failure')
        const key = context.credential?.type === 'api_key' && context.credential.key
        await context.publish({ update: () => { models = [{ ...initial[0], id: `account-${key}` }] } })
      },
    }
    const credentials = new Credentials(join(folder, 'auth.json'))
    const registry = new ModelRegistry({ credentials, providers: [provider] })
    const settings = new ModelSettings(registry, credentials, vi.fn())
    expect((await settings.changeBuiltin('radius', { apiKey: 'controlled-key' })).models.map(model => model.id)).toEqual(['account-controlled-key'])
    fail = true
    expect((await settings.changeBuiltin('radius', { apiKey: 'new-key' })).models.map(model => model.id)).toEqual(initial.map(model => model.id))
    fail = false
    expect((await settings.changeBuiltin('radius', { apiKey: 'retry-key' })).models.map(model => model.id)).toEqual(['account-retry-key'])
    const stop = await settings.start(() => {})
    try {
      const replace = async (contents: object) => {
        const temporary = join(folder, 'external-auth.json')
        await fs.writeFile(temporary, JSON.stringify(contents), { mode: 0o600 })
        await fs.rename(temporary, credentials.filename)
      }
      await replace({ radius: { type: 'api_key', key: 'external-key' } })
      await vi.waitFor(() => expect(registry.findModel('radius', 'account-external-key')).toBeDefined())
      expect(registry.findModel('radius', 'account-retry-key')).toBeUndefined()
      await replace({})
      await vi.waitFor(() => expect(registry.findModel('radius', 'account-external-key')).toBeUndefined())
      expect((await settings.view()).models).toEqual([])
    } finally { stop(); await settings.close() }
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('protects reserved and existing non-model credentials from custom creation, editing and removal', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'si-credential-namespace-'))
  try {
    const credentials = new Credentials(join(folder, 'auth.json'))
    const registry = new ModelRegistry({ credentials })
    registry.reserveProviderIds(['tavily', 'composio', 'extra-web-provider'])
    const settings = new ModelSettings(registry, credentials, vi.fn())
    const reserved = ['tavily', 'composio', 'extra-web-provider']
    const definition = { baseUrl: 'https://model.example/v1', api: 'openai-completions' as const, models: [{ id: 'test' }] }
    for (const id of [...reserved, 'legacy-tool']) await credentials.saveApiKey(id, 'existing-tool-key')
    const original = await readFile(credentials.filename, 'utf8')
    for (const id of reserved) {
      for (const mode of ['create', 'edit']) {
        await expect(settings.saveCustom(id, { mode, configVersion: 'missing', definition,
          key: { action: 'replace', apiKey: 'replacement' } })).rejects.toThrow(/reserved/)
      }
      await expect(settings.deleteCustom(id, { configVersion: 'missing' })).rejects.toThrow(/reserved/)
    }
    for (const key of [{ action: 'clear' }, { action: 'replace', apiKey: 'replacement' }]) {
      await expect(settings.saveCustom('legacy-tool', { mode: 'create', configVersion: 'missing', definition, key }))
        .rejects.toThrow(/其他凭据使用/)
    }
    await expect(settings.deleteCustom('legacy-tool', { configVersion: 'missing' })).rejects.toMatchObject({ code: 'not_found' })
    expect(await readFile(credentials.filename, 'utf8')).toBe(original)
    expect((await settings.view()).configVersion).toBe('missing')
    expect((await settings.view()).reservedProviderIds).toContain('legacy-tool')

    const orphan = 'interrupted-custom-save'
    await credentials.saveApiKey(orphan, 'bound-key', definition)
    await expect(settings.saveCustom(orphan, { mode: 'create', configVersion: 'missing',
      definition: { ...definition, baseUrl: 'https://different.example/v1' }, key: { action: 'clear' } })).rejects.toThrow(/其他凭据使用/)
    const saved = await settings.saveCustom(orphan, { mode: 'create', configVersion: 'missing', definition, key: { action: 'keep' } })
    expect(saved.models).toContainEqual(expect.objectContaining({ provider: orphan }))
    expect(await credentials.readApiKey(orphan, { endpoint: definition })).toBe('bound-key')
  } finally { await rm(folder, { recursive: true, force: true }) }
})

it('10: retries a save after a crashed owner leaves the bound key and both file locks', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'si-crashed-model-save-'))
  try {
    const auth = join(dir, 'auth.json'), filename = join(dir, 'models.json')
    const credentials = new Credentials(auth)
    const definition = { baseUrl: 'https://gateway.example/v1', api: 'openai-completions' as const, models: [{ id: 'recovered' }] }
    await credentials.saveApiKey('gateway', 'saved-before-crash', definition)
    for (const path of [auth, filename]) await fs.writeFile(path + '.lock', '2147483647 1\n', { mode: 0o600 })
    const restarted = new Credentials(auth)
    const settings = new ModelSettings(new ModelRegistry({ credentials: restarted, filename }), restarted, vi.fn())
    const saved = await settings.saveCustom('gateway', { configVersion: 'missing', definition, mode: 'create',
      key: { action: 'replace', apiKey: 'retry-key' } })
    expect(saved.models).toContainEqual(expect.objectContaining({ provider: 'gateway', id: 'recovered' }))
    expect(await restarted.readApiKey('gateway', { endpoint: definition })).toBe('retry-key')
    expect(JSON.parse(await readFile(filename, 'utf8')).providers.gateway).toEqual(definition)
    expect((await fs.readdir(dir)).sort()).toEqual(['auth.json', 'models.json'])
  } finally { await rm(dir, { recursive: true, force: true }) }
})
