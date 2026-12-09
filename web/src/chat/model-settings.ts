import type { ModelDiscovery, ModelSelection } from '@agent-learning/model'
import { findAvailableModel, isLegacyModelSelection, normalizeCredentialBaseUrl } from '@agent-learning/model/selection'

export function normalizeModelEndpoint(value: string): string | undefined {
  try { return normalizeCredentialBaseUrl(value) } catch { return undefined }
}

export function legacyModelSelection(selection?: ModelSelection): boolean {
  return !!selection && isLegacyModelSelection(selection)
}

export function availableModel(discovery: ModelDiscovery | null, selection?: ModelSelection) {
  return discovery && findAvailableModel(discovery.models, selection) || undefined
}
