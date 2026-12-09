import { createHash, randomUUID } from 'node:crypto'
import { dirname, join } from 'node:path'
import {
  Credentials, CredentialReconfirmationError, credentialEndpointsMatch, readCredentialFile, writeCredentialFile, withCredentialFileLock,
} from '@agent-learning/credentials'
import type { Api, ApiStreamOptions, AuthContext, AuthResult, Credential, CredentialStore, Model, Provider, ProviderStreams, TranscriptContext } from '@earendil-works/pi-ai'
import { anthropicMessagesApi } from '@earendil-works/pi-ai/api/anthropic-messages.lazy'
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy'
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy'
import { openAIResponsesApi } from '@earendil-works/pi-ai/api/openai-responses.lazy'
import { createModels, createProvider, getSupportedThinkingLevels, hasApi, isModelType } from '@earendil-works/pi-ai/models'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import {
  composeConfiguredModels, configuredHeaders, defaultModelsConfigPath, editModelsConfig, editableDefinition,
  isEndpointApi, ModelsConfigError, readModelsConfig, resolveEndpointHeaders,
  validateProviderConfig, writeModelsConfig, type EndpointApi, type ModelConfigUpdate, type ModelsConfig, type ProviderConfig,
} from './models-config.js'
import type { ModelDiscovery, ModelInfo, ModelProviderInfo, ModelSelection } from './types.js'

const customApis: Record<EndpointApi, () => ProviderStreams> = {
  'openai-completions': openAICompletionsApi,
  'openai-responses': openAIResponsesApi,
  'anthropic-messages': anthropicMessagesApi,
  'google-generative-ai': googleGenerativeAIApi,
}
const runtimeModels = new WeakMap<ModelInfo, Model<Api>>()

export function endpointFetch(fetcher: typeof fetch = globalThis.fetch, placeholder?: string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
    if (placeholder && headers.get('authorization') === `Bearer ${placeholder}`) headers.delete('authorization')
    if (placeholder && headers.get('x-api-key') === placeholder) headers.delete('x-api-key')
    return fetcher(input, { ...init, headers, redirect: 'error' })
  }
}

function supportsChat(model: Model<Api>) { return model.input.includes('text') }

export function outputBudget(model: Pick<Model<Api>, 'maxTokens' | 'contextWindow'>) {
  return Math.min(model.maxTokens, 65_536, Math.max(1, Math.floor(model.contextWindow / 4)))
}

function info(model: Model<Api>): ModelInfo {
  const { id, name, provider, api, contextWindow } = model
  const nativeLevels = getSupportedThinkingLevels(model)
  const supported = hasApi(model, 'anthropic-messages') && model.compat?.forceAdaptiveThinking && nativeLevels.includes('low')
    ? nativeLevels.filter(level => level !== 'minimal' ||
      (model.thinkingLevelMap?.minimal ?? 'low') !== (model.thinkingLevelMap?.low ?? 'low'))
    : nativeLevels
  const enabled = supported.find(level => level === 'high') ?? supported.find(level => level !== 'off')
  const levels = hasApi(model, 'openai-completions') && model.compat?.supportsReasoningEffort === false
    ? supported.includes('off') && enabled ? ['off' as const, enabled] : []
    : supported
  const defaultReasoningEffort = levels.includes('high') && provider === 'deepseek' ? 'high'
    : levels.includes('medium') ? 'medium' : levels.find(level => level !== 'off') ?? levels[0]
  const view: ModelInfo = {
    id, name, provider, api, contextWindow, maxTokens: outputBudget(model),
    ...(model.input.includes('image') && { supportsImages: true }),
    ...(model.reasoning && levels.length > 1 && { reasoningEfforts: levels, defaultReasoningEffort }),
  }
  runtimeModels.set(view, model)
  return view
}

export { isLegacyModelSelection, isAvailableModelSelection } from './selection.js'

export function defaultSelection(model: ModelInfo): ModelSelection {
  return {
    provider: model.provider, modelId: model.id, directoryVersion: 1,
    ...(model.defaultReasoningEffort && { reasoningEffort: model.defaultReasoningEffort }),
  }
}

export function sameSelection(left: ModelSelection | undefined, right: ModelSelection | undefined): boolean {
  return left?.provider === right?.provider && left?.modelId === right?.modelId && left?.reasoningEffort === right?.reasoningEffort
}

function useNativeEndpoint(model: Pick<Model<Api>, 'id' | 'api' | 'baseUrl'>, provider: Provider): boolean {
  const models = provider.getModels()
  const exact = models.find(entry => entry.id === model.id)
  return exact ? credentialEndpointsMatch(exact, model) : models.some(entry => credentialEndpointsMatch(entry, model))
}

function attachConfig(id: string, definition: ProviderConfig, native?: Provider): Provider {
  validateProviderConfig(id, definition, native)
  const getModels = () => composeConfiguredModels(id, native?.getModels() ?? [], definition)
  const initial = getModels()
  const nativeApis = new Set(native?.getModels().map(model => model.api))
  const dispatch = new Map<Api, ProviderStreams>()
  for (const { api } of initial) {
    if (dispatch.has(api)) continue
    if (native && (nativeApis.has(api) || !nativeApis.size && !isEndpointApi(api))) dispatch.set(api, native)
    else if (isEndpointApi(api)) dispatch.set(api, customApis[api]())
    else throw new ModelsConfigError('models.json specifies an unsupported model protocol.')
  }
  if (!native) {
    const api = definition.api as EndpointApi
    const auth = (credential?: Extract<Credential, { type: 'api_key' }>): AuthResult | undefined => {
      if (!credential?.key && api === 'google-generative-ai') return undefined
      return credential?.key
        ? { auth: { apiKey: credential.key }, env: credential.env, source: 'stored credential' }
        : { auth: {}, env: credential?.env, source: 'local endpoint' }
    }
    const provider = createProvider({
      id, name: definition.name, baseUrl: initial[0].baseUrl, models: initial,
      api: dispatch.get(api)!,
      auth: {
        apiKey: {
          name: 'API key',
          check: async ({ credential }) => {
            const result = auth(credential)
            return result && { type: 'api_key', source: result.source }
          },
          resolve: async ({ credential }) => auth(credential),
        },
      },
    })
    const endpointModel = <T extends Api>(model: Model<T>): Model<T> =>
      api === 'anthropic-messages' ? { ...model, baseUrl: model.baseUrl.replace(/\/v1$/, '') } : model
    const transport = (options?: { apiKey?: string; fetch?: typeof fetch }) => {
      // These SDKs require a nonempty key to construct a request even for local endpoints.
      const placeholder = !options?.apiKey && api !== 'google-generative-ai' ? randomUUID() : undefined
      return {
        ...(placeholder && { apiKey: placeholder }),
        fetch: endpointFetch(options?.fetch, placeholder),
      }
    }
    return {
      ...provider,
      stream<T extends Api>(model: Model<T>, context: TranscriptContext, options?: ApiStreamOptions<T>) {
        return provider.stream(endpointModel(model), context, { ...options, ...transport(options) } as ApiStreamOptions<T>)
      },
      streamSimple: (model, context, options) => provider.streamSimple(endpointModel(model), context, { ...options, ...transport(options) }),
    }
  }
  const streams = (api: Api) => {
    const implementation = dispatch.get(api) ?? (native.getModels().some(model => model.api === api) ? native : undefined)
    if (!implementation) throw new Error('Model protocol is unavailable.')
    return implementation
  }
  return {
    ...native, name: definition.name ?? native.name,
    getModels,
    getAllModels: () => [...getModels(), ...(native.getAllModels?.() ?? []).filter(model => !isModelType(model, 'chat'))],
    refreshModels: native.refreshModels && (context => native.refreshModels!({ ...context, baseUrl: native.baseUrl })),
    filterModels: (models, credential) => {
      const available = native.filterModels?.(models, credential) ?? models
      return credential?.type === 'oauth' ? available.filter(model => useNativeEndpoint(model, native)) : available
    },
    stream: (model, context, options) => streams(model.api).stream(model, context, options),
    streamSimple: (model, context, options) => streams(model.api).streamSimple(model, context, options),
  }
}

type Store = Pick<Credentials, 'read' | 'list' | 'modify' | 'delete'>
type RegistryOptions = { credentials?: Store; filename?: string; authContext?: AuthContext; providers?: readonly Provider[] }

function buildSnapshot(config: ModelsConfig, configVersion: string, configError: string | undefined, nativeProviders: readonly Provider[],
  storage: Store, authContext?: AuthContext) {
  const native = new Map(nativeProviders.map(provider => [provider.id, provider]))
  const endpoint = (id: string) => {
    const item = Object.hasOwn(config.providers, id) ? config.providers[id] : undefined
    return !native.has(id) && item?.baseUrl && item.api ? { baseUrl: item.baseUrl, api: item.api } : undefined
  }
  const credentials: CredentialStore = {
    read: (id, options) => storage.read(id, { ...options, endpoint: endpoint(id) }),
    list: options => storage.list(options),
    modify: (id, fn, options) => storage.modify(id, fn, { ...options, endpoint: endpoint(id) }),
    delete: (id, options) => storage.delete(id, options),
  }
  const models = createModels({ credentials, authContext })
  for (const provider of nativeProviders) {
    if (provider.getModels().some(supportsChat) || provider.refreshModels) {
      models.setProvider(provider.id === 'openai' ? { ...provider, auth: { apiKey: provider.auth.apiKey } } : provider)
    }
  }
  for (const [id, definition] of Object.entries(config.providers)) {
    const base = models.getProvider(id)
    if (!base && native.has(id)) throw new ModelsConfigError('Configured provider does not support chat.')
    models.setProvider(attachConfig(id, definition, base))
  }

  const getAuth = models.getAuth.bind(models)
  models.getAuth = async (target, overrides) => {
    if (typeof target === 'string') return getAuth(target, overrides)
    const binding = endpoint(target.provider)
    if (binding && !credentialEndpointsMatch(binding, target)) throw new Error('Custom model endpoint changed.')
    const result = await getAuth(target, overrides)
    if (!result || !isModelType(target, 'chat')) return result
    const base = native.get(target.provider)
    if (result.source === 'OAuth' && base && !useNativeEndpoint(target, base)) {
      throw new Error('OAuth requires the native model endpoint.')
    }
    const definition = Object.hasOwn(config.providers, target.provider) ? config.providers[target.provider] : undefined
    if (!definition) return result
    const headers = await resolveEndpointHeaders(configuredHeaders(definition, target.id), name =>
      overrides?.env?.[name] ?? result.env?.[name] ?? (authContext ? authContext.env(name) : process.env[name]))
    return { ...result, auth: { ...result.auth, headers: { ...result.auth.headers, ...headers } } }
  }
  return { models, configVersion, configError, config, native, credentials }
}

type Snapshot = ReturnType<typeof buildSnapshot>

export class ModelRegistry {
  readonly filename: string
  private readonly reserved = new Set<string>()
  private readonly providers: readonly Provider[]
  private readonly builtinFallbacks = new Map<string, Provider>()
  private readonly offlineProviders = new Set<string>()
  private readonly dynamicCredentials = new Map<string, string>()
  private readonly changedDynamicProviders = new Set<string>()
  private readonly credentials: Store
  private readonly authContext?: AuthContext
  private current: Snapshot
  private pending = Promise.resolve()
  private ready?: Promise<void>

  constructor({ credentials = new Credentials(), filename, authContext, providers = builtinProviders() }: RegistryOptions = {}) {
    this.filename = filename ?? (credentials instanceof Credentials ? join(dirname(credentials.filename), 'models.json') : defaultModelsConfigPath)
    this.providers = providers
    for (const provider of providers) {
      if (!provider.refreshModels) continue
      const models = [...provider.getModels()]
      const allModels = provider.getAllModels && [...provider.getAllModels()]
      this.builtinFallbacks.set(provider.id, {
        ...provider, getModels: () => models, ...(allModels && { getAllModels: () => allModels }),
      })
    }
    this.credentials = credentials
    this.authContext = authContext
    this.current = this.build({ providers: {} }, 'missing')
  }

  get snapshot(): Readonly<Snapshot> { return this.current }
  get reservedProviderIds(): ReadonlySet<string> { return this.reserved }

  reserveProviderIds(ids: readonly string[]): void {
    for (const id of ids) this.reserved.add(id)
  }

  private checkReservedProviderId(id: string): void {
    if (this.reserved.has(id)) throw new ModelsConfigError('This provider ID is reserved for web tools or app credentials.', 'reserved')
  }

  private build(config: ModelsConfig, version: string, error?: string): Snapshot {
    for (const id of Object.keys(config.providers)) this.checkReservedProviderId(id)
    const providers = this.providers.map(provider => this.offlineProviders.has(provider.id)
      ? this.builtinFallbacks.get(provider.id) ?? provider : provider)
    return buildSnapshot(config, version, error, providers, this.credentials, this.authContext)
  }

  private enqueue(operation: () => Promise<void>): Promise<void> {
    const run = this.pending.then(operation)
    this.pending = run.catch(() => {})
    return run
  }

  initialize(): Promise<void> { return this.ready ?? this.reload() }

  reload(beforePublish?: (config: ModelsConfig) => Promise<void>): Promise<void> {
    return this.ready = this.enqueue(async () => {
      const changed = await Promise.all([...this.builtinFallbacks.keys()].map(async id => {
        const fingerprint = await this.credentials.read(id).then(
          value => createHash('sha256').update(JSON.stringify(value ?? null)).digest('hex'), () => 'unreadable',
        )
        return { id, fingerprint }
      }))
      for (const { id, fingerprint } of changed) {
        if (this.dynamicCredentials.has(id) && this.dynamicCredentials.get(id) !== fingerprint) {
          this.offlineProviders.add(id)
          this.changedDynamicProviders.add(id)
        }
        this.dynamicCredentials.set(id, fingerprint)
      }
      let next: Snapshot
      try {
        const { config, configVersion } = await readModelsConfig(this.filename)
        next = this.build(config, configVersion)
      } catch (error) {
        const message = error instanceof ModelsConfigError ? error.message : 'Unable to read or validate models.json. Check its fields and permissions.'
        next = this.build({ providers: {} }, 'invalid', message)
      }
      if (!next.configError) await beforePublish?.(next.config)
      this.current = next
    })
  }

  async refreshProvider(provider: string, signal?: AbortSignal, beforePublish?: (config: ModelsConfig) => Promise<void>): Promise<void> {
    await this.reload(beforePublish)
    const snapshot = this.current
    const target = snapshot.models.getProvider(provider)
    if (!target?.refreshModels) return
    this.changedDynamicProviders.delete(provider)
    if (!await snapshot.models.checkAuth(provider, { signal }).catch(() => undefined)) {
      this.offlineProviders.add(provider)
      await this.reload(beforePublish)
      return
    }
    const result = await snapshot.models.refresh({ providers: [provider], signal, force: true })
    if (result.aborted || result.errors.has(provider)) this.offlineProviders.add(provider)
    else this.offlineProviders.delete(provider)
    await this.reload(beforePublish)
  }

  async refreshChangedProviders(signal?: AbortSignal, beforePublish?: (config: ModelsConfig) => Promise<void>): Promise<boolean> {
    let refreshed = false
    for (const id of [...this.changedDynamicProviders]) {
      if (signal?.aborted) break
      await this.refreshProvider(id, signal, beforePublish)
      refreshed = true
    }
    return refreshed
  }

  async ensureConfigFile(): Promise<void> {
    await this.enqueue(() => withCredentialFileLock(this.filename, async () => {
      if (await readCredentialFile(this.filename, { ownerOnly: false }) === undefined) {
        await writeModelsConfig(this.filename, { providers: {} })
      }
    }))
  }

  async updateConfig(update: ModelConfigUpdate, effects?: {
    beforeWrite?(config: ModelsConfig): Promise<(() => Promise<void>) | void>
    afterWrite?(): Promise<void>
  }): Promise<void> {
    await this.enqueue(async () => {
      await withCredentialFileLock(this.filename, async () => {
        const { config, configVersion, contents } = await readModelsConfig(this.filename)
        this.build(config, configVersion)
        const conflict = () => new ModelsConfigError('模型配置已变化，请刷新后重试。', 'conflict')
        if (configVersion !== update.configVersion) throw conflict()
        this.checkReservedProviderId(update.providerId)
        if (this.providers.some(provider => provider.id === update.providerId)) throw new ModelsConfigError('Built-in providers are edited in models.json.')
        const next = editModelsConfig(config, update)
        const snapshot = this.build(next, configVersion)
        const undo = await effects?.beforeWrite?.(config)
        let version: string
        try {
          if (effects?.beforeWrite && await readCredentialFile(this.filename, { ownerOnly: false }) !== contents) throw conflict()
          version = await writeModelsConfig(this.filename, next)
        } catch (error) {
          await undo?.()
          throw error
        }
        try {
          await effects?.afterWrite?.()
        } catch (error) {
          if (!contents || (await readModelsConfig(this.filename).catch(() => undefined))?.configVersion !== version) throw conflict()
          await writeCredentialFile(this.filename, contents)
          throw error
        }
        this.current = { ...snapshot, configVersion: version }
      })
    })
    this.ready ??= Promise.resolve()
  }

  findModel(provider: string, modelId: string): ModelInfo | undefined {
    const model = this.current.models.getModel(provider, modelId)
    return model && supportsChat(model) ? info(model) : undefined
  }
}

const registries = new WeakMap<Store, ModelRegistry>()
const defaultCredentials = new Credentials()

export function registryFor(credentials: Store = defaultCredentials): ModelRegistry {
  let registry = registries.get(credentials)
  if (!registry) {
    registry = new ModelRegistry({ credentials })
    registries.set(credentials, registry)
  }
  return registry
}

export function findModel(modelId: string, provider = 'deepseek'): ModelInfo | undefined {
  return registryFor().findModel(provider, modelId)
}

export function resolveContextModel(model: ModelInfo): Model<Api> | undefined {
  return runtimeModels.get(model) ?? registryFor().snapshot.models.getModel(model.provider, model.id)
}

export function isModelProvider(id: string): boolean {
  return registryFor().snapshot.native.has(id) && Boolean(registryFor().snapshot.models.getProvider(id))
}

export function supportsModelOAuth(provider?: Provider): boolean {
  return provider?.id !== 'openai' && !!provider?.auth.oauth?.login
}

export async function discoverModels(source: ModelRegistry | Store = registryFor()): Promise<ModelDiscovery> {
  const registry = source instanceof ModelRegistry ? source : registryFor(source)
  await registry.initialize()
  const { models, native, config, configError, configVersion, credentials } = registry.snapshot
  const discoveries = await Promise.all(models.getProviders().map(async provider => {
    const id = provider.id
    const custom = !native.has(id)
    const view: ModelProviderInfo = {
      id, name: provider.name, kind: custom ? 'custom' : 'builtin',
      authMethods: [
        ...(provider.auth.apiKey?.login || custom ? ['api_key' as const] : []),
        ...(supportsModelOAuth(provider) ? ['oauth' as const] : []),
      ],
      status: { state: 'missing' },
      ...(custom && { definition: editableDefinition(config.providers[id]) }),
    }
    const [stored, auth, available] = await Promise.allSettled([
      credentials.read(id), models.checkAuth(id), models.getAvailable(id),
    ])
    if (stored.status === 'rejected' && stored.reason instanceof CredentialReconfirmationError) {
      view.status = { state: 'needs-confirmation', message: stored.reason.message }
    } else if (stored.status === 'rejected' || auth.status === 'rejected' || available.status === 'rejected') {
      view.status = { state: 'error', message: 'Unable to read or check provider credentials.' }
    } else if (auth.value) {
      view.status = { state: 'configured' }
      view.authSource = auth.value.source === 'stored credential' || auth.value.type === 'oauth' ? 'file'
        : auth.value.source === 'local endpoint' ? 'local' : 'environment'
      view.authType = auth.value.type
      return { view, models: available.value.filter(supportsChat).map(info) }
    }
    return { view, models: [] }
  }))
  const available = discoveries.flatMap(result => result.models)
  const first = available.find(model => model.provider === 'deepseek' && model.id === 'deepseek-flash') ?? available[0]
  return {
    providers: discoveries.map(result => result.view), models: available, configVersion,
    reservedProviderIds: [...registry.reservedProviderIds].sort(),
    ...(configError && { configError }), ...(first && { defaultSelection: defaultSelection(first) }),
  }
}
