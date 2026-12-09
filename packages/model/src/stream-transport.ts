import { randomUUID } from 'node:crypto'
import { getOpenAICodexWebSocketDebugStats, resetOpenAICodexWebSocketDebugStats } from '@earendil-works/pi-ai/api/openai-codex-responses'
import { cleanupSessionResources } from '@earendil-works/pi-ai/session-resources'
import type { Api, SimpleStreamOptions } from '@earendil-works/pi-ai'
import { observeModelFetch, retryDeadline } from './model-failure.js'
import type { trackModelRequests } from './request-metrics.js'
import type { ModelStreamOptions } from './types.js'

export function observeStreamTransport(transport: Parameters<typeof observeModelFetch>[1], api: Api, fetcher: typeof fetch | undefined,
  requests: ReturnType<typeof trackModelRequests>, signal: AbortSignal, options?: ModelStreamOptions) {
  const bedrock = api === 'bedrock-converse-stream'
  const codex = api === 'openai-codex-responses'
  const nonFetch = bedrock || codex
  // Pi's counter is available only for session-scoped WebSocket sends.
  const temporaryCodexSession = codex && !options?.sessionId && options?.cacheRetention !== 'none' ? randomUUID() : undefined
  const sessionId = options?.sessionId ?? temporaryCodexSession
  const codexRequests = () => codex && sessionId ? getOpenAICodexWebSocketDebugStats(sessionId)?.requests ?? 0 : 0
  let observedWebSocketRequests = codexRequests()
  let dispatchNonFetch = requests.dispatch
  const recordWebSocketAttempts = (ending: boolean) => {
    const sent = codexRequests()
    while (observedWebSocketRequests < sent) {
      observedWebSocketRequests++
      dispatchNonFetch()
      transport.sent = true
      if (ending || observedWebSocketRequests < sent) {
        requests.transportEnded()
        requests.settle('error')
        transport.sent = undefined
      }
    }
  }
  if (codex) transport.onDispatch = () => {
    recordWebSocketAttempts(true)
    requests.dispatch()
  }
  const markNonFetchDispatch = () => {
    signal.throwIfAborted()
    recordWebSocketAttempts(false)
    if (transport.sent) return
    dispatchNonFetch()
    transport.sent = true
  }
  const streamOptions: SimpleStreamOptions = {
    ...(!bedrock && { fetch: observeModelFetch(fetcher, transport, true, options?.onProviderResponse) }),
    ...(nonFetch && {
      onPayload: () => {
        if (bedrock) markNonFetchDispatch()
        // Codex builds one payload for both transports. A WebSocket event can confirm this start.
        else dispatchNonFetch = requests.prepareDispatch()
      },
      onResponse: async ({ status, headers }) => {
        if (transport.responded && !bedrock) return
        markNonFetchDispatch()
        transport.responded = true
        transport.status = status
        transport.retryAt = retryDeadline(new Headers(headers).get('retry-after'), Date.now())
        requests.transportEnded()
        await options?.onProviderResponse?.({ status, headers })
      },
    }),
    sessionId, cacheRetention: options?.cacheRetention,
    ...(codex && options?.cacheRetention === 'none' && { transport: 'sse' as const }),
  }
  return {
    streamOptions,
    observeNonFetch(output = false) {
      if (!nonFetch) return
      markNonFetchDispatch()
      if (output) requests.firstOutput(Date.now())
    },
    recordWebSocketAttempts,
    close() {
      if (!temporaryCodexSession) return
      cleanupSessionResources(temporaryCodexSession)
      resetOpenAICodexWebSocketDebugStats(temporaryCodexSession)
    },
  }
}
