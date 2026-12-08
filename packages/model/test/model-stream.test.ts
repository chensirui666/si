import { once } from 'node:events'
import { createServer, type ServerResponse } from 'node:http'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Type } from 'typebox'
import * as modelApi from '../src/index.js'
import type { ModelInfo } from '../src/index.js'
import { parseToolArguments } from '../src/tool-arguments.js'

const selected: ModelInfo = {
  id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'anthropic-messages', contextWindow: 1_000_000, maxTokens: 65_536,
}
const context = { messages: [{ role: 'user' as const, content: '  你好\n第二行  ', timestamp: 1 }] }
const credentials = { readApiKey: async () => 'test-private-key' }
const encoder = new TextEncoder()

function chunk(delta: Record<string, unknown> = {}, finish_reason: string | null = null) {
  return {
    id: 'response-1', object: 'chat.completion.chunk', created: 1, model: 'reported-model',
    choices: [{ index: 0, delta, finish_reason }],
  }
}

function response(chunks: unknown[], done = true) {
  return new Response(chunks.map((item) => `data: ${JSON.stringify(item)}\n\n`).join('') + (done ? 'data: [DONE]\n\n' : ''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function messagesStart(usage: Record<string, number> = {}) {
  return { type: 'message_start', message: { id: 'response-1', type: 'message', role: 'assistant', model: 'reported-model', content: [], usage } }
}

function messagesEnd(stop_reason = 'end_turn', usage?: Record<string, number>) {
  return [{ type: 'message_delta', delta: { stop_reason }, ...(usage && { usage }) }, { type: 'message_stop' }]
}

function blockStart(index: number, content_block: Record<string, unknown>) {
  return { type: 'content_block_start', index, content_block }
}

function blockDelta(index: number, delta: Record<string, unknown>) {
  return { type: 'content_block_delta', index, delta }
}

function blockStop(index: number) {
  return { type: 'content_block_stop', index }
}

function textFrames(text: string, index = 0) {
  return [blockStart(index, { type: 'text', text: '' }), blockDelta(index, { type: 'text_delta', text }), blockStop(index)]
}

function thinkingFrames(thinking: string, signature: string, index = 0) {
  return [blockStart(index, { type: 'thinking', thinking: '', signature: '' }), blockDelta(index, { type: 'thinking_delta', thinking }),
    blockDelta(index, { type: 'signature_delta', signature }), blockStop(index)]
}

function toolStart(index: number, id: string, name: string, input: Record<string, unknown> = {}) {
  return blockStart(index, { type: 'tool_use', id, name, input })
}

function toolDelta(index: number, partial_json: string) {
  return blockDelta(index, { type: 'input_json_delta', partial_json })
}

type MessagesEvent = { type: string; [field: string]: unknown }

function messagesSse(event: MessagesEvent) {
  return `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
}

function messagesResponse(events: MessagesEvent[]) {
  return new Response(events.map(messagesSse).join(''), { headers: { 'content-type': 'text/event-stream' } })
}

function requestKey(init: RequestInit) {
  const headers = new Headers(init.headers)
  return headers.get('x-api-key') ?? headers.get('authorization')?.replace(/^Bearer /, '')
}

function toolResultBlock(id: string, text: string) {
  return { type: 'tool_result', tool_use_id: id, content: text }
}

type WireMessage = { role: string; content: string | { type: string; id?: string; tool_use_id?: string; text?: string }[] }

function liveResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  let signal!: AbortSignal
  const fetcher = (async (_url, init) => {
    signal = init!.signal!
    const body = new ReadableStream<Uint8Array>({ start(value) { controller = value } })
    signal.addEventListener('abort', () => controller.error(new DOMException('aborted', 'AbortError')), { once: true })
    return new Response(body, { headers: { 'content-type': 'text/event-stream' } })
  }) as typeof fetch
  return {
    fetcher,
    send(...values: MessagesEvent[]) { controller.enqueue(encoder.encode(values.map(messagesSse).join(''))) },
    heartbeat() { controller.enqueue(encoder.encode(': keep-alive\n\n')) },
    end() { controller.close() },
    fail() { controller.error(new Error('private upstream failure test-private-key')) },
    failWithAbort() { controller.error(new DOMException('private transport failure test-private-key', 'AbortError')) },
    aborted() { return signal.aborted },
  }
}

async function consume(stream: ReturnType<typeof modelApi.stream>) {
  const events = []
  for await (const event of stream) events.push(event)
  return { events, result: await stream.result() }
}

afterEach(() => vi.useRealTimers())

it('routes DeepSeek Flash through Messages and reports the response usage', async () => {
  const requests: { origin: string; pathname: string; method: string | undefined }[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (url, init) => {
    const { origin, pathname } = new URL(String(url))
    requests.push({ origin, pathname, method: init?.method })
    return messagesResponse([messagesStart({ input_tokens: 12, cache_read_input_tokens: 30, cache_creation_input_tokens: 7, output_tokens: 0 }),
      ...textFrames('hello'), ...messagesEnd('end_turn', { output_tokens: 3 })])
  } })
  const model = modelApi.findModel('deepseek-flash')!
  const { result } = await consume(run(model, context))

  expect(requests).toEqual([{ origin: 'https://api.deepseek.com', pathname: '/anthropic/v1/messages', method: 'POST' }])
  expect(model.api).toBe('anthropic-messages')
  expect(result).toMatchObject({ api: 'anthropic-messages', stopReason: 'stop', content: [{ type: 'text', text: 'hello' }], usage: { input: 49, output: 3 } })
})

describe('DeepSeek Flash Messages', () => {
  it.each([false, true])('fills only missing results per batch without mutating history (next user: %s)', async nextUser => {
    const call = (id: string): modelApi.ToolCall => ({ type: 'toolCall', id, name: 'read', arguments: { path: id } })
    const turn: modelApi.AssistantMessage = { role: 'assistant', api: selected.api, provider: selected.provider, model: selected.id, timestamp: 1,
      stopReason: 'toolUse', content: [{ type: 'thinking', thinking: '保留思考', thinkingSignature: 'signed' }, call('read'), call('bash'), call('write')] }
    const result = (id: string, text: string, isError = false): modelApi.ToolResultMessage => ({ role: 'toolResult', toolCallId: id, toolName: 'read', content: [{ type: 'text', text }], isError, timestamp: 1 })
    const history: modelApi.ModelContext['messages'] = [...context.messages, turn, { role: 'system', content: '穿插系统消息', timestamp: 1 }, result('read', '真实文件'), result('bash', '真实取消', true),
      { ...turn, content: [call('read'), call('write')] }, result('read', '新一批真实文件'), ...(nextUser ? context.messages : [])]
    const original = structuredClone(history)
    const requests: WireMessage[][] = []
    const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init!.body)).messages)
      return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
    } })
    for (let i = 0; i < 2; i++) await consume(run(selected, { messages: history, tools: [{ name: 'read', description: 'Read text', parameters: Type.Object({}) }] }))
    const expected = [
      { role: 'user' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: '保留思考', signature: 'signed' },
        ...['read', 'bash', 'write'].map(id => ({ type: 'tool_use', id }))] },
      { role: 'user', content: [toolResultBlock('read', '真实文件'), toolResultBlock('bash', '真实取消'), toolResultBlock('write', 'No result provided')] },
      { role: 'system', content: [{ type: 'text', text: '穿插系统消息' }] },
      { role: 'assistant' },
    ]
    expect(requests[0].slice(0, expected.length)).toMatchObject(expected)
    const tail = requests[0].slice(expected.length)
    expect(tail.every(message => message.role === 'user')).toBe(true)
    expect(tail.flatMap(message => typeof message.content === 'string' ? [] : message.content.filter(block => block.type === 'tool_result')))
      .toMatchObject([toolResultBlock('read', '新一批真实文件'), toolResultBlock('write', 'No result provided')])
    expect(JSON.stringify(tail).includes('第二行')).toBe(nextUser)
    expect(requests[1]).toEqual(requests[0])
    expect(history).toEqual(original)
  })
  it('sends caller-provided generic tool declarations through the SDK', async () => {
    let payload: Record<string, unknown> | undefined
    const tools: modelApi.Tool[] = [{
      name: 'lookup', description: 'Find a record by key',
      parameters: Type.Object({ key: Type.String(), count: Type.Optional(Type.Number()) }),
    }]
    const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
      payload = JSON.parse(String(init!.body))
      return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
    } })
    const { result } = await consume(run(selected, { ...context, tools }))
    expect(result.stopReason).toBe('stop')
    expect(payload!.tools).toMatchObject([{
      name: 'lookup', description: 'Find a record by key',
      input_schema: { type: 'object', properties: { key: { type: 'string' }, count: { type: 'number' } }, required: ['key'] },
    }])
  })

  it('omits the SDK tools field for an empty declaration list', async () => {
    let payload: Record<string, unknown> | undefined
    const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
      payload = JSON.parse(String(init!.body))
      return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
    } })
    await consume(run(selected, { ...context, tools: [] }))
    expect(payload).not.toHaveProperty('tools')
  })

  it('exports the stream contract and a copied static model lookup', () => {
    expect(modelApi.createModelStream).toBeTypeOf('function')
    expect(modelApi.stream).toBeTypeOf('function')
    expect(modelApi.findModel('other')).toBeUndefined()
    const found = modelApi.findModel(selected.id)!
    expect(found).toMatchObject(selected)
    found.name = 'changed'
    expect(modelApi.findModel(selected.id)!.name).toBe('DeepSeek Flash')
  })

  it.each(['off', 'low', 'high', 'max'] as const)('uses the Flash Messages request shape for %s thinking', async reasoningEffort => {
    let request: Record<string, unknown> | undefined
    const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
      request = JSON.parse(String(init?.body))
      return messagesResponse([messagesStart(), ...messagesEnd()])
    } })
    expect((await run(selected, context, { reasoningEffort }).result()).stopReason).toBe('stop')
    expect(request?.thinking).toEqual({ type: reasoningEffort === 'off' ? 'disabled' : 'enabled' })
    expect(request?.output_config).toEqual(reasoningEffort === 'off' ? undefined : { effort: reasoningEffort })
    expect(request?.max_tokens).toBe(selected.maxTokens)
  })

  it('sends fixed settings and exact history once, emits all blocks, and shares its final result', async () => {
    const requests: { url: string; init: RequestInit }[] = []
    const run = modelApi.createModelStream(credentials, { fetch: (async (url, init) => {
      requests.push({ url: String(url), init: init! })
      return messagesResponse([messagesStart({ input_tokens: 12 }), ...thinkingFrames('先想', 'new-signature'), ...textFrames('你好', 1),
        toolStart(2, 'call-1', 'read'), toolDelta(2, '{"a":'), toolDelta(2, '1}'), blockStop(2), ...messagesEnd('tool_use', { output_tokens: 7 })])
    }) as typeof fetch })
    const input = {
      systemPrompt: 'system instruction',
      messages: [
        context.messages[0],
        { role: 'assistant' as const, content: [{ type: 'thinking' as const, thinking: 'old hidden thought', thinkingSignature: 'reasoning_content' }, { type: 'text' as const, text: 'old reply' }], api: 'openai-completions' as const, provider: selected.provider, model: selected.id, stopReason: 'stop' as const, timestamp: 2 },
        { role: 'user' as const, content: [{ type: 'text' as const, text: 'next question' }], timestamp: 3 },
      ],
    }
    const stream = run(selected, input)
    const resultPromise = stream.result()
    expect(stream.result()).toBe(resultPromise)
    const { events, result } = await consume(stream)
    expect(requests).toHaveLength(1)
    expect(new URL(requests[0].url)).toMatchObject({ origin: 'https://api.deepseek.com', pathname: '/anthropic/v1/messages' })
    expect(requestKey(requests[0].init)).toBe('test-private-key')
    const payload = JSON.parse(requests[0].init.body as string)
    expect(payload).toMatchObject({ model: 'deepseek-flash', stream: true, thinking: { type: 'enabled' }, output_config: { effort: 'high' }, max_tokens: 65_536 })
    expect(JSON.stringify(payload.system)).toContain('system instruction')
    expect(payload.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant', 'user'])
    expect(payload.messages[1].content).toEqual([
      { type: 'thinking', thinking: 'old hidden thought', signature: '' }, { type: 'text', text: 'old reply' },
    ])
    expect(JSON.stringify(payload.messages)).toContain(JSON.stringify('  你好\n第二行  '))
    expect(JSON.stringify(payload.messages)).toContain('next question')
    expect(JSON.stringify(payload)).not.toContain('test-private-key')
    expect(payload).not.toHaveProperty('tools')
    expect(events.map((event) => event.type)).toEqual([
      'start', 'thinking_start', 'thinking_delta', 'thinking_end', 'text_start', 'text_delta',
      'text_end', 'toolcall_start', 'toolcall_delta', 'toolcall_delta', 'toolcall_end', 'done',
    ])
    expect(result.content).toEqual([
      { type: 'thinking', thinking: '先想', thinkingSignature: 'new-signature' },
      { type: 'text', text: '你好' },
      { type: 'toolCall', id: 'call-1', name: 'read', arguments: { a: 1 } },
    ])
    expect(result).toMatchObject({ stopReason: 'toolUse', responseId: 'response-1', responseModel: 'reported-model' })
    expect(result.usage).toEqual({ input: 12, output: 7 })
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(await resultPromise).toBe(result)
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'toolUse', message: result })
    expect(events.filter(event => event.type === 'text_delta')).toMatchObject([{ delta: '你好' }])
  })

  it.each([['end_turn', 'stop'], ['max_tokens', 'length'], ['tool_use', 'toolUse']])('maps %s to %s without fabricated usage', async (finish, reason) => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(), ...textFrames('a'), ...messagesEnd(finish)]) })
    const { events, result } = await consume(run(selected, context))
    expect(result.stopReason).toBe(reason)
    expect(result).not.toHaveProperty('usage')
    expect(events.filter((event) => event.type === 'done' || event.type === 'error')).toHaveLength(1)
  })

  it('keeps only reported usage fields', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart({ input_tokens: 4 }), ...messagesEnd()]) })
    const { result } = await consume(run(selected, context))
    expect(result.usage?.input).toBe(4)
    expect(result.usage).not.toHaveProperty('output')
  })

  it('preserves usage when the Messages tail omits or nulls input fields', async () => {
    const [tail, stop] = messagesEnd('end_turn', { output_tokens: 1 })
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([
      messagesStart({ input_tokens: 3, cache_read_input_tokens: 2 }), ...textFrames('answer'),
      { ...tail, usage: { ...tail.usage, input_tokens: null, cache_read_input_tokens: null } }, stop,
    ]) })
    expect((await consume(run(selected, context))).result).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'answer' }], usage: { input: 5, output: 1 } })
  })

  it.each(['event: message_start\ndata: {invalid private text\n\n', 'event: error\ndata: {"type":"error","error":{"message":"test-private-key private text"}}\n\n'])('sanitizes malformed SSE and streamed provider errors', async (body) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const run = modelApi.createModelStream(credentials, { fetch: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) })
      const { result } = await consume(run(selected, context))
      expect(result.stopReason).toBe('error')
      expect(result.errorMessage).not.toMatch(/test-private-key|private text/)
      expect(log).not.toHaveBeenCalled()
    } finally {
      log.mockRestore()
    }
  })

  it.each([
    ['', {}],
    ['  ', {}],
    ['{}', {}],
    ['{"a":true,"b":[null,1]}', { a: true, b: [null, 1] }],
  ])('parses valid tool arguments %j', (argumentsText, expected) => {
    expect(parseToolArguments(argumentsText)).toEqual({ arguments: expected })
  })

  it.each([
    ['[]', /JSON object/],
    ['null', /JSON object/],
    ['"x"', /JSON object/],
    ['1', /JSON object/],
    ['false', /JSON object/],
    ['{"a":"\\q"}', /valid JSON/],
    ['{"a":"raw\nline"}', /valid JSON/],
  ])('rejects invalid tool arguments %j', (argumentsText, expectedError) => {
    const parsed = parseToolArguments(argumentsText)
    expect(parsed.arguments).toEqual({})
    expect(parsed.argumentsError).toContain(argumentsText)
    expect(parsed.argumentsError).toMatch(expectedError)
  })

  it('finalizes truncated tool arguments without failing a completed SDK stream', async () => {
    const argumentsText = '{"a":1'
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      toolStart(0, 'a', 'unknown'), toolDelta(0, argumentsText), blockStop(0), ...messagesEnd('tool_use'),
    ]) })
    const { events, result } = await consume(run(selected, context))
    const tool = result.content[0]
    expect(tool).toMatchObject({
      type: 'toolCall', id: 'a', name: 'unknown', arguments: {},
      argumentsError: expect.stringContaining(argumentsText),
    })
    expect(events.some((event) => event.type === 'toolcall_end')).toBe(true)
    expect(events.at(-1)).toEqual({ type: 'done', reason: 'toolUse', message: result })
  })

  it('groups interleaved tool deltas by block index and preserves completed starting input', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      toolStart(0, 'first', 'one'), toolDelta(0, '{"a":'), toolStart(1, 'second', 'two'), toolDelta(1, '{"b":'),
      toolDelta(0, '1}'), blockStop(0), toolDelta(1, '2}'), blockStop(1),
      toolStart(2, 'third', 'read', { path: 'note.txt' }), blockStop(2), ...messagesEnd('tool_use'),
    ]) })
    const { result } = await consume(run(selected, context))
    expect(result.content).toEqual([
      { type: 'toolCall', id: 'first', name: 'one', arguments: { a: 1 } },
      { type: 'toolCall', id: 'second', name: 'two', arguments: { b: 2 } },
      { type: 'toolCall', id: 'third', name: 'read', arguments: { path: 'note.txt' } },
    ])
  })

  it('reads the current Key for each request and does not change an in-flight authentication header', async () => {
    let key = 'old-key'
    const providers: string[] = []
    const headers: string[] = []
    const run = modelApi.createModelStream({ readApiKey: async provider => { providers.push(provider); return key } }, { fetch: (async (_url, init) => {
      headers.push(requestKey(init!)!)
      key = 'new-key'
      return messagesResponse([messagesStart(), ...messagesEnd()])
    }) as typeof fetch })
    await consume(run(selected, context))
    await consume(run(selected, context))
    expect(headers).toEqual(['old-key', 'new-key'])
    expect(providers).toEqual(['deepseek', 'deepseek'])
  })

  it('turns setup failure into a final error before start without exposing credential errors', async () => {
    const fetcher = vi.fn<typeof fetch>()
    const run = modelApi.createModelStream({ readApiKey: async () => { throw new Error('private-key original file contents') } }, { fetch: fetcher })
    const stream = run(selected, context)
    const { events, result } = await consume(stream)
    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBeTruthy()
    expect(JSON.stringify(result)).not.toMatch(/private-key|original file/)
    expect(fetcher).not.toHaveBeenCalled()
  })

  it.each([400, 401, 403, 422, 429, 500])('does not retry HTTP %s and sanitizes provider text', async (status) => {
    let calls = 0
    const run = modelApi.createModelStream(credentials, { fetch: async () => {
      calls++
      return new Response(JSON.stringify({ error: { message: 'test-private-key raw provider message' } }), { status, headers: { 'content-type': 'application/json' } })
    } })
    const { events, result } = await consume(run(selected, context))
    expect(calls).toBe(1)
    expect(events.map((event) => event.type)).toEqual(['error'])
    expect(result.stopReason).toBe('error')
    expect(result).not.toHaveProperty('errorCode')
    expect(result.errorMessage).not.toMatch(/test-private-key|raw provider message/)
    expect(result.errorMessage).toContain(String(status))
  })

  it.each([
    [400, 'context_length_exceeded', 'private test-private-key', true],
    [422, undefined, "This model's maximum context length is 1048576 tokens. You requested 1100000 tokens. test-private-key", true],
    [400, undefined, 'Input length (1100000) exceeds model maximum context length (1048576). test-private-key', true],
    [400, undefined, 'invalid max_tokens parameter; maximum context length is 1048576', false],
    [401, 'context_length_exceeded', 'test-private-key', false],
    [429, 'context_length_exceeded', 'test-private-key', false],
    [500, 'context_length_exceeded', 'test-private-key', false],
    [400, undefined, 'rate limit: too many tokens', false],
  ])('classifies only explicit context overflow (%s, %s, classified %s)', async (status, code, message, overflow) => {
    let requests = 0
    const run = modelApi.createModelStream(credentials, { fetch: async () => {
      requests++
      return new Response(JSON.stringify({ error: { message, code } }), { status, headers: { 'content-type': 'application/json' } })
    } })
    const { result } = await consume(run(selected, context))
    expect(requests).toBe(1)
    expect(result.stopReason).toBe('error')
    expect(result.errorCode).toBe(overflow ? 'context_overflow' : undefined)
    expect(JSON.stringify(result)).not.toMatch(/test-private-key|1100000|1048576/)
  })

  it.each([undefined, 'refusal', 'network_error', 'unknown'])('fails missing or unsupported finish reason %s while preserving text', async (finish) => {
    const ending = finish === undefined ? [{ type: 'message_stop' }] : messagesEnd(finish)
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(), ...textFrames('partial'), ...ending]) })
    const { events, result } = await consume(run(selected, context))
    expect(result).toMatchObject({ stopReason: 'error', content: [{ type: 'text', text: 'partial' }] })
    expect(events.at(-1)?.type).toBe('error')
    expect(events.some((event) => event.type === 'done')).toBe(false)
  })

  it('does not report success before the usage tail has finished and preserves partial tools on tail failure', async () => {
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    let settled = false
    void stream.result().then(() => { settled = true })
    upstream.send(messagesStart({ input_tokens: 7 }), ...textFrames('partial'), toolStart(1, 'tool', 'read'), toolDelta(1, '{"a":'), blockStop(1),
      { type: 'message_delta', delta: { stop_reason: 'tool_use' } })
    for (let index = 0; index < 6; index++) await iterator.next()
    expect(settled).toBe(false)
    upstream.fail()
    const rest = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) rest.push(event)
    const result = await stream.result()
    expect(result.stopReason).toBe('error')
    expect(result.usage?.input).toBe(7)
    expect(result.content[0]).toEqual({ type: 'text', text: 'partial' })
    expect(result.content[1]).toMatchObject({ type: 'toolCall', arguments: {}, argumentsError: expect.stringContaining('{"a":') })
    expect(rest.at(-1)?.type).toBe('error')
    expect(JSON.stringify(result)).not.toContain('private upstream failure')
  })

  it('reports a transport AbortError after finish as error even when SDK iteration ends normally', async () => {
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    upstream.send(messagesStart(), ...textFrames('kept'), { type: 'message_delta', delta: { stop_reason: 'end_turn' } })
    expect((await iterator.next()).value.type).toBe('text_start')
    expect((await iterator.next()).value.type).toBe('text_delta')
    upstream.failWithAbort()
    const rest = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) rest.push(event)
    const result = await stream.result()
    expect(result).toMatchObject({ stopReason: 'error', content: [{ type: 'text', text: 'kept' }] })
    expect(result.errorMessage).not.toMatch(/private transport failure|test-private-key/)
    expect(rest.filter((event) => event.type === 'error' || event.type === 'done').map((event) => event.type)).toEqual(['error'])
  })

  it('keeps distinct text and thinking intervals in their output order around tool calls', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      ...textFrames('A'), toolStart(1, 'call', 'read'), toolDelta(1, '{"a":'), toolDelta(1, '1}'), blockStop(1),
      ...textFrames('B', 2), ...thinkingFrames('think', 'signed', 3), ...textFrames('C', 4), ...textFrames('D', 5), ...messagesEnd('tool_use'),
    ]) })
    const { events, result } = await consume(run(selected, context))
    expect(result.content).toEqual([
      { type: 'text', text: 'A' },
      { type: 'toolCall', id: 'call', name: 'read', arguments: { a: 1 } },
      { type: 'text', text: 'B' },
      { type: 'thinking', thinking: 'think', thinkingSignature: 'signed' },
      { type: 'text', text: 'C' },
      { type: 'text', text: 'D' },
    ])
    expect(events.filter((event) => event.type === 'text_end').map((event) => [event.contentIndex, event.content])).toEqual([[0, 'A'], [2, 'B'], [4, 'C'], [5, 'D']])
    expect(events.filter((event) => event.type === 'thinking_end').map((event) => [event.contentIndex, event.content])).toEqual([[3, 'think']])
    expect(events.filter((event) => event.type === 'toolcall_start')).toHaveLength(1)
    expect(events.filter((event) => event.type === 'toolcall_end')).toHaveLength(1)
  })

  it('ends a thinking interval before publishing the first answer text while the stream remains open', async () => {
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    upstream.send(messagesStart(), blockStart(0, { type: 'thinking', thinking: '', signature: '' }), blockDelta(0, { type: 'thinking_delta', thinking: 'thought' }))
    expect((await iterator.next()).value.type).toBe('thinking_start')
    expect((await iterator.next()).value.type).toBe('thinking_delta')
    upstream.send(blockStop(0), ...textFrames('answer', 1))
    const transition = (await iterator.next()).value
    upstream.send(...messagesEnd())
    upstream.end()
    const rest = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) rest.push(event)
    expect(transition).toMatchObject({ type: 'thinking_end', contentIndex: 0, content: 'thought' })
    expect(rest.filter((event) => event.type === 'thinking_end')).toHaveLength(0)
    expect(rest.find((event) => event.type === 'text_start')).toMatchObject({ contentIndex: 1 })
    expect((await stream.result()).stopReason).toBe('stop')
  })

  it('preserves deltas when producer progress leads the event consumer', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: 'A' }), blockDelta(0, { type: 'text_delta', text: 'B' }), blockStop(0), ...messagesEnd(),
    ]) })
    const stream = run(selected, context)
    await stream.result()
    const { events } = await consume(stream)
    expect(events.filter((event) => event.type === 'text_delta').map((event) => event.delta)).toEqual(['A', 'B'])
    expect((await stream.result()).content).toEqual([{ type: 'text', text: 'AB' }])
  })

  it('aborts before request preparation and during generation with a single aborted result', async () => {
    const before = new AbortController()
    before.abort()
    let calls = 0
    const run = modelApi.createModelStream(credentials, { fetch: async () => { calls++; return messagesResponse([]) } })
    const first = await consume(run(selected, context, { signal: before.signal }))
    expect(first.result.stopReason).toBe('aborted')
    expect(calls).toBe(0)

    const upstream = liveResponse()
    const controller = new AbortController()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context, { signal: controller.signal })
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    upstream.send(messagesStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: 'kept' }))
    expect((await iterator.next()).value.type).toBe('text_start')
    expect((await iterator.next()).value.type).toBe('text_delta')
    controller.abort()
    const remaining = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) remaining.push(event)
    expect(upstream.aborted()).toBe(true)
    expect(await stream.result()).toMatchObject({ stopReason: 'aborted', content: [{ type: 'text', text: 'kept' }] })
    expect(remaining.filter((event) => event.type === 'error')).toHaveLength(1)
  })

  it('can be cancelled while the key lookup is still pending', async () => {
    const lookup = Promise.withResolvers<string>()
    const started = Promise.withResolvers<void>()
    const controller = new AbortController()
    const fetcher = vi.fn<typeof fetch>()
    const run = modelApi.createModelStream({ readApiKey: () => { started.resolve(); return lookup.promise } }, { fetch: fetcher })
    const execution = consume(run(selected, context, { signal: controller.signal }))
    let result: Awaited<typeof execution> | undefined
    void execution.then(settled => { result = settled })
    await started.promise

    try {
      controller.abort()
      await vi.waitFor(() => expect(result?.result.stopReason).toBe('aborted'), { timeout: 500 })
      expect(result?.events.map(event => event.type)).toEqual(['error'])
      expect(fetcher).not.toHaveBeenCalled()
    } finally {
      lookup.resolve('test-private-key')
      await execution
    }
  })

  it('cancels its SDK response reader when a protocol error ends an open body', async () => {
    let cancelled = false
    const run = modelApi.createModelStream(credentials, { fetch: async () => new Response(new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode(messagesSse(messagesStart()) + 'event: content_block_delta\ndata: {bad event\n\n')) },
      cancel() { cancelled = true },
    }), { headers: { 'content-type': 'text/event-stream' } }) })
    const { events, result } = await consume(run(selected, context))
    expect(result.stopReason).toBe('error')
    expect(events.map((event) => event.type)).toEqual(['start', 'error'])
    await vi.waitFor(() => expect(cancelled).toBe(true))
  })

  it('does not release a tool batch if a malformed frame follows message_stop', async () => {
    const frames = [messagesStart(), toolStart(0, 'read-1', 'read', { path: 'note.txt' }), blockStop(0), ...messagesEnd('tool_use')]
    const raw = frames.map(messagesSse).join('') + 'event: content_block_delta\ndata: {broken private payload\n\n'
    const run = modelApi.createModelStream(credentials, { fetch: async () => new Response(raw, { headers: { 'content-type': 'text/event-stream' } }) })
    const { events, result } = await consume(run(selected, context))

    expect(result.stopReason).toBe('error')
    expect(events.filter(event => event.type === 'done' || event.type === 'error').map(event => event.type)).toEqual(['error'])
    expect(JSON.stringify(result)).not.toContain('broken private payload')
  })

  it('allows sustained generation beyond the SDK default ten-minute timeout and waits for usage', async () => {
    vi.useFakeTimers()
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    upstream.send(messagesStart(), blockStart(0, { type: 'text', text: '' }))
    expect((await iterator.next()).value.type).toBe('text_start')
    for (let index = 0; index < 4; index++) {
      await vi.advanceTimersByTimeAsync(240_000)
      upstream.send(blockDelta(0, { type: 'text_delta', text: 'a' }))
      expect((await iterator.next()).value.type).toBe('text_delta')
    }
    upstream.send(blockStop(0), ...messagesEnd('end_turn', { output_tokens: 4 }))
    upstream.end()
    for await (const _event of { [Symbol.asyncIterator]: () => iterator }) { /* drain */ }
    expect(await stream.result()).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'aaaa' }], usage: { output: 4 } })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('fails if the usage tail stalls after a valid finish reason', async () => {
    vi.useFakeTimers()
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    upstream.send(messagesStart(), ...textFrames('finished body'), { type: 'message_delta', delta: { stop_reason: 'end_turn' } })
    await iterator.next()
    await iterator.next()
    await vi.advanceTimersByTimeAsync(300_000)
    const rest = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) rest.push(event)
    expect((await stream.result()).stopReason).toBe('error')
    expect(rest.at(-1)?.type).toBe('error')
    expect(vi.getTimerCount()).toBe(0)
  })

  it('does not invent empty content blocks, and rejects an unsupported model before network access', async () => {
    let calls = 0
    const run = modelApi.createModelStream(credentials, { fetch: async () => { calls++; return messagesResponse([messagesStart(), ...messagesEnd()]) } })
    const empty = await consume(run(selected, context))
    expect(empty.result.content).toEqual([])
    expect(empty.events.map((event) => event.type)).toEqual(['start', 'done'])
    const unsupported = await consume(run({ ...selected, id: 'other' }, context))
    expect(unsupported.result.stopReason).toBe('error')
    expect(unsupported.events.map((event) => event.type)).toEqual(['error'])
    expect(calls).toBe(1)
  })

  it('rejects duplicate tool IDs under different block indices before the batch can run', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      toolStart(0, 'same', 'read'), blockStop(0), toolStart(1, 'same', 'write'), blockStop(1), ...messagesEnd('tool_use'),
    ]) })
    const { events, result } = await consume(run(selected, context))
    expect(result.stopReason).toBe('error')
    expect(events.some(event => event.type === 'done')).toBe(false)
  })

  it('fails the model response when a tool start reuses an open block index', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      toolStart(0, 'first', 'read'), toolDelta(0, '{'), toolStart(0, 'changed', 'write'), toolDelta(0, '}'), blockStop(0), ...messagesEnd('tool_use'),
    ]) })
    const { result } = await consume(run(selected, context))
    expect(result.stopReason).toBe('error')
    expect(result.errorMessage).toBeTruthy()
  })

  it('preserves tool and final-answer reasoning in the next user turn', async () => {
    const requests: Record<string, unknown>[] = []
    const replies = [
      [...thinkingFrames('decide to read', 'tool-signature'), toolStart(1, 'read-1', 'read', { path: 'notes.txt' }), blockStop(1), ...messagesEnd('tool_use')],
      [...thinkingFrames('read result understood', 'answer-signature'), ...textFrames('Read it.', 1), ...messagesEnd()],
      [...textFrames('Follow-up answered.'), ...messagesEnd()],
    ]
    const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init!.body)))
      return messagesResponse([messagesStart(), ...replies.shift()!])
    } })
    const tools = [{ name: 'read', description: 'Read text', parameters: Type.Object({ path: Type.String() }) }]
    const first = (await consume(run(selected, { ...context, tools }))).result
    const toolResult: modelApi.ToolResultMessage = {
      role: 'toolResult', toolCallId: 'read-1', toolName: 'read',
      content: [{ type: 'text', text: 'file content' }], isError: false, timestamp: 3,
    }
    const answered = [...context.messages, first, toolResult]
    const final = (await consume(run(selected, { messages: answered }))).result
    await consume(run(selected, { messages: [...answered, final, { role: 'user', content: 'Next question', timestamp: 5 }], tools }))

    expect(requests[1]).not.toHaveProperty('tools')
    expect(requests[1].messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'decide to read', signature: 'tool-signature' }, { type: 'tool_use', id: 'read-1', input: { path: 'notes.txt' } }] },
      { role: 'user', content: [toolResultBlock('read-1', 'file content')] },
    ])
    expect(requests[2]).toHaveProperty('tools')
    expect(requests[2].messages).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'decide to read', signature: 'tool-signature' }, { type: 'tool_use', id: 'read-1' }] },
      { role: 'user', content: [toolResultBlock('read-1', 'file content')] },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'read result understood', signature: 'answer-signature' }, { type: 'text', text: 'Read it.' }] },
      { role: 'user' },
    ])
    expect(JSON.stringify(requests[2].messages)).toContain('Next question')
  })

  it('times out the first response wait at five minutes and aborts the transport without retry', async () => {
    vi.useFakeTimers()
    let signal!: AbortSignal
    let started!: () => void
    const ready = new Promise<void>((resolve) => { started = resolve })
    let calls = 0
    const run = modelApi.createModelStream(credentials, { fetch: (async (_url, init) => {
      calls++
      signal = init!.signal!
      started()
      return new Promise<Response>((_resolve, reject) => signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true }))
    }) as typeof fetch })
    const stream = run(selected, context)
    const reading = consume(stream)
    await ready
    let settled = false
    void stream.result().then(() => { settled = true })
    await vi.advanceTimersByTimeAsync(299_999)
    expect(settled).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const { result } = await reading
    expect(result.stopReason).toBe('error')
    expect(result.failure).toEqual({ kind: 'timeout' })
    expect(result.errorMessage).toMatch(/超时|timeout/i)
    expect(signal.aborted).toBe(true)
    expect(calls).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('uses rolling model-data inactivity, ignores SSE heartbeat, and allows total duration above five minutes', async () => {
    vi.useFakeTimers()
    const upstream = liveResponse()
    const stream = modelApi.createModelStream(credentials, { fetch: upstream.fetcher })(selected, context)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value.type).toBe('start')
    await vi.advanceTimersByTimeAsync(240_000)
    upstream.send(messagesStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: 'A' }))
    expect((await iterator.next()).value.type).toBe('text_start')
    expect((await iterator.next()).value.type).toBe('text_delta')
    await vi.advanceTimersByTimeAsync(240_000)
    upstream.send(blockDelta(0, { type: 'text_delta', text: 'B' }))
    expect((await iterator.next()).value.type).toBe('text_delta')
    await vi.advanceTimersByTimeAsync(240_000)
    upstream.heartbeat()
    upstream.send({ type: 'ping' })
    await vi.advanceTimersByTimeAsync(59_999)
    expect(upstream.aborted()).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const events = []
    for await (const event of { [Symbol.asyncIterator]: () => iterator }) events.push(event)
    const result = await stream.result()
    expect(result).toMatchObject({ stopReason: 'error', content: [{ type: 'text', text: 'AB' }] })
    expect(upstream.aborted()).toBe(true)
    expect(events.at(-1)?.type).toBe('error')
    expect(vi.getTimerCount()).toBe(0)
  })
})

it('streams a configured Moonshot model, sends its own Key and omits unknown usage', async () => {
  const model = modelApi.findModel('kimi-k3', 'moonshotai-cn')!
  const received: string[] = []
  const output = await consume(modelApi.createModelStream({ readApiKey: async provider => {
    expect(provider).toBe('moonshotai-cn')
    return 'moonshot-test-key'
  } }, { fetch: async (url, init) => {
    received.push(String(url), new Headers(init?.headers).get('authorization') ?? '', JSON.parse(String(init?.body)).model)
    return response([chunk({ content: 'moonshot' }), chunk({}, 'stop')])
  } })(model, context))
  expect(received).toEqual(['https://api.moonshot.cn/v1/chat/completions', 'Bearer moonshot-test-key', model.id])
  expect(output.result).toMatchObject({ provider: 'moonshotai-cn', stopReason: 'stop', content: [{ type: 'text', text: 'moonshot' }] })
  expect(output.result.usage).toBeUndefined()
})

it('replays foreign tool calls into DeepSeek with paired normalized IDs and no foreign reasoning', async () => {
  const calls = [{ type: 'toolCall' as const, id: 'call_id|fc_' + '+/'.repeat(100), name: 'read', arguments: { path: 'note.txt' } }]
  const history: modelApi.ModelContext = {
    messages: [
      { role: 'assistant', api: 'openai-responses', provider: 'openai', model: 'gpt-5', timestamp: 1,
        stopReason: 'toolUse', content: [{ type: 'thinking', thinking: 'foreign-reasoning' }, ...calls] },
      { role: 'toolResult', toolCallId: calls[0].id, toolName: 'read', isError: false, timestamp: 2, content: [{ type: 'text', text: 'note contents' }] },
    ],
    tools: [{ name: 'read', description: '', parameters: Type.Object({ path: Type.String() }) }],
  }
  let sent: WireMessage[] = []
  await consume(modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    sent = JSON.parse(String(init?.body)).messages
    return messagesResponse([messagesStart(), ...textFrames('seen'), ...messagesEnd()])
  } })(selected, history))
  expect(JSON.stringify(sent)).not.toContain('foreign-reasoning')
  const assistant = sent[0].content
  const tool = typeof assistant === 'string' ? undefined : assistant.find(block => block.type === 'tool_use')
  expect(tool).toMatchObject({ type: 'tool_use', id: expect.stringMatching(/^[a-zA-Z0-9_-]{1,64}$/) })
  expect(sent[1]).toMatchObject({ role: 'user', content: [toolResultBlock(tool!.id!, 'note contents')] })
  expect(history.messages[1]).toMatchObject({ toolCallId: calls[0].id })
})

it('replays uploaded and tool-result images from an old Flash Chat Completions session', async () => {
  const upload = { type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA' }
  const toolImage = { ...upload, data: 'BBBB' }
  const history: modelApi.ModelContext = {
    messages: [
      { role: 'user', timestamp: 1, content: [{ type: 'text', text: 'uploaded diagram' }, upload] },
      { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: selected.id, timestamp: 2, stopReason: 'toolUse', content: [
        { type: 'thinking', thinking: 'old hidden thought', thinkingSignature: 'reasoning_content' },
        { type: 'toolCall', id: 'read-img', name: 'read', arguments: { path: 'photo.png' } },
      ] },
      { role: 'toolResult', toolCallId: 'read-img', toolName: 'read', isError: false, timestamp: 3,
        content: [{ type: 'text', text: 'read photo' }, toolImage] },
      { role: 'user', content: 'describe both images', timestamp: 4 },
    ],
  }
  const original = structuredClone(history)
  let sent: WireMessage[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    sent = JSON.parse(String(init?.body)).messages
    return messagesResponse([messagesStart(), ...textFrames('seen'), ...messagesEnd()])
  } })
  expect((await run(selected, history).result()).stopReason).toBe('stop')
  expect(sent.slice(0, 2)).toMatchObject([
    { role: 'user', content: [{ type: 'text', text: 'uploaded diagram' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: upload.data } }] },
    { role: 'assistant', content: [{ type: 'thinking', thinking: 'old hidden thought', signature: '' },
      { type: 'tool_use', id: 'read-img', name: 'read', input: { path: 'photo.png' } }] },
  ])
  const tail = sent.slice(2)
  expect(tail[0]).toMatchObject({ role: 'user', content: expect.arrayContaining([
    expect.objectContaining({ type: 'tool_result', tool_use_id: 'read-img', content: [
      { type: 'text', text: 'read photo' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: toolImage.data } },
    ] }),
  ]) })
  expect(JSON.stringify(tail)).toContain('describe both images')
  expect(JSON.stringify(sent)).not.toContain('reasoning_content')
  expect(history).toEqual(original)
})

it('keeps both upload and read paths when DeepSeek Pro replays an image-bearing Flash conversation', async () => {
  const model = modelApi.findModel('deepseek-v4-pro')!
  expect(model.api).toBe('openai-completions')
  const uploadPath = '/attachment-store/screenshot'
  const readPath = '/workspace/read.png'
  const image = { type: 'image' as const, mimeType: 'image/png' as const, data: 'AAAA' }
  const history: modelApi.ModelContext = {
    messages: [
      { role: 'user', timestamp: 1, content: [{ type: 'text', text: uploadPath }, image] },
      { role: 'assistant', api: 'openai-completions', provider: selected.provider, model: selected.id, timestamp: 2,
        stopReason: 'toolUse', content: [{ type: 'toolCall', id: 'read-image', name: 'read', arguments: { path: readPath } }] },
      { role: 'toolResult', toolCallId: 'read-image', toolName: 'read', isError: false, timestamp: 3,
        content: [{ type: 'text', text: readPath }, image] },
      { role: 'user', timestamp: 4, content: '继续之前的会话' },
    ],
    tools: [{ name: 'read', description: '', parameters: Type.Object({ path: Type.String() }) }],
  }
  const requests: { model: string; messages: { role: string; content: unknown; tool_call_id?: string; tool_calls?: { id: string }[] }[] }[] = []
  const paths: string[] = []
  const { result } = await consume(modelApi.createModelStream(credentials, { fetch: async (url, init) => {
    paths.push(new URL(String(url)).pathname)
    requests.push(JSON.parse(String(init?.body)))
    return response([chunk({ content: '已继续' }, 'stop')])
  } })(model, history))
  expect(result).toMatchObject({ model: model.id, stopReason: 'stop', content: [{ type: 'text', text: '已继续' }] })
  expect(paths).toEqual(['/chat/completions'])
  expect(requests[0].model).toBe('deepseek-v4-pro')
  const transcript = JSON.stringify(requests[0].messages)
  expect(transcript).not.toContain('image_url')
  expect(transcript).not.toContain(image.data)
  expect(transcript).toContain(uploadPath)
  const call = requests[0].messages.find(message => message.tool_calls?.length)?.tool_calls?.[0]
  const outcome = requests[0].messages.find(message => message.role === 'tool')
  expect(outcome?.tool_call_id).toBe(call?.id)
  expect(outcome?.content).toContain(readPath)
})

it('keeps the advertised reply cap after an Anthropic-compatible adapter adds reasoning', async () => {
  const model = modelApi.findModel('MiniMax-M3', 'minimax-cn')!
  let outputBudget: number | undefined
  await consume(modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    outputBudget = JSON.parse(String(init?.body)).max_tokens
    return Response.json({ type: 'error', error: { type: 'authentication_error', message: 'controlled error' } }, { status: 401 })
  } })(model, context, { reasoningEffort: 'high' }))
  expect(outputBudget).toBeDefined()
  expect(outputBudget).toBeLessThanOrEqual(model.maxTokens)
})

it('sends the selected MiniMax M4 effort and replays signed thinking with the matching tool result', async () => {
  const model = modelApi.findModel('MiniMax-M4', 'minimax-cn')!
  expect(model).toBeDefined()
  const thinking = { type: 'thinking', thinking: 'Read the note first.', signature: 'minimax-signature' }
  const call = { type: 'tool_use', id: 'toolu_m4_read', name: 'read', input: { path: 'note.txt' } }
  const requests: { url: URL; body: Record<string, unknown> }[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (url, init) => {
    requests.push({ url: new URL(String(url)), body: JSON.parse(String(init?.body)) })
    const toolTurn = requests.length === 1
    const content = toolTurn ? [
      { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '', signature: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: thinking.thinking } },
      { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: thinking.signature } },
      { type: 'content_block_stop', index: 0 },
      { type: 'content_block_start', index: 1, content_block: { ...call, input: {} } },
      { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: JSON.stringify(call.input) } },
      { type: 'content_block_stop', index: 1 },
    ] : [
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Read the fixture.' } },
      { type: 'content_block_stop', index: 0 },
    ]
    const events = [{
      type: 'message_start',
      message: { id: 'msg_m4', type: 'message', role: 'assistant', model: model.id, content: [], usage: { input_tokens: 25, output_tokens: 0 } },
    }, ...content, {
      type: 'message_delta', delta: { stop_reason: toolTurn ? 'tool_use' : 'end_turn' }, usage: { output_tokens: 20 },
    }, { type: 'message_stop' }]
    return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  } })
  const tools = [{ name: 'read', description: 'Read a file', parameters: Type.Object({ path: Type.String() }) }]
  const first = await run(model, { ...context, tools }, { reasoningEffort: 'xhigh' }).result()
  expect(first).toMatchObject({ model: 'MiniMax-M4', stopReason: 'toolUse' })
  const second = await run(model, { tools, messages: [...context.messages, first, {
    role: 'toolResult', toolCallId: call.id, toolName: call.name, content: [{ type: 'text', text: 'fixture' }],
    isError: false, timestamp: 2,
  }] }, { reasoningEffort: 'medium' }).result()
  expect(second).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: 'Read the fixture.' }] })
  expect(requests).toHaveLength(2)
  expect(requests[0].url).toMatchObject({ protocol: 'https:', hostname: 'api.minimaxi.com', pathname: '/anthropic/v1/messages' })
  expect(requests[0].body).toMatchObject({
    model: 'MiniMax-M4', stream: true, max_tokens: 65_536, thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' },
  })
  expect(requests[1].body).toMatchObject({ model: 'MiniMax-M4', output_config: { effort: 'medium' } })
  expect(requests[1].body.messages).toEqual(expect.arrayContaining([
    { role: 'assistant', content: [thinking, call] },
    expect.objectContaining({ role: 'user', content: [expect.objectContaining({ type: 'tool_result', tool_use_id: call.id, content: 'fixture' })] }),
  ]))
})

it('keeps a native effort boundary in same-model history without changing tool IDs', async () => {
  const model = modelApi.findModel('claude-sonnet-5-5', 'anthropic')!
  const content = [{ type: 'toolCall' as const, id: 'toolu_test', name: 'read', arguments: { path: 'note.txt' } }]
  const responses = [{
    type: 'message_start',
    message: { id: 'msg_1', type: 'message', role: 'assistant', model: model.id, content: [], usage: { input_tokens: 25, output_tokens: 0 } },
  }, {
    type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: content[0].id, name: 'read', input: content[0].arguments },
  }, { type: 'content_block_stop', index: 0 },
  { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 20 } },
  { type: 'message_stop' }]
  const requests: { messages: unknown[]; output_config?: { effort: string } }[] = []
  const stream = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return new Response(responses.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  } })
  const first = await stream(model, context, { reasoningEffort: 'low' }).result()
  expect(first).toMatchObject({ stopReason: 'toolUse', providerThinkingLevel: 'low' })
  await stream(model, { messages: [...context.messages, first, {
    role: 'toolResult', toolCallId: content[0].id, toolName: 'read', content: [{ type: 'text', text: 'read note' }],
    isError: false, timestamp: 2,
  }] }, { reasoningEffort: 'high' }).result()
  expect(requests[0].messages.at(-1)).toMatchObject({ role: 'system', output_config: { effort: 'low' } })
  expect(requests[1].messages.at(-1)).toMatchObject({ role: 'system', output_config: { effort: 'high' } })
  expect(requests[1].messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ role: 'system', output_config: { effort: 'low' } }),
    expect.objectContaining({ role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ type: 'tool_use', id: content[0].id })]) }),
    expect.objectContaining({ role: 'user', content: expect.arrayContaining([expect.objectContaining({ type: 'tool_result', tool_use_id: content[0].id })]) }),
  ]))
})

it('sends the selected thinking level to Gemini 4 Hydrogen and records the response model', async () => {
  const model = modelApi.findModel('gemini-4-hydrogen', 'google')!
  const sent: unknown[] = []
  vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)).generationConfig.thinkingConfig)
    return response([{
      modelVersion: 'gemini-4-hydrogen',
      candidates: [{ content: { role: 'model', parts: [{ text: 'ok' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 125,
        ...(sent.length === 1 && { cachedContentTokenCount: 0 }) },
    }], false)
  })
  try {
    const run = modelApi.createModelStream(credentials)
    const onProviderResponse = vi.fn(), onProviderStreamEvent = vi.fn()
    const low = await run(model, context, { reasoningEffort: 'low', onProviderResponse, onProviderStreamEvent }).result()
    expect(onProviderResponse).not.toHaveBeenCalled()
    expect(onProviderStreamEvent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ modelVersion: 'gemini-4-hydrogen' }))
    const high = await run(model, context, { reasoningEffort: 'high' }).result()
    expect(sent).toEqual([
      { includeThoughts: true, thinkingLevel: 'LOW' },
      { includeThoughts: true, thinkingLevel: 'HIGH' },
    ])
    expect(low).toMatchObject({ model: 'gemini-4-hydrogen', responseModel: 'gemini-4-hydrogen', stopReason: 'stop' })
    expect(high.responseModel).toBe(low.responseModel)
    expect(low.usage).toEqual({ input: 120, output: 5, total: 125, cacheRead: 0 })
    expect(high.usage).toEqual({ input: 120, output: 5, total: 125 })
  } finally { vi.unstubAllGlobals() }
})

it('times out a Gemini request waiting for HTTP headers using one attempt', async () => {
  vi.useFakeTimers()
  const model = modelApi.findModel('gemini-3.7-flash', 'google')!
  const started = Promise.withResolvers<AbortSignal>()
  const fetcher = vi.fn((_url: string, { signal }: RequestInit) => {
    started.resolve(signal!)
    return new Promise<Response>((_resolve, reject) => {
      signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })
    })
  })
  vi.stubGlobal('fetch', fetcher)
  try {
    const stream = modelApi.createModelStream(credentials)(model, context)
    const result = consume(stream)
    const signal = await started.promise
    await vi.advanceTimersByTimeAsync(299_999)
    expect(signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    const settled = await result
    expect(signal.aborted).toBe(true)
    expect(fetcher).toHaveBeenCalledTimes(1)
    expect(settled.events.map(event => event.type)).toEqual(['error'])
    expect(settled.result).toMatchObject({ stopReason: 'error', failure: { kind: 'timeout' } })
  } finally { vi.unstubAllGlobals() }
})

it.each([
  [418, undefined, 'http-error'],
  [503, undefined, 'unavailable'],
  [429, 'insufficient_quota', 'quota'],
  [503, 'server_is_overloaded', 'overloaded'],
] as const)('keeps safe failure evidence from HTTP %s (%s)', async (status, code, kind) => {
  const received = Date.now()
  const fetcher = vi.fn(async () => new Response(JSON.stringify({ error: { code, message: 'private test-private-key' } }), {
    status, headers: { 'content-type': 'application/json', 'retry-after': '120' },
  }))
  const { result } = await consume(modelApi.createModelStream(credentials, { fetch: fetcher })(selected, context))
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(result.failure).toMatchObject({ kind, ...(kind === 'http-error' && { status }) })
  if (kind !== 'quota') expect(result.failure?.retryAt).toBeGreaterThanOrEqual(received + 120_000)
  expect(JSON.stringify(result)).not.toContain('test-private-key')
})

it('distinguishes a confirmed connection refusal from a general model request failure', async () => {
  for (const [error, kind] of [[Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }), 'connection'],
    [new Error('upstream did not explain'), 'request-error']] as const) {
    const fetcher = vi.fn(async () => { throw new TypeError('fetch failed', { cause: error }) })
    const { result } = await consume(modelApi.createModelStream(credentials, { fetch: fetcher })(selected, context))
    expect(result.failure).toEqual({ kind })
    expect(fetcher).toHaveBeenCalledTimes(1)
  }
})

const responsesText = [
  { type: 'response.output_item.added', output_index: 0, item: { id: 'message', type: 'message', role: 'assistant', content: [], status: 'in_progress' } },
  { type: 'response.content_part.added', output_index: 0, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } },
  { type: 'response.output_text.delta', output_index: 0, content_index: 0, delta: 'partial' },
]
const routes = [
  [selected, [messagesStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: 'partial' })]],
  [modelApi.findModel('chat-latest', 'openai')!, responsesText],
  [modelApi.findModel('kimi-k3', 'moonshotai-cn')!, [chunk({ content: 'partial' })]],
  [modelApi.findModel('claude-sonnet-5-5', 'anthropic')!, [
    { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 1, output_tokens: 0 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'partial' } },
  ]],
  [modelApi.findModel('gemini-4-hydrogen', 'google')!, [
    { candidates: [{ content: { role: 'model', parts: [{ text: 'partial' }] } }] },
  ]],
  [modelApi.findModel('codestral-2508', 'mistral')!, [chunk({ content: 'partial' })]],
] as const

function writeSse(res: ServerResponse, items: readonly unknown[]) {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  for (const item of items) {
    const { type } = item as { type?: string }
    if (type) res.write('event: ' + type + '\n')
    res.write('data: ' + JSON.stringify(item) + '\n\n')
  }
}

it.each(routes.map(([model, frames]) => ({ model, frames })))('$model.provider [$model.api] classifies refused connections, 503, clean EOF and reset with one request per attempt', async ({ model, frames }) => {
  let requests = 0
  let fault: '503' | 'eof' | 'reset' = '503'
  let response: ServerResponse | undefined
  const server = createServer((req, res) => {
    req.resume()
    requests++
    response = res
    if (fault === '503') {
      res.writeHead(503, { 'retry-after': '120', 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: { code: 503, message: 'service temporary test-private-key' } }))
      return
    }
    writeSse(res, frames)
    if (fault === 'eof') res.end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  const run = modelApi.createModelStream(credentials, { baseURL })
  try {
    const { result } = await consume(run(model, context))
    expect(result.failure?.kind).toBe('unavailable')
    if (model.provider === 'google') expect(result.failure?.retryAt).toBeUndefined()
    else expect(result.failure?.retryAt).toBeGreaterThan(Date.now() + 115_000)
    expect(JSON.stringify(result)).not.toContain('test-private-key')
    expect(requests).toBe(1)
    fault = 'eof'
    const eof = await consume(run(model, context))
    expect(eof.events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'partial' }))
    expect(eof.result.failure).toEqual({ kind: 'stream-ended' })
    expect(requests).toBe(2)
    fault = 'reset'
    const stream = run(model, context)
    for await (const event of stream) {
      if (event.type === 'text_delta') response!.socket!.resetAndDestroy()
    }
    expect((await stream.result()).failure).toEqual({ kind: 'connection-reset' })
    expect(requests).toBe(3)
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
  const fetcher = vi.fn(globalThis.fetch)
  if (model.provider === 'google') vi.stubGlobal('fetch', fetcher)
  try {
    const failed = await consume(modelApi.createModelStream(credentials, { baseURL, ...(model.provider !== 'google' && { fetch: fetcher }) })(model, context))
    expect(failed.result.failure).toEqual({ kind: 'connection' })
    expect(fetcher).toHaveBeenCalledTimes(1)
  } finally { vi.unstubAllGlobals() }
}, 10_000)

it('classifies a Responses failure event with no code, and a local exception before sending', async () => {
  const model = modelApi.findModel('chat-latest', 'openai')!
  const fetcher = vi.fn(async () => response([{ type: 'response.failed' }], false))
  const run = modelApi.createModelStream(credentials, { fetch: fetcher })
  expect((await consume(run(model, context))).result.failure).toEqual({ kind: 'response-error' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  const badContext = { get messages(): never { throw new Error('local private test-private-key') } }
  const prepared = await consume(run(model, badContext))
  expect(prepared.result.failure).toEqual({ kind: 'unknown' })
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(prepared.result)).not.toContain('test-private-key')
})

it.each([
  ['60', 60_000],
  ['Mon, 16 Nov 2026 08:00:02 GMT', 2000],
  ['Mon, 16 Nov 2026 07:00:00 GMT', 0],
  ['1.5', undefined],
  ['-3', undefined],
  ['9999999999999999999', undefined],
] as const)('normalizes Retry-After %s from the time the model response arrived', async (header, offset) => {
  vi.useFakeTimers({ toFake: ['Date'] })
  const now = Date.parse('2026-11-16T08:00:00Z')
  vi.setSystemTime(now)
  const run = modelApi.createModelStream(credentials, { fetch: async () => new Response('{}', {
    status: 429, headers: { 'retry-after': header },
  }) })
  const { result } = await consume(run(selected, context))
  expect(result.failure?.kind).toBe('rate-limit')
  expect(result.failure?.retryAt).toBe(offset === undefined ? undefined : now + offset)
})

it('classifies a socket closed after sending the Gemini request and before response headers', async () => {
  let requests = 0
  const server = createServer(request => {
    requests++
    request.once('end', () => request.socket.end())
    request.resume()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const baseURL = 'http://127.0.0.1:' + (server.address() as { port: number }).port
  try {
    const model = modelApi.findModel('gemini-3.7-flash', 'google')!
    const { events, result } = await consume(modelApi.createModelStream(credentials, { baseURL })(model, context))
    expect(requests).toBe(1)
    expect(events.map(event => event.type)).toEqual(['error'])
    expect(result.failure).toEqual({ kind: 'connection-reset' })
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})

it.each([selected, modelApi.findModel('kimi-k3', 'moonshotai-cn')!])('observes HTTP metadata and raw chunks before consumption for $provider', async model => {
  const timeline: string[] = []
  const messages = model.api === 'anthropic-messages'
  const messagesPackets = [messagesStart(), blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: '早' }),
    blockDelta(0, { type: 'text_delta', text: '上' }), blockStop(0), ...messagesEnd()]
  const chatPackets = [chunk({ content: '早' }), chunk({ content: '上' }), chunk({}, 'stop')]
  const packets = messages ? messagesPackets : chatPackets
  const frames = messages ? messagesPackets.map(messagesSse).join('') : chatPackets.map(packet => `data: ${JSON.stringify(packet)}\n\n`).join('') + 'data: [DONE]\n\n'
  const body = new ReadableStream<Uint8Array>({
    pull(reader) {
      timeline.push('body')
      reader.enqueue(encoder.encode(frames))
      reader.close()
    },
  }, { highWaterMark: 0 })
  const metadata = vi.fn(async () => { timeline.push('http') })
  const raw: unknown[] = []
  const stream = modelApi.createModelStream(credentials, { fetch: async () => new Response(body, { headers: {
    'content-type': 'text/event-stream', 'x-test-observation': 'present',
  } }) })(model, context, {
    onProviderResponse: metadata,
    onProviderStreamEvent: async packet => { raw.push(packet); timeline.push('raw:' + raw.length) },
  })
  for await (const event of stream) if (event.type === 'text_delta') timeline.push('text:' + event.delta)
  expect(await stream.result()).toMatchObject({ stopReason: 'stop', content: [{ text: '早上' }] })
  expect(metadata).toHaveBeenCalledExactlyOnceWith({ status: 200, headers: {
    'content-type': 'text/event-stream', 'x-test-observation': 'present',
  } })
  expect(raw).toEqual(packets)
  expect(timeline.slice(0, 2)).toEqual(['http', 'body'])
  expect(timeline.indexOf(messages ? 'raw:3' : 'raw:1')).toBeLessThan(timeline.indexOf('text:早'))
  expect(timeline.indexOf(messages ? 'raw:4' : 'raw:2')).toBeLessThan(timeline.indexOf('text:上'))
})

it('takes a per-delta snapshot for message Hooks even when the consumer is behind', async () => {
  const stream = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
    blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: '早' }), blockDelta(0, { type: 'text_delta', text: '上' }), blockStop(0), ...messagesEnd(),
  ]) })(selected, context, { snapshotPartials: true })
  await stream.result()
  const { events } = await consume(stream)
  expect(events.flatMap(event => event.type === 'text_delta' ? [[event.delta, event.partial.content[0]]] : [])).toEqual([
    ['早', { type: 'text', text: '早' }], ['上', { type: 'text', text: '早上' }],
  ])
})

const readTool = { name: 'read', description: 'Read a file.', parameters: Type.Object({ path: Type.String() }) }
const issueTool = { name: 'issue_read', description: 'Read a ticket.', parameters: Type.Object({ id: Type.Number() }) }
const issueV2 = { ...issueTool, description: 'Read an issue.' }
const opening: modelApi.SystemMessage = {
  role: 'system', snapshot: true, content: 'Session instructions.', sections: { rules: '<rules>Original rules.</rules>' },
  toolsAdded: [readTool], timestamp: 0,
}
const added: modelApi.SystemMessage = { role: 'system', content: '', toolsAdded: [issueTool], timestamp: 4 }
const removed: modelApi.SystemMessage = { role: 'system', content: '', toolsRemoved: [{ name: issueTool.name }], timestamp: 7 }
const enableIssue = { type: 'tool_addition', tool: { type: 'tool_reference', name: issueTool.name } }

function callHistory(model: ModelInfo, tool: modelApi.Tool, id: string): modelApi.ModelMessage[] {
  return [
    { role: 'assistant', model: model.id, api: model.api, provider: model.provider, stopReason: 'toolUse', timestamp: 2,
      content: [{ type: 'toolCall', id, name: tool.name, arguments: {} }] },
    { role: 'toolResult', toolCallId: id, toolName: tool.name, content: [{ type: 'text', text: 'Historical result' }], isError: false, timestamp: 3 },
  ]
}

type RequestBody = {
  system?: { type: string; text: string; cache_control?: unknown }[]
  tools?: Record<string, unknown>[]
  messages: WireMessage[]
}

function messageBlocks(request: RequestBody, role?: string) {
  return request.messages.filter(message => !role || message.role === role)
    .flatMap(message => typeof message.content === 'string' ? [] : message.content)
}

const inputWithOpening = [opening, ...context.messages]

it('anchors Flash activation to the right tool batch when call IDs repeat', async () => {
  let request!: RequestBody
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    request = JSON.parse(String(init?.body))
    return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
  } })
  const firstBatch = callHistory(selected, readTool, '1')
  const secondBatch = callHistory(selected, readTool, '1')
  const followup = { role: 'user' as const, content: 'Follow-up after the second batch.', timestamp: 5 }
  await run(selected, { messages: [...inputWithOpening, ...firstBatch, ...context.messages, ...secondBatch, added, followup] }).result()

  expect(request.messages.map(message => message.role)).toEqual(['user', 'assistant', 'user', 'user', 'assistant', 'user', 'system', 'user'])
  expect(request.messages[2].content).toMatchObject([toolResultBlock('1', 'Historical result')])
  expect(request.messages.slice(-3)).toMatchObject([
    { role: 'user', content: [toolResultBlock('1', 'Historical result')] },
    { role: 'system', content: [enableIssue] },
    { role: 'user', content: [{ type: 'text', text: followup.content }] },
  ])
})

it('keeps Flash activation after the original batch when Pi rewrites an OpenAI Responses call ID', async () => {
  let request!: RequestBody
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    request = JSON.parse(String(init?.body))
    return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
  } })
  const responses = modelApi.findModel('chat-latest', 'openai')!
  const id = 'call_search|fc_' + 'a'.repeat(80)
  const followup = { role: 'user' as const, content: 'Follow-up after the search.', timestamp: 5 }
  const search = { ...readTool, name: 'tool_search' }
  await run(selected, { messages: [...inputWithOpening, ...callHistory(selected, readTool, 'earlier'),
    ...context.messages, ...callHistory(responses, search, id), added, followup] }).result()

  const rewrittenId = 'call_search_fc_' + 'a'.repeat(49)
  expect(request.messages.slice(-4)).toMatchObject([
    { role: 'assistant', content: [{ type: 'tool_use', id: rewrittenId, name: 'tool_search' }] },
    { role: 'user', content: [toolResultBlock(rewrittenId, 'Historical result')] },
    { role: 'system', content: [enableIssue] },
    { role: 'user', content: [{ type: 'text', text: followup.content }] },
  ])
})

it('04, 11, 17: Claude keeps the opening and natively adds, replaces and removes tools in history', async () => {
  const claude = modelApi.findModel('claude-sonnet-5-5', 'anthropic')!
  const requests: RequestBody[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
  } })
  const original = [...inputWithOpening, ...callHistory(claude, readTool, 'toolu_read')]
  const withAddition = [...original, added]
  const withCall = [...withAddition, ...callHistory(claude, issueTool, 'toolu_issue'), ...context.messages]
  const replacement = { ...removed, toolsAdded: [issueV2] }
  const schemaChange = { ...replacement, toolsAdded: [{ ...issueV2, parameters: Type.Object({ ticket_code: Type.String() }) }] }
  for (const messages of [original, withAddition, [...withCall, replacement], [...withCall, replacement, removed], [...withCall, schemaChange]]) {
    const result = await run(claude, { messages }, { cacheRetention: 'long', sessionId: 'claude-session' }).result()
    expect(result.stopReason).toBe('stop')
  }
  for (const payload of requests) {
    expect(payload.system).toEqual(requests[0].system)
    expect(payload.tools).toEqual(requests[0].tools)
  }
  expect(requests[0].system?.[0]).toMatchObject({ cache_control: { type: 'ephemeral', ttl: '1h' } })
  expect(requests[0].tools?.map(tool => tool.name)).toContain('read')
  expect(requests[0].tools?.map(tool => tool.name)).not.toContain('issue_read')
  const additions = (request: RequestBody) => messageBlocks(request, 'system').filter(block => block.type === 'tool_addition')
  const definition = (description: string) => ({ type: 'tool_addition', tool: { type: 'tool_definition',
    definition: { name: 'issue_read', description, input_schema: { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] } } } })
  expect(additions(requests[1])).toMatchObject([definition(issueTool.description)])
  expect(additions(requests[2])).toMatchObject([definition(issueTool.description), definition(issueV2.description)])
  expect(messageBlocks(requests[3], 'system').filter(block => block.type === 'tool_removal')).toMatchObject([
    { type: 'tool_removal', tool: { type: 'tool_reference', name: 'issue_read' } },
  ])
  expect(messageBlocks(requests[3], 'assistant')).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'toolu_issue' }))
  expect(messageBlocks(requests[3], 'user')).toContainEqual(expect.objectContaining({ type: 'tool_result', tool_use_id: 'toolu_issue' }))
  expect(additions(requests[4]).at(-1)).toMatchObject({ tool: { definition: {
    name: issueV2.name, description: issueV2.description, input_schema: { required: ['ticket_code'], properties: { ticket_code: { type: 'string' } } },
  } } })
})

it('05, 12, 17, 34: Flash loads after results and rebuilds stale tool definitions while keeping session routing', async () => {
  const requests: { body: RequestBody; sessionId: string | null }[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    requests.push({ body: JSON.parse(String(init?.body)), sessionId: new Headers(init?.headers).get('x-deepseek-harness-session-id') })
    return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
  } })
  const original = [...inputWithOpening, ...callHistory(selected, readTool, 'read-1')]
  const withAddition = [...original, added]
  const withCall = [...withAddition, ...callHistory(selected, issueTool, 'issue-1'), ...context.messages]
  const updatedSchema = { ...issueV2, parameters: Type.Object({ ticket_code: Type.String() }) }
  for (const messages of [original, withAddition, withAddition, [...withCall, removed],
    [...withCall, { ...added, toolsAdded: [issueV2] }], [...withCall, { ...added, toolsAdded: [updatedSchema] }]]) {
    expect(await run(selected, { messages }, { cacheRetention: 'long', sessionId: 'flash-session' }).result()).toMatchObject({ stopReason: 'stop' })
  }
  await run(selected, { messages: inputWithOpening }, { cacheRetention: 'none', sessionId: 'auxiliary' }).result()
  const [before, enabled, replay, deleted, updated, replacedSchema] = requests.map(request => request.body)
  expect(requests.map(request => request.sessionId)).toEqual([...Array(6).fill('flash-session'), 'auxiliary'])
  for (const { body } of requests) {
    expect(body.system).toEqual(before.system)
    expect(JSON.stringify(body)).not.toContain('cache_control')
  }
  expect(enabled.tools).toMatchObject([before.tools![0], { name: 'issue_read', description: issueTool.description,
    input_schema: issueTool.parameters, defer_loading: true }])
  expect(enabled.messages.slice(0, before.messages.length)).toEqual(before.messages)
  expect(enabled.messages.slice(-2)).toMatchObject([
    { role: 'user', content: [toolResultBlock('read-1', 'Historical result')] },
    { role: 'system', content: [enableIssue] },
  ])
  expect(enabled).toEqual(replay)
  expect(deleted.tools).toEqual(before.tools)
  expect(updated.tools).toMatchObject([before.tools![0], { name: 'issue_read', description: issueV2.description, input_schema: issueV2.parameters }])
  expect(updated.tools?.[1]).not.toHaveProperty('defer_loading')
  expect(replacedSchema.tools).toMatchObject([before.tools![0], { name: issueTool.name, input_schema: updatedSchema.parameters }])
  for (const body of [deleted, updated, replacedSchema]) {
    expect(messageBlocks(body).filter(block => block.type === 'tool_addition')).toEqual([])
    expect(messageBlocks(body, 'assistant')).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'issue-1' }))
    expect(messageBlocks(body, 'user')).toContainEqual(expect.objectContaining({ type: 'tool_result', tool_use_id: 'issue-1' }))
  }
})

it('30, 32 model layer: Flash removes stale MCP disclosures and restores write access against the read-only opening', async () => {
  const edit = { name: 'edit', description: 'Edit a file.', parameters: Type.Object({}) }
  const readonly: modelApi.SystemMessage = { ...opening, content: 'Read-only session.', sections: {} }
  const messages = [{ ...opening, sections: { mcp: '<mcp_servers>Old server.</mcp_servers>' }, toolsAdded: [readTool, edit] },
    ...context.messages, ...callHistory(selected, edit, 'old-edit'), added,
    ...callHistory(selected, issueTool, 'old-mcp'), readonly, ...context.messages]
  const requests: RequestBody[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return messagesResponse([messagesStart(), ...textFrames('ok'), ...messagesEnd()])
  } })
  await run(selected, { messages }).result()
  await run(selected, { messages: [...messages, { role: 'system', content: '', timestamp: 7,
    sections: { writes: '<writes>Use edit for file changes.</writes>' }, toolsAdded: [edit] }] }).result()
  expect(requests[0].system).toEqual([{ type: 'text', text: 'Read-only session.' }])
  expect(requests[0].tools?.map(tool => tool.name)).toEqual([readTool.name])
  expect(messageBlocks(requests[0], 'system')).toEqual([])
  expect(messageBlocks(requests[0], 'assistant')).toContainEqual(expect.objectContaining({ type: 'tool_use', id: 'old-mcp' }))
  expect(messageBlocks(requests[0], 'user')).toContainEqual(expect.objectContaining({ type: 'tool_result', tool_use_id: 'old-mcp' }))
  expect(requests[1].system).toEqual(requests[0].system)
  expect(requests[1].messages.slice(0, -1)).toEqual(requests[0].messages)
  expect(requests[1].tools).toMatchObject([requests[0].tools![0], { name: 'edit', defer_loading: true }])
  expect(requests[1].messages.at(-1)).toMatchObject({ role: 'system', content: [
    { type: 'text', text: expect.stringContaining('Use edit for file changes.') },
    { type: 'tool_addition', tool: { type: 'tool_reference', name: 'edit' } },
  ] })
})

it('36, 37: DeepSeek Pro folds Flash history into current tools and named prompt sections', async () => {
  const pro = modelApi.findModel('deepseek-v4-pro')!
  const requests: RequestBody[] = []
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    requests.push(JSON.parse(String(init?.body)))
    return response([chunk({ content: 'ok' }), chunk({}, 'stop')])
  } })
  const enabled = [...inputWithOpening, added, ...callHistory(selected, issueTool, 'flash-issue'), ...context.messages,
    { role: 'system' as const, content: '', sections: { rules: '<rules>New rules.</rules>' }, timestamp: 6 }]
  for (const messages of [enabled, [...enabled, removed]]) {
    expect(await run(pro, { messages }, { reasoningEffort: 'max' }).result()).toMatchObject({ stopReason: 'stop' })
  }
  expect(requests.map(body => body.tools?.map(tool => recordToolName(tool)))).toEqual([['read', 'issue_read'], ['read']])
  for (const body of requests) {
    expect(body.messages.filter(message => message.role === 'system')).toMatchObject([
      { content: 'Session instructions.\n\n<rules>New rules.</rules>' },
    ])
    expect(body.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: 'assistant', tool_calls: [expect.objectContaining({ id: 'flash-issue' })] }),
      expect.objectContaining({ role: 'tool', tool_call_id: 'flash-issue' }),
    ]))
    expect(JSON.stringify(body)).not.toMatch(/tool_addition|tool_removal|defer_loading|Original rules/)
  }
})

function recordToolName(tool: Record<string, unknown>) {
  return (tool.function as { name: string }).name
}

it.each([
  [{ input_tokens: 300, cache_read_input_tokens: 600, cache_creation_input_tokens: 100, output_tokens: 15 },
    { input: 1000, cacheRead: 600, cacheWrite: 100, output: 15 }],
  [{ input_tokens: 400, cache_read_input_tokens: 600, cache_creation_input_tokens: 0, output_tokens: 0 },
    { input: 1000, cacheRead: 600, cacheWrite: 0, output: 0 }],
  [{ input_tokens: 120 }, { input: 120 }],
  [{ input_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }, { input: 120, cacheRead: 0, cacheWrite: 0 }],
  [{ input_tokens: 0, cache_read_input_tokens: 0, total_tokens: 0 }, { input: 0, cacheRead: 0, total: 0 }],
])('38, 39: projects Messages raw usage %j', async (raw, expected) => {
  const onRequestSettled = vi.fn()
  const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(raw as Record<string, number>), ...messagesEnd()]) })
  expect((await run(selected, context, { onRequestSettled }).result()).usage).toEqual(expected)
  expect(onRequestSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ usage: expected, stopReason: 'stop' }))
})

it.each([
  [{ prompt_tokens: 1000, prompt_cache_hit_tokens: 600 }, { completion_tokens: 20, total_tokens: 1020 }, { input: 1000, cacheRead: 600, output: 20, total: 1020 }],
  [{ prompt_tokens: 1000, prompt_tokens_details: { cached_tokens: 600, cache_write_tokens: 100 } },
    { completion_tokens: 20, prompt_tokens_details: { cached_tokens: 0 } }, { input: 1000, cacheRead: 0, cacheWrite: 100, output: 20 }],
  [{ prompt_tokens: 0, cached_tokens: 0 }, { completion_tokens: 0, total_tokens: 0 }, { input: 0, cacheRead: 0, output: 0, total: 0 }],
])('38, 39: merges DeepSeek Pro usage frames without adding cached input twice', async (first, last, expected) => {
  const pro = modelApi.findModel('deepseek-v4-pro')!
  const run = modelApi.createModelStream(credentials, { fetch: async () => response([
    { ...chunk({ content: 'ok' }), usage: first },
    { ...chunk({}, 'stop'), usage: last },
  ]) })
  expect((await run(pro, context).result()).usage).toEqual(expected)
})

it.each([
  ['text', blockStart(0, { type: 'text', text: '' }), blockDelta(0, { type: 'text_delta', text: '' }), blockDelta(0, { type: 'text_delta', text: 'Hello' })],
  ['thinking', blockStart(0, { type: 'thinking', thinking: '', signature: '' }), blockDelta(0, { type: 'thinking_delta', thinking: '' }), blockDelta(0, { type: 'thinking_delta', thinking: 'Consider' })],
  ['tool call', { type: 'ping' }, { type: 'ping' }, toolStart(0, 'read-call', 'read')],
] as const)('measures the first nonempty %s fragment from dispatch', async (kind, start, empty, fragment) => {
  vi.useFakeTimers({ toFake: ['Date', 'performance'] })
  vi.setSystemTime(1000)
  const onRequestSettled = vi.fn()
  const run = modelApi.createModelStream({ readApiKey: async () => {
    vi.advanceTimersByTime(400)
    return 'test-private-key'
  } }, { fetch: async () => {
    vi.advanceTimersByTime(200)
    return messagesResponse([messagesStart({ input_tokens: 120 }), start, empty, fragment, blockStop(0), ...messagesEnd()])
  } })
  expect((await run(selected, context, { onRequestSettled, onProviderStreamEvent: () => {
    vi.advanceTimersByTime(100)
  } }).result()).stopReason).toBe('stop')
  const firstOutputAt = kind === 'tool call' ? 1700 : 1900
  expect(onRequestSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    id: expect.any(String), startedAt: 1400, firstOutputAt, endedAt: firstOutputAt + 400, durationMs: firstOutputAt - 1000,
    usage: { input: 120 }, stopReason: 'stop',
  }))
})

it('settles only dispatched calls, keeping reported usage on cancellation and using a fresh ID on retry', async () => {
  const controller = new AbortController()
  const onRequestSettled = vi.fn<(request: modelApi.ModelRequest) => void>()
  const fetcher = vi.fn(async () => messagesResponse([
    messagesStart({ input_tokens: 100, cache_read_input_tokens: 0 }), ...textFrames('Hello'), ...messagesEnd(),
  ]))
  const run = modelApi.createModelStream(credentials, { fetch: fetcher })
  const aborted = AbortSignal.abort()
  await run(selected, context, { signal: aborted, onRequestSettled }).result()
  expect(fetcher).not.toHaveBeenCalled()
  expect(onRequestSettled).not.toHaveBeenCalled()
  const option = { onRequestSettled, sessionId: 'conversation' }
  const canceled = await run(selected, context, { ...option, signal: controller.signal, onProviderStreamEvent: value => {
    if ((value as MessagesEvent).type === 'message_start') controller.abort()
  } }).result()
  fetcher.mockImplementationOnce(async () => new Response('{}', { status: 500 }))
  const failed = await run(selected, context, option).result()
  const finished = await run(selected, context, option).result()
  expect([canceled.stopReason, failed.stopReason, finished.stopReason]).toEqual(['aborted', 'error', 'stop'])
  const [first, second, last] = onRequestSettled.mock.calls.map(([request]) => request)
  expect(new Set([first.id, second.id, last.id]).size).toBe(3)
  expect(onRequestSettled.mock.calls.map(([request]) => request.sessionId)).toEqual(Array(3).fill('conversation'))
  expect(first).toMatchObject({ stopReason: 'aborted', usage: { input: 100, cacheRead: 0 } })
  expect(first.firstOutputAt).toBeUndefined()
  expect(second).toMatchObject({ stopReason: 'error', usage: undefined, firstOutputAt: undefined })
  expect(last).toMatchObject({ stopReason: 'stop', usage: { input: 100, cacheRead: 0 }, firstOutputAt: expect.any(Number) })
})

it('settles both HTTP requests when Pi downgrades a rejected Claude strict tool declaration', async () => {
  const claude = modelApi.findModel('claude-sonnet-5-5', 'anthropic')!
  const calls: RequestBody[] = []
  const onRequestSettled = vi.fn<(request: modelApi.ModelRequest) => void>()
  const run = modelApi.createModelStream(credentials, { fetch: async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)))
    if (calls.length === 1) return new Response(JSON.stringify({
      type: 'error', error: { type: 'invalid_request_error', message: 'The compiled grammar is too large' },
    }), { status: 400, headers: { 'content-type': 'application/json' } })
    return messagesResponse([messagesStart({ input_tokens: 25 }), ...textFrames('ok'), ...messagesEnd()])
  } })
  const tools = [{ ...readTool, constrainedSampling: { type: 'json_schema', strict: 'prefer' } as const }]
  expect((await run(claude, { ...context, tools }, { onRequestSettled }).result()).stopReason).toBe('stop')
  expect(calls).toHaveLength(2)
  expect(calls[0].tools?.[0]).toHaveProperty('strict', true)
  expect(calls[1].tools?.[0]?.strict).not.toBe(true)
  const [rejected, accepted] = onRequestSettled.mock.calls.map(([request]) => request)
  expect(rejected).toMatchObject({ stopReason: 'error', usage: undefined })
  expect(accepted).toMatchObject({ stopReason: 'stop', usage: { input: 25 } })
  expect(rejected.id).not.toBe(accepted.id)
  expect(rejected.endedAt).toBeLessThanOrEqual(accepted.startedAt)
})

it('tracks actual Gemini HTTP dispatches and keeps cached token reports distinct from omission', async () => {
  const server = createServer((request, response) => {
    request.resume()
    request.on('end', () => {
      response.setHeader('content-type', 'text/event-stream')
      const read = request.url?.includes('gemini-4-hydrogen') ? { cachedContentTokenCount: 0 } : {}
      for (const data of [
        { usageMetadata: { promptTokenCount: 120, ...read }, candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] } }] },
        { usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 125 }, candidates: [{ finishReason: 'STOP' }] },
      ]) {
        response.write('data: ' + JSON.stringify(data) + '\n\n')
      }
      response.end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const baseURL = 'http://127.0.0.1:' + (server.address() as { port: number }).port
    const run = modelApi.createModelStream(credentials, { baseURL })
    const modelIds = ['gemini-4-hydrogen', 'gemini-3.7-flash']
    await Promise.all(modelIds.map(async (modelId, index) => {
      const model = modelApi.findModel(modelId, 'google')!
      const onRequestSettled = vi.fn()
      const result = await run(model, context, { sessionId: modelId, onRequestSettled }).result()
      const expected = { input: 120, output: 5, total: 125, ...(index === 0 && { cacheRead: 0 }) }
      expect(result.usage).toEqual(expected)
      expect(onRequestSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        model: modelId, sessionId: modelId, startedAt: expect.any(Number), firstOutputAt: expect.any(Number), usage: expected,
      }))
    }))
  } finally {
    server.closeAllConnections()
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  }
})
