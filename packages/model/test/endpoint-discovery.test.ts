import { afterEach, expect, it, vi } from 'vitest'
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici'
import { discoverEndpointModels } from '../src/index.js'

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it.each([
  ['openai-completions', '/gw/v1/models', 'authorization', 'Bearer sample-key'],
  ['openai-responses', '/gw/v1/models', 'authorization', 'Bearer sample-key'],
  ['anthropic-messages', '/gw/v1/models', 'x-api-key', 'sample-key'],
  ['google-generative-ai', '/gw/v1/models', 'x-goog-api-key', 'sample-key'],
] as const)('probes %s with validated URL and authentication, and de-duplicates model IDs', async (api, path, header, value) => {
  const result = await discoverEndpointModels({ baseUrl: 'http://127.0.0.1:9999/gw/v1/', api, apiKey: 'sample-key' }, async (input, init) => {
    const headers = new Headers(init?.headers)
    expect(new URL(String(input)).pathname).toBe(path)
    expect(init?.redirect).toBe('manual')
    expect(headers.get(header)).toBe(value)
    if (api === 'anthropic-messages') expect(headers.get('anthropic-version')).toBe('2023-06-01')
    return Response.json(api === 'google-generative-ai' ? { models: [
      { name: 'models/gem', displayName: 'Gem', inputTokenLimit: 25, outputTokenLimit: 20, supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gem' }, { name: 'models/embed', supportedGenerationMethods: ['embedContent'] },
      { name: 'models/' + 'x'.repeat(513) }, { name: 'models/bad\nmodel' },
    ] } : { data: [
      { id: 'vendor/model:latest', display_name: 'Vendor', context_window: 25, max_tokens: 20 },
      { id: 'vendor/model:latest' }, { id: '   ' }, { id: 'x'.repeat(513) }, { id: 'bad\nmodel' }, null,
    ] })
  })
  expect(result).toEqual([api === 'google-generative-ai'
    ? { id: 'gem', name: 'Gem', contextWindow: 25, maxTokens: 20 }
    : { id: 'vendor/model:latest', name: 'Vendor', contextWindow: 25, maxTokens: 20 }])
})

it('14, 16: omits empty authentication, rejects invalid inputs, and returns a sanitized manual-entry error', async () => {
  const base = { api: 'anthropic-messages' as const, baseUrl: 'http://localhost/gateway' }
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe('/gateway/v1/models')
    expect(new Headers(init?.headers).get('x-api-key')).toBeNull()
    expect(new Headers(init?.headers).get('authorization')).toBeNull()
    return new Response('do-not-print', { status: 404 })
  })
  await expect(discoverEndpointModels({ ...base, apiKey: '' }, fetcher)).rejects.toMatchObject({ code: 'discovery_http_error', upstreamStatus: 404 })
  await expect(discoverEndpointModels({ ...base, api: 'google-generative-ai' }, fetcher)).rejects.toMatchObject({ code: 'discovery_key_required' })
  for (const baseUrl of ['file:///tmp/secret', 'ftp://model.test', 'https://secret:private@model.test', 'https://host.test#fragment']) {
    await expect(discoverEndpointModels({ ...base, baseUrl }, fetcher)).rejects.toMatchObject({ code: 'discovery_invalid_url' })
  }
  await expect(discoverEndpointModels({ ...base, headers: { 'bad header': 'value' } }, fetcher)).rejects.toThrow(/headers/)
  await expect(discoverEndpointModels({ ...base, apiKey: 'bad\nkey' }, fetcher)).rejects.toThrow(/headers/)
  expect(fetcher).toHaveBeenCalledTimes(1)
  await expect(discoverEndpointModels(base, async () => { throw new Error('private-key DNS detail') }))
    .rejects.toMatchObject({ code: 'discovery_network_error', message: 'Unable to reach the model list.' })
  await expect(discoverEndpointModels(base, async () => new Response('<html>not JSON</html>')))
    .rejects.toMatchObject({ code: 'discovery_invalid_response' })
})

it('reports redirects without following them or sending credentials to the target', async () => {
  const previous = getGlobalDispatcher()
  const dispatcher = new MockAgent({ enableCallHistory: true })
  dispatcher.disableNetConnect()
  setGlobalDispatcher(dispatcher)
  dispatcher.get('http://source.test').intercept({ path: '/models', headers: { authorization: 'Bearer local-key' } })
    .reply(302, '', { headers: { location: 'http://private-target.test/models' } })
  try {
    await expect(discoverEndpointModels({ baseUrl: 'http://source.test', api: 'openai-completions', apiKey: 'local-key' }))
      .rejects.toMatchObject({ code: 'discovery_redirect' })
    expect(dispatcher.getCallHistory()?.calls()).toHaveLength(1)
  } finally {
    setGlobalDispatcher(previous)
    await dispatcher.close()
  }
})

it('16: bounds declared and streamed bodies and cancels the reader on overflow', async () => {
  const request = { baseUrl: 'http://localhost/v1', api: 'openai-completions' as const }
  const cancel = vi.fn()
  const oversized = (size: number, headers?: Record<string, string>) => new Response(new ReadableStream({
    start: controller => controller.enqueue(new Uint8Array(size)), cancel,
  }), { headers })
  await expect(discoverEndpointModels(request, async () => oversized(1, { 'content-length': String(4 * 1024 * 1024 + 1) })))
    .rejects.toMatchObject({ code: 'discovery_too_large' })
  await expect(discoverEndpointModels(request, async () => oversized(4 * 1024 * 1024 + 1))).rejects.toMatchObject({ code: 'discovery_too_large' })
  expect(cancel).toHaveBeenCalledTimes(2)
})

it.each([true, false])('16: cancels when the whole discovery deadline expires or the caller stops it (timeout=%s)', async timedOut => {
  vi.useFakeTimers()
  const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms => {
    const deadline = new AbortController()
    setTimeout(() => deadline.abort(new DOMException('deadline', 'TimeoutError')), ms)
    return deadline.signal
  })
  const controller = new AbortController()
  const started = Promise.withResolvers<void>()
  const cancel = vi.fn()
  const running = discoverEndpointModels({ baseUrl: 'http://localhost', api: 'openai-completions', signal: controller.signal },
    async () => new Response(new ReadableStream({ pull: () => { started.resolve() }, cancel })))
  const result = timedOut ? expect(running).rejects.toMatchObject({ code: 'discovery_timeout' }) : expect(running).rejects.toThrow(/aborted/)
  await started.promise
  if (timedOut) await vi.advanceTimersByTimeAsync(10_000)
  else controller.abort()
  await result
  expect(timeout).toHaveBeenCalledWith(10_000)
  expect(cancel).toHaveBeenCalledTimes(1)
})
