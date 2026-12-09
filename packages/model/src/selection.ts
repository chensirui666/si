import type { ModelInfo, ModelSelection } from './types.js'
export { normalizeCredentialBaseUrl } from '@agent-learning/credentials/endpoint'

export const maxModelProviderIdLength = 128
export const modelProviderIdPattern = /^[a-z][a-z0-9-]*(?![\s\S])/

export function isModelProviderId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxModelProviderIdLength && modelProviderIdPattern.test(value)
}

export const endpointApis = ['openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'] as const
export type EndpointApi = typeof endpointApis[number]
export const isEndpointApi = (api: unknown): api is EndpointApi => endpointApis.some(candidate => candidate === api)
export const defaultContextWindow = 128_000
export const defaultMaxTokens = 16_384

const endpointDiscoveryErrorCodes = ['discovery_timeout', 'discovery_too_large', 'discovery_redirect', 'discovery_http_error',
  'discovery_network_error', 'discovery_invalid_response', 'discovery_invalid_url', 'discovery_key_required', 'discovery_invalid_headers'] as const
export type EndpointDiscoveryErrorCode = typeof endpointDiscoveryErrorCodes[number]
export function isEndpointDiscoveryErrorCode(value: unknown): value is EndpointDiscoveryErrorCode {
  return endpointDiscoveryErrorCodes.some(code => code === value)
}

const modelInteractionErrorCodes = ['model_selection_invalid', 'model_reselection_required', 'model_image_unsupported'] as const
export type ModelInteractionErrorCode = typeof modelInteractionErrorCodes[number]
export function isModelInteractionErrorCode(value: unknown): value is ModelInteractionErrorCode {
  return modelInteractionErrorCodes.some(code => code === value)
}

const maxModelIdLength = 512
export const modelIdPattern = /^(?=.*\S)[^\x00-\x1f\x7f]+(?![\s\S])/u

export function isModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= maxModelIdLength && modelIdPattern.test(value)
}
export { maxModelIdLength }

export function isLegacyModelSelection(selection: ModelSelection): boolean {
  return selection.directoryVersion !== 1 && (selection.provider === 'qwen' || selection.provider === 'zai')
}

export function findAvailableModel(models: readonly ModelInfo[], selection?: ModelSelection): ModelInfo | undefined {
  if (!selection || isLegacyModelSelection(selection)) return undefined
  return models.find(model => model.provider === selection.provider && model.id === selection.modelId
    && (model.reasoningEfforts ? model.reasoningEfforts.some(level => level === selection.reasoningEffort) : selection.reasoningEffort === undefined))
}

export function isAvailableModelSelection(selection: ModelSelection, models: readonly ModelInfo[]): boolean {
  return !!findAvailableModel(models, selection)
}
