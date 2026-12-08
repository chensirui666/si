import type { AssistantMessage, ModelFailureKind } from '@agent-learning/model'

const modelFailureText: Partial<Record<ModelFailureKind, string>> = {
  connection: 'Could not connect to the model service.',
  'connection-reset': 'The model service connection closed unexpectedly.',
  'stream-read': 'Could not read the model response.',
  'stream-ended': 'The model response ended before completion.',
  timeout: 'The model request timed out.',
  'temporary-rate-limit': 'The model service temporarily rate-limited the request.',
  'rate-limit': 'The model service rate-limited the request.',
  internal: 'The model service reported an internal error.',
  'bad-gateway': 'The model service returned a bad gateway error.',
  unavailable: 'The model service is temporarily unavailable.',
  'gateway-timeout': 'The model service gateway timed out.',
  overloaded: 'The model service is overloaded.',
  capacity: 'The model has no serving capacity.',
  balance: 'The model account has insufficient balance.',
  quota: 'The model account quota was exceeded.',
  authentication: 'Model authentication failed. Check the API key.',
  permission: 'The current credentials cannot access this model.',
  'invalid-request': 'The model service rejected the request.',
  configuration: 'Check the model configuration.',
  'context-capacity': 'The input exceeds the model context limit.',
}

export function subagentFailureText(message: AssistantMessage): string {
  if (message.stopReason === 'aborted') return 'The subtask was cancelled.'
  if (message.errorCode === 'context_overflow') return 'The input exceeds the model context limit.'
  const failure = message.failure
  if (failure?.kind === 'http-error' && failure.status !== undefined) return `The model request failed (HTTP ${failure.status}).`
  return (failure && modelFailureText[failure.kind]) ?? 'The subtask failed.'
}
