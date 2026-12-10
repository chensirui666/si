import { addAbortListener } from 'node:events'
import { normalizeCredentialBaseUrl } from '@agent-learning/credentials'
import { record } from './model-failure.js'
import { isModelId, type EndpointDiscoveryErrorCode } from './selection.js'
import { isEndpointApi, resolveEndpointHeaders, validateEndpointHeaders, type EndpointApi } from './models-config.js'

const maxBytes = 4 * 1024 * 1024
export class EndpointDiscoveryError extends Error {
  constructor(readonly code: EndpointDiscoveryErrorCode, message: string, readonly upstreamStatus?: number) { super(message) }
}

export function normalizeDiscoveryEndpoint(value: string): string {
  try { return normalizeCredentialBaseUrl(value) }
  catch { throw new EndpointDiscoveryError('discovery_invalid_url', 'Use an HTTP(S) endpoint without credentials, a query, or a fragment.') }
}

export type EndpointDiscoveryRequest = {
  baseUrl: string
  api: EndpointApi
  apiKey?: string
  headers?: Record<string, string>
  signal?: AbortSignal
}

export type EndpointModel = { id: string; name: string; contextWindow?: number; maxTokens?: number }

function label(...values: unknown[]): string | undefined {
  return values.find((value): value is string => typeof value === 'string' && Boolean(value.trim()))
}

function capacity(...values: unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0)
}

function parseListing(value: unknown, gemini: boolean): EndpointModel[] {
  const { data, models } = record(value)
  let entries: [string | undefined, unknown][]
  if (gemini && Array.isArray(models)) entries = models.map(model => [undefined, model])
  else if (!gemini && Array.isArray(data)) entries = data.map(model => [undefined, model])
  else if (!gemini && models && typeof models === 'object' && !Array.isArray(models)) entries = Object.entries(models)
  else throw new EndpointDiscoveryError('discovery_invalid_response', 'Endpoint did not return a model list.')
  const found = new Map<string, EndpointModel>()
  for (const [key, raw] of entries) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
    const item = record(raw)
    const methods = item.supportedGenerationMethods
    if (gemini && Array.isArray(methods) && !methods.includes('generateContent')) continue
    const id = gemini ? label(item.name)?.replace(/^models\//, '') : label(key, item.id)
    if (!isModelId(id) || found.has(id)) continue
    const limits = record(item.limit)
    const contextWindow = gemini ? capacity(item.inputTokenLimit)
      : capacity(item.contextWindow, item.context_window, item.context_length, item.max_input_tokens, limits.context)
    const output = gemini ? capacity(item.outputTokenLimit)
      : capacity(item.maxTokens, item.max_tokens, item.maxOutputTokens, item.max_output_tokens, limits.output,
        record(item.top_provider).max_completion_tokens)
    const maxTokens = output && (contextWindow === undefined || output <= contextWindow) ? output : undefined
    found.set(id, {
      id, name: (gemini ? label(item.displayName) : label(item.display_name, item.displayName, item.name)) ?? id,
      ...(contextWindow !== undefined && { contextWindow }), ...(maxTokens !== undefined && { maxTokens }),
    })
  }
  return [...found.values()]
}

async function readListing(response: Response, signal: AbortSignal): Promise<unknown> {
  const tooLarge = () => new EndpointDiscoveryError('discovery_too_large', 'Endpoint model list exceeds 4 MiB.')
  if (Number(response.headers.get('content-length')) > maxBytes) {
    void response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (!response.body) throw new EndpointDiscoveryError('discovery_invalid_response', 'Endpoint returned an empty response.')
  const reader = response.body.getReader()
  const cancel = addAbortListener(signal, () => { void reader.cancel(signal.reason).catch(() => {}) })
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const { done, value } = await reader.read()
      signal.throwIfAborted()
      if (done) break
      length += value.byteLength
      if (length > maxBytes) throw tooLarge()
      chunks.push(value)
    }
  } finally {
    cancel[Symbol.dispose]()
    void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  try {
    return JSON.parse(Buffer.concat(chunks, length).toString('utf8'))
  } catch {
    throw new EndpointDiscoveryError('discovery_invalid_response', 'Endpoint did not return a JSON model list.')
  }
}

export async function discoverEndpointModels(request: EndpointDiscoveryRequest, fetcher: typeof fetch = globalThis.fetch): Promise<EndpointModel[]> {
  const { api, signal } = request
  signal?.throwIfAborted()
  if (!isEndpointApi(api)) throw new Error('Unsupported model discovery protocol.')
  const base = normalizeDiscoveryEndpoint(request.baseUrl)
  const anthropic = api === 'anthropic-messages'
  const gemini = api === 'google-generative-ai'
  const url = anthropic && !base.endsWith('/v1') ? `${base}/v1/models` : `${base}/models`
  const key = request.apiKey?.trim()
  let headers: Headers
  try {
    if (request.apiKey !== undefined) validateEndpointHeaders({ 'x-api-key': request.apiKey })
    headers = new Headers(await resolveEndpointHeaders(request.headers ?? {}, name => process.env[name]))
    headers.set('accept', 'application/json')
    if (anthropic) headers.set('anthropic-version', '2023-06-01')
    if (key) {
      const name = anthropic ? 'x-api-key' : gemini ? 'x-goog-api-key' : 'authorization'
      headers.set(name, anthropic || gemini ? key : `Bearer ${key}`)
    }
  } catch {
    throw new EndpointDiscoveryError('discovery_invalid_headers', 'Invalid endpoint request headers.')
  }
  if (gemini && !key) throw new EndpointDiscoveryError('discovery_key_required', 'Gemini model discovery requires an API Key.')

  const timeout = AbortSignal.timeout(10_000)
  const timedOut = () => new EndpointDiscoveryError('discovery_timeout', 'Endpoint model discovery timed out.')
  const combined = signal ? AbortSignal.any([timeout, signal]) : timeout
  combined.throwIfAborted()
  let response: Response
  let cancel: Disposable | undefined
  try {
    const pending = fetcher(url, { headers, redirect: 'manual', signal: combined }).then(reply => {
      if (combined.aborted) void reply.body?.cancel().catch(() => {})
      return reply
    })
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = addAbortListener(combined, () => reject(combined.reason))
    })
    response = await Promise.race([pending, cancelled])
    if (combined.aborted) {
      void response.body?.cancel().catch(() => {})
      combined.throwIfAborted()
    }
  } catch {
    signal?.throwIfAborted()
    if (timeout.aborted) throw timedOut()
    throw new EndpointDiscoveryError('discovery_network_error', 'Unable to reach the model list.')
  } finally {
    cancel?.[Symbol.dispose]()
  }
  if (!response.ok || response.type === 'opaqueredirect') {
    void response.body?.cancel().catch(() => {})
    if (response.type === 'opaqueredirect' || [301, 302, 303, 307, 308].includes(response.status)) {
      throw new EndpointDiscoveryError('discovery_redirect', 'Endpoint model list returned a redirect.')
    }
    throw new EndpointDiscoveryError('discovery_http_error', `Endpoint model list returned HTTP ${response.status}.`, response.status)
  }
  try {
    return parseListing(await readListing(response, combined), gemini)
  } catch (error) {
    signal?.throwIfAborted()
    if (timeout.aborted) throw timedOut()
    if (error instanceof EndpointDiscoveryError) throw error
    throw new EndpointDiscoveryError('discovery_network_error', 'Unable to read the endpoint model list.')
  }
}
