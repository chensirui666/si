import { defaultContextWindow, defaultMaxTokens, endpointApis, isEndpointApi, isModelId, isModelProviderId,
  maxModelIdLength, maxModelProviderIdLength, modelIdPattern, modelProviderIdPattern, type EndpointApi } from './selection.js'
import { createHash } from 'node:crypto'
import { validateHeaderName, validateHeaderValue } from 'node:http'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { credentialEndpointsMatch, normalizeCredentialBaseUrl, readCredentialFile, writeCredentialFile } from '@agent-learning/credentials'
import type { Api, Model, Provider } from '@earendil-works/pi-ai'
import { CompatSchemasByApi } from '@earendil-works/pi-ai/providers/compat-schema'
import { Type, type Static, type TSchema } from 'typebox'
import { Check } from 'typebox/value'

export { isEndpointApi, type EndpointApi } from './selection.js'

export const defaultModelsConfigPath = join(homedir(), '.agent-learning', 'models.json')
const text = Type.String({ minLength: 1, pattern: '\\S' })
const modelId = Type.String({ minLength: 1, maxLength: maxModelIdLength, pattern: modelIdPattern.source })
const capacity = Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })
const headers = Type.Record(Type.String(), Type.String())
const compat = Type.Record(Type.String(), Type.Unknown())
const optional = Type.Optional
const cost = {
  input: Type.Number({ minimum: 0 }), output: Type.Number({ minimum: 0 }),
  cacheRead: Type.Number({ minimum: 0 }), cacheWrite: Type.Number({ minimum: 0 }),
}
const thinkingLevel = Type.Union([text, Type.Null()])
const modelFields = {
  name: optional(text),
  contextWindow: optional(capacity),
  maxTokens: optional(capacity),
  input: optional(Type.Union([Type.Tuple([Type.Literal('text')]), Type.Tuple([Type.Literal('text'), Type.Literal('image')])])),
  reasoning: optional(Type.Boolean()),
  thinkingLevelMap: optional(Type.Object({
    off: optional(thinkingLevel), minimal: optional(thinkingLevel), low: optional(thinkingLevel),
    medium: optional(thinkingLevel), high: optional(thinkingLevel), xhigh: optional(thinkingLevel), max: optional(thinkingLevel),
  }, { additionalProperties: false })),
  cost: optional(Type.Partial(Type.Object(cost, { additionalProperties: false }))),
  headers: optional(headers),
  compat: optional(compat),
}
const modelDefinition = Type.Object({
  id: modelId, baseUrl: optional(text), api: optional(text), ...modelFields,
}, { additionalProperties: false })
const providerDefinition = Type.Object({
  name: optional(text), baseUrl: optional(text), api: optional(text),
  headers: optional(headers), compat: optional(compat),
  models: optional(Type.Array(modelDefinition)),
  modelOverrides: optional(Type.Record(Type.String(), Type.Object(modelFields, { additionalProperties: false }))),
}, { additionalProperties: false })
const modelsConfig = Type.Object({ providers: Type.Record(Type.String({
  maxLength: maxModelProviderIdLength, pattern: modelProviderIdPattern.source,
}), providerDefinition) }, { additionalProperties: false })

export type ModelsConfig = Static<typeof modelsConfig>
export type ProviderConfig = Static<typeof providerDefinition>
type ModelFields = Static<typeof modelDefinition>
export type EditableModel = Pick<ModelFields, 'id' | 'name' | 'contextWindow' | 'maxTokens'>
export type CustomProviderDefinition = { name?: string; baseUrl: string; api: EndpointApi; models: EditableModel[] }
export type ModelConfigUpdate = { providerId: string; configVersion: string; definition: CustomProviderDefinition | null }

export class ModelsConfigError extends Error {
  constructor(message: string, readonly code: 'conflict' | 'invalid' | 'corrupted' | 'not_found' | 'reserved' = 'invalid') {
    super(message)
  }
}

export function validateEndpointHeaders(values: Record<string, string>): void {
  for (const [name, value] of Object.entries(values)) {
    try {
      validateHeaderName(name)
      validateHeaderValue(name, value)
    } catch {
      throw new Error('Invalid endpoint request headers.')
    }
  }
}

function mergeHeaders(...sources: (Record<string, string> | undefined)[]): Record<string, string> {
  return Object.fromEntries(sources.flatMap(source => Object.entries(source ?? {}).map(([name, value]) => [name.toLowerCase(), value])))
}

export async function resolveEndpointHeaders(headers: Record<string, string>, env: (name: string) => string | undefined | Promise<string | undefined>) {
  const values = await Promise.all(Object.entries(headers).map(async ([name, raw]) => {
    const reference = /^\$\{([a-z_][a-z0-9_]*)\}$/i.exec(raw)
    const value = reference ? await env(reference[1]) : raw
    if (value === undefined) throw new Error('A configured model header environment variable is missing.')
    return [name, value]
  }))
  const resolved: Record<string, string> = Object.fromEntries(values)
  validateEndpointHeaders(resolved)
  return resolved
}

function checkCompat(api: Api, value?: Record<string, unknown>): void {
  if (value === undefined) return
  const schema = Object.hasOwn(CompatSchemasByApi, api) && CompatSchemasByApi[api as keyof typeof CompatSchemasByApi]
  if (!schema || !Check({ ...schema, additionalProperties: false } as TSchema, value)) {
    throw new ModelsConfigError('models.json has invalid compatibility settings for a model protocol.')
  }
}

function mergeCompat(...sources: Model<Api>['compat'][]): Model<Api>['compat'] {
  if (sources.every(value => value === undefined)) return undefined
  const result: Record<string, unknown> = {}
  for (const source of sources) {
    for (const [field, value] of Object.entries(source ?? {})) {
      const previous = result[field]
      result[field] = previous && typeof previous === 'object' && !Array.isArray(previous)
        && value && typeof value === 'object' && !Array.isArray(value) ? { ...previous, ...value } : value
    }
  }
  return result
}

function patchModel(model: Model<Api>, fields?: Omit<ModelFields, 'id' | 'api' | 'baseUrl'>): Model<Api> {
  if (!fields) return model
  const { headers: _headers, cost, compat, thinkingLevelMap, ...patch } = fields
  checkCompat(model.api, compat)
  return {
    ...model, ...patch,
    ...(cost && { cost: { ...model.cost, ...cost } }),
    ...(thinkingLevelMap && { thinkingLevelMap: { ...model.thinkingLevelMap, ...thinkingLevelMap } }),
    compat: mergeCompat(model.compat, compat),
  }
}

function inheritedRoute(models: readonly Model<Api>[], api?: Api) {
  const candidates = models.filter(model => api === undefined || model.api === api)
  const first = candidates[0]
  return first && candidates.every(model => credentialEndpointsMatch(model, first)) ? first : undefined
}

export function composeConfiguredModels(providerId: string, native: readonly Model<Api>[], config: ProviderConfig): Model<Api>[] {
  const baseUrl = config.baseUrl === undefined ? undefined : normalizeCredentialBaseUrl(config.baseUrl)
  const applyProvider = (model: Model<Api>) => {
    const api = config.api ?? model.api
    checkCompat(api, config.compat)
    return {
      ...model, api, baseUrl: baseUrl ?? model.baseUrl,
      compat: mergeCompat(api === model.api ? model.compat : undefined, config.compat),
    }
  }
  const merged = new Map<string, Model<Api>>(native.map(model => [model.id, applyProvider(model)]))
  for (const { id, baseUrl: modelUrl, api: modelApi, ...fields } of config.models ?? []) {
    const existing = merged.get(id)
    const api = modelApi ?? config.api ?? existing?.api
    const route = existing?.api === api && existing ? existing : inheritedRoute(native, api)
    const effectiveApi = api ?? route?.api
    const effectiveUrl = modelUrl === undefined ? baseUrl ?? route?.baseUrl : normalizeCredentialBaseUrl(modelUrl)
    if (!effectiveApi || !effectiveUrl) throw new ModelsConfigError('A new model needs an unambiguous address and protocol.')
    checkCompat(effectiveApi, config.compat)
    const defaults: Model<Api> = {
      provider: providerId, id, name: id, api: effectiveApi, baseUrl: effectiveUrl,
      input: ['text', 'image'], reasoning: false,
      contextWindow: defaultContextWindow, maxTokens: defaultMaxTokens,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }
    const model = {
      ...defaults, ...existing, api: effectiveApi, baseUrl: effectiveUrl,
      compat: mergeCompat(existing?.api === effectiveApi ? existing?.compat : undefined, config.compat),
    }
    merged.set(id, patchModel(model, fields))
  }
  for (const [id, override] of Object.entries(config.modelOverrides ?? {})) {
    const model = merged.get(id)
    if (!model) throw new ModelsConfigError('A model override refers to a model that does not exist.')
    merged.set(id, patchModel(model, override))
  }
  const configured = new Set([...(config.models ?? []).map(model => model.id), ...Object.keys(config.modelOverrides ?? {})])
  for (const id of configured) {
    const model = merged.get(id)!
    if (model.maxTokens > model.contextWindow) throw new ModelsConfigError('Model output capacity must fit within its context window.')
  }
  return [...merged.values()]
}

export function validateProviderConfig(id: string, definition: ProviderConfig, native: Provider | undefined): void {
  if (!isModelProviderId(id)) throw new ModelsConfigError('Invalid model provider ID.')
  if (!native && (!definition.baseUrl || !definition.api || !isEndpointApi(definition.api) || !definition.models?.length)) {
    throw new ModelsConfigError('Custom providers need an address, a supported protocol, and at least one model.')
  }
  if (definition.baseUrl !== undefined) normalizeCredentialBaseUrl(definition.baseUrl)
  validateEndpointHeaders(definition.headers ?? {})
  for (const model of definition.models ?? []) {
    if (!isModelId(model.id)) throw new ModelsConfigError('Invalid model ID.')
    if (!native && (model.api && model.api !== definition.api || model.baseUrl
      && normalizeCredentialBaseUrl(model.baseUrl) !== normalizeCredentialBaseUrl(definition.baseUrl!))) {
      throw new ModelsConfigError('Custom models must use their provider address and protocol.')
    }
    validateEndpointHeaders(model.headers ?? {})
  }
  for (const model of Object.values(definition.modelOverrides ?? {})) validateEndpointHeaders(model.headers ?? {})
}

export function configuredHeaders(config: ProviderConfig, modelId: string) {
  return mergeHeaders(config.headers, ...config.models?.filter(model => model.id === modelId).map(model => model.headers) ?? [],
    Object.hasOwn(config.modelOverrides ?? {}, modelId) ? config.modelOverrides?.[modelId]?.headers : undefined)
}

function editableModel(model: ModelFields): EditableModel {
  const { id, name, contextWindow, maxTokens } = model
  return { id, ...(name !== undefined && { name }), ...(contextWindow !== undefined && { contextWindow }), ...(maxTokens !== undefined && { maxTokens }) }
}

const editableProvider = Type.Object({
  name: optional(text), baseUrl: text, api: Type.Union(endpointApis.map(api => Type.Literal(api))),
  models: Type.Array(Type.Object({
    id: modelId, name: optional(text), contextWindow: optional(capacity), maxTokens: optional(capacity),
  }, { additionalProperties: false }), { minItems: 1 }),
}, { additionalProperties: false })

export function editableDefinition(definition: ProviderConfig): CustomProviderDefinition {
  return {
    ...(definition.name && { name: definition.name }), baseUrl: normalizeCredentialBaseUrl(definition.baseUrl!),
    api: definition.api as EndpointApi,
    models: [...new Map(definition.models?.map(model => [model.id, editableModel(model)])).values()],
  }
}

export async function readModelsConfig(filename: string): Promise<{ config: ModelsConfig; configVersion: string; contents?: string }> {
  const contents = await readCredentialFile(filename, { ownerOnly: false })
  const configVersion = contents === undefined ? 'missing' : createHash('sha256').update(contents).digest('hex')
  let config: unknown
  try {
    config = contents === undefined ? { providers: {} } : JSON.parse(contents.replace(/^\uFEFF/, ''))
  } catch {
    throw new ModelsConfigError('models.json contains invalid JSON. Repair it before saving.', 'corrupted')
  }
  if (!Check(modelsConfig, config)) throw new ModelsConfigError('models.json has invalid fields. Repair it before saving.', 'corrupted')
  return { config, configVersion, contents }
}

export function editModelsConfig(config: ModelsConfig, { providerId, definition }: ModelConfigUpdate): ModelsConfig {
  if (!isModelProviderId(providerId)) throw new ModelsConfigError('Invalid model provider ID.')
  const providers = { ...config.providers }
  if (definition === null) {
    delete providers[providerId]
    return { providers }
  }
  if (!Check(editableProvider, definition)) throw new ModelsConfigError('Invalid model provider definition.')
  const previous = Object.hasOwn(providers, providerId) ? providers[providerId] : undefined
  const oldModels = new Map(previous?.models?.map(model => [model.id, model]))
  const modelOverrides = previous?.modelOverrides && Object.fromEntries(Object.entries(previous.modelOverrides)
    .filter(([id]) => definition.models.some(model => model.id === id)))
  providers[providerId] = {
    ...previous, name: definition.name, baseUrl: definition.baseUrl, api: definition.api,
    models: definition.models.map(model => {
      const old = oldModels.get(model.id)
      const { name: _name, contextWindow: _context, maxTokens: _output, ...fileFields } = old ?? {}
      return { ...fileFields, ...editableModel(model) }
    }),
    ...(modelOverrides && { modelOverrides }),
  }
  return { providers }
}

export async function writeModelsConfig(filename: string, config: ModelsConfig) {
  // Omitted form values must be absent from the validated file too.
  const contents = `${JSON.stringify(config, null, 2)}\n`
  if (!Check(modelsConfig, JSON.parse(contents))) throw new ModelsConfigError('Invalid model provider definition.')
  await writeCredentialFile(filename, contents)
  return createHash('sha256').update(contents).digest('hex')
}
