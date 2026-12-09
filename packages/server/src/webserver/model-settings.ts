import { execFile } from 'node:child_process'
import { validateHeaderValue } from 'node:http'
import { resolve } from 'node:path'
import { promisify } from 'node:util'
import { CredentialReconfirmationError, Credentials, credentialEndpointsMatch, normalizeCredentialBaseUrl, watchFileChanges } from '@agent-learning/credentials'
import type { CredentialEndpoint, StoredCredential } from '@agent-learning/credentials'
import {
  discoverEndpointModels, discoverModels, isEndpointApi, ModelsConfigError, normalizeDiscoveryEndpoint, type ModelRegistry,
} from '@agent-learning/model'
import type {
  CustomProviderDefinition, ModelDiscovery, ModelSelection, ModelsConfig,
} from '@agent-learning/model'
import { isAvailableModelSelection } from '@agent-learning/model'
import { isModelProviderId } from '@agent-learning/model/selection'
import type { CustomProviderSaveRequest, DiscoverProviderModelsRequest } from './protocol.js'

const execute = promisify(execFile)
const changed = () => new ModelsConfigError('配置或凭据已变化，请刷新后重试。', 'conflict')
const invalid = (message: string) => new ModelsConfigError(message)
const credentialIdTaken = () => new ModelsConfigError('此提供方编号已被其他凭据使用，请使用不同的编号。', 'reserved')

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalid('请提交有效的模型设置。')
  return value as Record<string, unknown>
}

function apiKey(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw invalid('API Key 须非空且可用于认证头。')
  try { validateHeaderValue('Authorization', value) }
  catch { throw invalid('API Key 须非空且可用于认证头。') }
  return value.trim()
}

function validateEndpoint(value: Record<string, unknown>): CredentialEndpoint {
  if (typeof value.api !== 'string' || !isEndpointApi(value.api) || typeof value.baseUrl !== 'string') {
    throw invalid('请选择支持的协议并填写地址。')
  }
  try { return { api: value.api, baseUrl: normalizeCredentialBaseUrl(value.baseUrl) } }
  catch { throw invalid('请输入有效的 HTTP(S) 地址。地址不能包含凭据、查询参数或片段。') }
}

function customSave(body: unknown): CustomProviderSaveRequest {
  const value = record(body)
  if (Object.keys(value).some(key => !['configVersion', 'mode', 'definition', 'key'].includes(key))
    || (value.mode !== 'create' && value.mode !== 'edit') || typeof value.configVersion !== 'string') {
    throw invalid('请提交配置版本及创建或编辑操作。')
  }
  const definition = record(value.definition)
  const key = record(value.key)
  if (key.action === 'replace' && Object.keys(key).every(k => k === 'action' || k === 'apiKey')) {
    return { configVersion: value.configVersion, mode: value.mode, definition: definition as CustomProviderDefinition,
      key: { action: 'replace', apiKey: apiKey(key.apiKey) } }
  }
  if ((key.action === 'keep' || key.action === 'clear') && Object.keys(key).length === 1) {
    return { configVersion: value.configVersion, mode: value.mode, definition: definition as CustomProviderDefinition, key: { action: key.action } }
  }
  throw invalid('请选择保留、替换或清除 Key。')
}

export class ModelSettings {
  private pending: Promise<unknown> = Promise.resolve()
  private notificationTimer?: ReturnType<typeof setTimeout>
  private lastView?: string
  private migration: 'check' | 'pending' | 'complete' | 'disabled' = 'disabled'

  constructor(readonly registry: ModelRegistry, private readonly credentials: Credentials,
    private readonly onChanged: () => void, private readonly readDefault: () => ModelSelection | undefined = () => undefined,
    private readonly beginBuiltinWrite?: (provider: string) => () => void) {}

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const run = this.pending.then(operation)
    this.pending = run.catch(() => undefined)
    return run
  }

  private async readView(): Promise<ModelDiscovery> {
    const discovery = await discoverModels(this.registry)
    const { native, config } = this.registry.snapshot
    const reserved = new Set(discovery.reservedProviderIds)
    const credentials = await this.credentials.list().catch(() => {
      discovery.credentialFileError = 'unreadable'
      return []
    })
    await Promise.all(credentials.map(async ({ providerId }) => {
      if (native.has(providerId) || Object.hasOwn(config.providers, providerId)) return
      const stored = await this.credentials.readStored(providerId).catch(() => undefined)
      if (stored && (stored.type !== 'api_key' || !stored.endpoint)) reserved.add(providerId)
    }))
    discovery.reservedProviderIds = [...reserved].sort()
    const saved = this.readDefault()
    if (saved && isAvailableModelSelection(saved, discovery.models)) discovery.defaultSelection = saved
    return discovery
  }

  initialize(legacy?: boolean) {
    this.migration = legacy === undefined ? 'check' : legacy ? 'pending' : 'disabled'
    return this.serialize(() => this.reload())
  }

  private readonly migrateBeforePublish = async (config: ModelsConfig) => {
    try {
      if (this.migration === 'check') {
        const qwen = !Object.hasOwn(config.providers, 'qwen') && await this.credentials.readStored('qwen')
        this.migration = qwen && !(qwen.type === 'api_key' && qwen.endpoint) ? 'pending' : 'complete'
      }
      if (this.migration === 'pending') {
        const custom = Object.keys(config.providers).filter(id => !this.registry.snapshot.native.has(id))
        await this.credentials.migrateLegacyProviders(custom)
        this.migration = 'complete'
      }
    } catch {
      // Keep migration pending so a repaired credential file can be handled on reload.
    }
  }

  private reload() { return this.registry.reload(this.migrateBeforePublish) }

  view() {
    return this.serialize(async () => {
      await this.reload()
      return this.readView()
    })
  }

  private async publish(force = false) {
    const discovery = await this.readView()
    const fingerprint = JSON.stringify(discovery)
    if (force || fingerprint !== this.lastView) {
      this.lastView = fingerprint
      this.onChanged()
    }
    return discovery
  }

  private async refresh(provider: string) {
    await this.registry.refreshProvider(provider, AbortSignal.timeout(10_000), this.migrateBeforePublish)
  }

  refreshAndPublish(provider: string) {
    return this.serialize(async () => {
      await this.refresh(provider)
      await this.publish(true)
    })
  }

  async start(onAuthChanged: () => void) {
    const reload = () => {
      clearTimeout(this.notificationTimer)
      this.notificationTimer = setTimeout(() => {
        void this.serialize(async () => {
          await this.reload()
          await this.publish()
          if (await this.registry.refreshChangedProviders(AbortSignal.timeout(10_000), this.migrateBeforePublish)) await this.publish()
        }).catch(() => undefined)
      }, 100)
      this.notificationTimer.unref()
    }
    const stopAuth = this.credentials.watch(() => { reload(); onAuthChanged() })
    const stopConfig = watchFileChanges(this.registry.filename, reload)
    const stop = () => { stopAuth(); stopConfig(); clearTimeout(this.notificationTimer) }
    try {
      await this.serialize(async () => {
        await this.reload()
        this.lastView = JSON.stringify(await this.readView())
      })
    } catch (error) {
      stop()
      throw error
    }
    return stop
  }

  changeBuiltin(id: string, input?: { apiKey: string; replaceOAuth?: boolean }): Promise<ModelDiscovery> {
    return this.serialize(async () => {
      const { native, models } = this.registry.snapshot
      const provider = models.getProvider(id)
      if (!native.has(id) || !provider) throw new ModelsConfigError('找不到内置提供方。', 'not_found')
      const release = this.beginBuiltinWrite?.(id)
      try {
        if (input === undefined) await this.credentials.delete(id)
        else {
          if (!provider.auth.apiKey?.login) throw invalid('此提供方不支持保存 API Key。')
          await this.credentials.saveApiKey(id, apiKey(input.apiKey), undefined, { replaceOAuth: input.replaceOAuth })
        }
      } finally {
        release?.()
      }
      await this.refresh(id)
      return this.publish(true)
    })
  }

  saveCustom(id: string, body: unknown): Promise<ModelDiscovery> {
    return this.serialize(async () => {
      if (!isModelProviderId(id)) throw invalid('提供方编号无效。')
      const { mode, configVersion, definition, key } = customSave(body)
      const endpoint = validateEndpoint(definition)
      try {
        await this.reload()
        await this.registry.updateConfig({ providerId: id, configVersion, definition }, {
          beforeWrite: async config => {
            const existing = Object.hasOwn(config.providers, id) ? config.providers[id] : undefined
            if (Boolean(existing) !== (mode === 'edit')) throw changed()
            const previous = await this.credentials.readStored(id)
            if (previous?.type === 'oauth' || previous && !existing && !credentialEndpointsMatch(endpoint, previous.endpoint)) {
              throw credentialIdTaken()
            }
            let next: StoredCredential | undefined
            if (key.action === 'replace') {
              next = { type: 'api_key', key: key.apiKey, endpoint, ...(previous?.env !== undefined && { env: previous.env }) }
            } else if (key.action === 'keep' && previous) {
              if (previous.type !== 'api_key' || !previous.key) throw invalid('请替换或清除这个提供方的旧凭据。')
              const binding = previous.endpoint ?? (existing && validateEndpoint(existing))
              if (!binding) throw credentialIdTaken()
              next = { ...previous, endpoint: binding }
            }
            if (endpoint.api === 'google-generative-ai' && (next?.type !== 'api_key' || !next.key || !credentialEndpointsMatch(endpoint, next.endpoint))) {
              throw invalid('Gemini 需要为当前地址确认有效的 API Key。')
            }
            if (!await this.credentials.replaceStored(id, previous, next)) throw changed()
            return async () => {
              if (!await this.credentials.replaceStored(id, next, previous)) throw changed()
            }
          },
        })
      } catch (error) {
        await this.reload()
        await this.publish()
        throw error
      }
      return this.publish(true)
    })
  }

  deleteCustom(id: string, body: unknown): Promise<ModelDiscovery> {
    return this.serialize(async () => {
      const { configVersion } = record(body)
      if (!isModelProviderId(id) || typeof configVersion !== 'string') throw invalid('请提交有效的提供方编号及配置版本。')
      let previous: StoredCredential | undefined
      try {
        await this.reload()
        await this.registry.updateConfig({ providerId: id, configVersion, definition: null }, {
          beforeWrite: async config => {
            if (!Object.hasOwn(config.providers, id)) throw new ModelsConfigError('找不到自定义提供方。', 'not_found')
            previous = await this.credentials.readStored(id)
            if (previous?.type === 'oauth') throw credentialIdTaken()
          },
          afterWrite: async () => {
            if (!await this.credentials.replaceStored(id, previous, undefined)) throw changed()
          },
        })
      } catch (error) {
        await this.reload()
        await this.publish()
        throw error
      }
      return this.publish(true)
    })
  }

  async probe(body: unknown, signal: AbortSignal, fetcher?: typeof fetch) {
    const value = record(body)
    if (Object.keys(value).some(key => !['baseUrl', 'api', 'apiKey', 'reuseCredentialFor'].includes(key))
      || typeof value.baseUrl !== 'string' || !isEndpointApi(value.api)
      || (value.apiKey !== undefined && typeof value.apiKey !== 'string')
      || (value.reuseCredentialFor !== undefined && (!isModelProviderId(value.reuseCredentialFor) || value.apiKey !== undefined))) {
      throw invalid('请提交有效的模型探测参数。')
    }
    const draft = value as DiscoverProviderModelsRequest
    let key = draft.apiKey
    if (draft.reuseCredentialFor) {
      const endpoint = { api: draft.api, baseUrl: normalizeDiscoveryEndpoint(draft.baseUrl) }
      key = await this.serialize(async () => {
        await this.reload()
        const id = draft.reuseCredentialFor!
        const { native, config } = this.registry.snapshot
        const saved = Object.hasOwn(config.providers, id) ? config.providers[id] : undefined
        if (native.has(id) || !saved || !credentialEndpointsMatch(validateEndpoint(saved), endpoint)) throw changed()
        const stored = await this.credentials.read(id, { endpoint, signal }).catch(error => {
          if (error instanceof CredentialReconfirmationError) throw changed()
          throw error
        })
        if (stored?.type !== 'api_key' || !stored.key) throw invalid('这个地址没有可复用的 API Key。')
        return stored.key
      })
    }
    return discoverEndpointModels({ ...draft, apiKey: key, signal }, fetcher)
  }

  open(openPath: (path: string) => Promise<unknown> = path => execute(process.platform === 'darwin' ? 'open' : 'xdg-open', [path], { timeout: 5000 })) {
    return this.serialize(async () => {
      const path = resolve(this.registry.filename)
      try {
        await this.registry.ensureConfigFile()
        await openPath(path)
        return { opened: true, path }
      }
      catch { return { opened: false, path } }
    })
  }

  async close() { await this.pending }
}
