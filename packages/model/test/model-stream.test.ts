import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Credentials } from '@agent-learning/credentials'
import type { AssistantMessage as PiMessage } from '@earendil-works/pi-ai'
import { builtinProviders } from '@earendil-works/pi-ai/providers/all'
import { createAssistantMessageEventStream } from '@earendil-works/pi-ai/utils/event-stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Type } from 'typebox'
import { getGlobalDispatcher, MockAgent, setGlobalDispatcher } from 'undici'
import * as modelApi from '../src/index.js'
import type { ModelInfo } from '../src/index.js'
import { parseToolArguments } from '../src/tool-arguments.js'

const selected = modelApi.findModel('claude-sonnet-5-5', 'anthropic')!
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

const fixtures: string[] = []
afterEach(async () => {
  vi.useRealTimers()
  await Promise.all(fixtures.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe('Anthropic Messages', () => {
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
    const tail = requests[0].slice(expected.length).filter(message => message.role !== 'system')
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
    expect(payload!.tools).toMatchObject([expect.objectContaining({
      name: 'lookup', description: 'Find a record by key',
      input_schema: { type: 'object', properties: { key: { type: 'string' }, count: { type: 'number' } }, required: ['key'] },
    }), expect.objectContaining({ defer_loading: true })])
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
    const found = modelApi.findModel(selected.id, selected.provider)!
    expect(found).toMatchObject(selected)
    found.name = 'changed'
    expect(modelApi.findModel(selected.id, selected.provider)!.name).toBe('Claude Sonnet 5.5')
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
    expect(new URL(requests[0].url)).toMatchObject({ origin: 'https://api.anthropic.com', pathname: '/v1/messages' })
    expect(requestKey(requests[0].init)).toBe('test-private-key')
    const payload = JSON.parse(requests[0].init.body as string)
    expect(payload).toMatchObject({ model: selected.id, stream: true, max_tokens: 65_536 })
    expect(JSON.stringify(payload.system)).toContain('system instruction')
    expect(payload.messages.map((message: { role: string }) => message.role)).toEqual(['user', 'assistant', 'user', 'system'])
    expect(payload.messages[1].content).toEqual([{ type: 'text', text: 'old reply' }])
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
    const [tail, stop] = messagesEnd()
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([
      messagesStart({ input_tokens: 3, cache_read_input_tokens: 2 }), ...textFrames('answer'),
      { ...tail, usage: { output_tokens: 1, input_tokens: null, cache_read_input_tokens: null } }, stop,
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
    [' \t\n ', {}],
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
    expect(providers).toEqual(['anthropic', 'anthropic'])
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

  it('preserves both Messages tool blocks with duplicate IDs for the Agent', async () => {
    const run = modelApi.createModelStream(credentials, { fetch: async () => messagesResponse([messagesStart(),
      toolStart(0, 'same', 'read'), blockStop(0), toolStart(1, 'same', 'write'), blockStop(1), ...messagesEnd('tool_use'),
    ]) })
    const { events, result } = await consume(run(selected, context))
    expect(result.stopReason).toBe('toolUse')
    expect(result.content).toMatchObject([{ id: 'same', name: 'read' }, { id: 'same', name: 'write' }])
    expect(events.filter(event => event.type === 'toolcall_end')).toHaveLength(2)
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
    const requests: RequestBody[] = []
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
    expect(requests[1].messages.filter(message => message.role !== 'system')).toMatchObject([
      { role: 'user' },
      { role: 'assistant', content: [{ type: 'thinking', thinking: 'decide to read', signature: 'tool-signature' }, { type: 'tool_use', id: 'read-1', input: { path: 'notes.txt' } }] },
      { role: 'user', content: [toolResultBlock('read-1', 'file content')] },
    ])
    expect(requests[2]).toHaveProperty('tools')
    expect(requests[2].messages.filter(message => message.role !== 'system')).toMatchObject([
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

it('replays uploaded and tool-result images across protocols', async () => {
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
    { role: 'assistant', content: [{ type: 'tool_use', id: 'read-img', name: 'read', input: { path: 'photo.png' } }] },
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
  const directory = await mkdtemp(join(tmpdir(), 'si-minimax-'))
  fixtures.push(directory)
  const filename = join(directory, 'models.json')
  const store = new Credentials(join(directory, 'auth.json'))
  await store.saveApiKey('minimax-cn', 'minimax-test-key')
  await writeFile(filename, JSON.stringify({ providers: { 'minimax-cn': { models: [{
    id: 'MiniMax-M4', contextWindow: 1_000_000, maxTokens: 262_144, reasoning: true,
    thinkingLevelMap: { off: null, minimal: null, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    compat: { forceAdaptiveThinking: true },
  }] } } }), { mode: 0o600 })
  const registry = new modelApi.ModelRegistry({ filename, credentials: store })
  await registry.reload()
  const model = registry.findModel('minimax-cn', 'MiniMax-M4')!
  expect(model).toBeDefined()
  const thinking = { type: 'thinking', thinking: 'Read the note first.', signature: 'minimax-signature' }
  const call = { type: 'tool_use', id: 'toolu_m4_read', name: 'read', input: { path: 'note.txt' } }
  const requests: { url: URL; body: Record<string, unknown> }[] = []
  const run = modelApi.createModelStream(registry, { fetch: async (url, init) => {
    expect(requestKey(init!)).toBe('minimax-test-key')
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
    expect(onProviderResponse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 200 }))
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
  [modelApi.findModel('deepseek-flash')!, [chunk({ content: 'partial' })]],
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

it.each(routes.map(([model, frames]) => ({ model, frames })))('$model.provider [$model.api] classifies refusal, 503, EOF and a transport reset', async ({ model, frames }) => {
  const payload = frames.map(value => {
    const { type } = value as { type?: string }
    return (type ? `event: ${type}\n` : '') + `data: ${JSON.stringify(value)}\n\n`
  }).join('')
  const reset = Promise.withResolvers<void>()
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ error: { code: 503, message: 'controlled failure test-private-key' } }, {
      status: 503, headers: { 'retry-after': '120' },
    }))
    .mockResolvedValueOnce(new Response(payload, { headers: { 'content-type': 'text/event-stream' } }))
    .mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(encoder.encode(payload))
        await reset.promise
        controller.error(Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }))
      },
    }), { headers: { 'content-type': 'text/event-stream' } }))
    .mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('connect refused'), { code: 'ECONNREFUSED' }) }))
  const run = modelApi.createModelStream(credentials, { fetch: fetcher })
  const { result } = await consume(run(model, context))
  expect(result.failure?.kind).toBe('unavailable')
  expect(result.failure?.retryAt).toBeGreaterThan(Date.now() + 115_000)
  expect(JSON.stringify(result)).not.toContain('test-private-key')
  const eof = await consume(run(model, context))
  expect(eof.events).toContainEqual(expect.objectContaining({ type: 'text_delta', delta: 'partial' }))
  expect(eof.result.failure).toEqual({ kind: 'stream-ended' })
  const stream = run(model, context)
  for await (const event of stream) {
    if (event.type === 'text_delta') reset.resolve()
  }
  expect((await stream.result()).failure).toEqual({ kind: 'connection-reset' })
  expect((await consume(run(model, context))).result.failure).toEqual({ kind: 'connection' })
  expect(fetcher).toHaveBeenCalledTimes(4)
})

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

it('classifies a Gemini transport closing after dispatch and before response headers', async () => {
  const fetcher = vi.fn(async () => {
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('socket closed'), { code: 'UND_ERR_SOCKET' }) })
  })
  const model = modelApi.findModel('gemini-3.7-flash', 'google')!
  const { events, result } = await consume(modelApi.createModelStream(credentials, { fetch: fetcher })(model, context))
  expect(fetcher).toHaveBeenCalledTimes(1)
  expect(events.map(event => event.type)).toEqual(['error'])
  expect(result.failure).toEqual({ kind: 'connection-reset' })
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

it('tracks Gemini SDK fetch dispatches and keeps cached token reports distinct from omission', async () => {
  const fetcher = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
    const read = String(input).includes('gemini-4-hydrogen') ? { cachedContentTokenCount: 0 } : {}
    return response([
      { usageMetadata: { promptTokenCount: 120, ...read }, candidates: [{ content: { role: 'model', parts: [{ text: 'Hello' }] } }] },
      { usageMetadata: { candidatesTokenCount: 3, thoughtsTokenCount: 2, totalTokenCount: 125 }, candidates: [{ finishReason: 'STOP' }] },
    ], false)
  })
  const run = modelApi.createModelStream(credentials, { fetch: fetcher })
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
  expect(fetcher).toHaveBeenCalledTimes(2)
})

it('04: resumes a saved Flash Messages tool turn through the native Chat Completions route', async () => {
  const model = modelApi.findModel('deepseek-flash')!
  const messages: modelApi.ModelMessage[] = [context.messages[0], {
    role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', api: 'anthropic-messages',
    stopReason: 'toolUse', timestamp: 2,
    content: [
      { type: 'thinking', thinking: 'Read the requested file.', thinkingSignature: 'historical-signature' },
      { type: 'toolCall', id: 'old-tool-id', name: 'read', arguments: { path: 'note.txt' } },
    ],
  }, {
    role: 'toolResult', toolCallId: 'old-tool-id', toolName: 'read',
    content: [{ type: 'text', text: 'file contents' }], isError: false, timestamp: 3,
  }]
  const fetcher = vi.fn<typeof fetch>(async () => response([
    chunk({ content: 'continued' }), { ...chunk({}, 'stop'), usage: { prompt_tokens: 10, completion_tokens: 2 } },
  ]))
  const result = await modelApi.createModelStream(credentials, { fetch: fetcher })(model, { messages }).result()
  expect(result).toMatchObject({ api: 'openai-completions', stopReason: 'stop', usage: { input: 10, output: 2 },
    content: [{ type: 'text', text: 'continued' }] })
  expect(fetcher).toHaveBeenCalledTimes(1)
  const [[url, init]] = fetcher.mock.calls
  expect(new URL(String(url))).toMatchObject({ hostname: 'api.deepseek.com', pathname: '/chat/completions' })
  const body = JSON.parse(String(init?.body))
  const call = body.messages.find((message: WireMessage) => message.role === 'assistant')
  expect(call).toMatchObject({ reasoning_content: 'Read the requested file.', tool_calls: [{ id: 'old-tool-id', function: { name: 'read' } }] })
  expect(body.messages).toContainEqual(expect.objectContaining({ role: 'tool', tool_call_id: 'old-tool-id', content: 'file contents' }))
  expect(JSON.stringify(body)).not.toContain('historical-signature')
})

async function customRegistry(api: modelApi.EndpointApi, input?: ['text']) {
  const directory = await mkdtemp(join(tmpdir(), 'si-custom-provider-'))
  fixtures.push(directory)
  const filename = join(directory, 'models.json')
  const store = new Credentials(join(directory, 'auth.json'))
  const definition = { baseUrl: 'http://127.0.0.1:8788/gw/v1/', api,
    headers: { 'x-deployment': 'deployment' }, models: [{ id: 'vendor/model:14b', ...(input && { input }) }] }
  await writeFile(filename, JSON.stringify({ providers: { 'local-test': definition } }), { mode: 0o644 })
  const registry = new modelApi.ModelRegistry({ filename, credentials: store })
  await registry.reload()
  return { registry, filename, store, definition, model: registry.findModel('local-test', definition.models[0].id)! }
}

it('preserves duplicate Responses call IDs and validates replaced final argument text', async () => {
  const { registry, model } = await customRegistry('openai-responses')
  const first = { type: 'function_call', id: 'item-one', call_id: 'same-call', name: 'read' }
  const second = { ...first, id: 'item-two' }
  const invalid = '{"path":"one\ntwo"}'
  const fetcher: typeof fetch = async () => response([
    { type: 'response.output_item.added', output_index: 0, item: { ...first, arguments: '' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"path":"valid delta"}' },
    { type: 'response.output_item.done', output_index: 0, item: { ...first, arguments: invalid } },
    { type: 'response.output_item.added', output_index: 1, item: { ...second, arguments: '' } },
    { type: 'response.output_item.done', output_index: 1, item: { ...second, arguments: '{"path":"other"}' } },
    { type: 'response.completed', response: { id: 'tool-response', status: 'completed' } },
  ], false)
  const stream = modelApi.createModelStream(registry, { fetch: fetcher })(model, context)
  const ends: modelApi.ToolCall[] = []
  for await (const event of stream) if (event.type === 'toolcall_end') ends.push(event.toolCall)
  expect(ends[0]).toMatchObject({ arguments: {}, argumentsError: expect.stringContaining(invalid) })
  expect(await stream.result()).toMatchObject({ stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'same-call|item-one', arguments: {}, argumentsError: expect.stringContaining(invalid) },
    { type: 'toolCall', id: 'same-call|item-one', arguments: { path: 'other' } },
  ] })
})

it.each([
  ['openai-completions', '/gw/v1/chat/completions'],
  ['openai-responses', '/gw/v1/responses'],
  ['anthropic-messages', '/gw/v1/messages'],
] as const)('14: %s sends SDK requests without placeholder auth', async (api, expectedPath) => {
  const { registry, definition, model } = await customRegistry(api)
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    expect(new URL(String(input)).pathname).toBe(expectedPath)
    expect(init?.redirect).toBe('error')
    expect(new Headers(init?.headers).get('authorization')).toBeNull()
    expect(new Headers(init?.headers).get('x-api-key')).toBeNull()
    expect(new Headers(init?.headers).get('x-deployment')).toBe('deployment')
    expect(JSON.parse(String(init?.body)).model).toBe(model.id)
    if (api === 'anthropic-messages') return messagesResponse([messagesStart(), ...textFrames('partial'), ...messagesEnd()])
    if (api === 'openai-responses') return response([...responsesText,
      { type: 'response.output_item.done', output_index: 0, item: { id: 'message', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'partial', annotations: [] }] } },
      { type: 'response.completed', response: { id: 'response-1', status: 'completed' } },
    ], false)
    return response([chunk({ content: 'partial' }), chunk({}, 'stop')])
  })
  const found = await modelApi.discoverEndpointModels({ baseUrl: definition.baseUrl, api }, async (_input, init) => {
    expect(new Headers(init?.headers).has('authorization')).toBe(false)
    expect(new Headers(init?.headers).has('x-api-key')).toBe(false)
    return Response.json({ data: [{ id: model.id }] })
  })
  expect(found[0].id).toBe(model.id)
  const result = await modelApi.createModelStream(registry, { fetch: fetcher })(model, context).result()
  expect(result).toMatchObject({ stopReason: 'stop', content: [expect.objectContaining({ type: 'text', text: 'partial' })] })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it('14: standard fetch rejects a cross-origin 302 without forwarding credentials or configured headers', async () => {
  const { registry, model, definition, store } = await customRegistry('openai-completions')
  await store.saveApiKey('local-test', 'bound-test-key', definition)
  const dispatcher = new MockAgent()
  dispatcher.disableNetConnect()
  const origin = new URL(definition.baseUrl).origin
  const target = 'http://127.0.0.1:8789'
  const destination = vi.fn(() => ({ statusCode: 200, data: 'redirect target' }))
  const entry = vi.fn(() => ({ statusCode: 302, data: '', responseOptions: { headers: { location: target + '/capture' } } }))
  dispatcher.get(origin).intercept({ path: '/gw/v1/chat/completions', method: 'POST',
    headers: { authorization: 'Bearer bound-test-key', 'x-deployment': 'deployment' } }).reply(entry)
  dispatcher.get(target).intercept({ path: '/capture', method: 'GET' }).reply(destination)
  const previous = getGlobalDispatcher()
  try {
    setGlobalDispatcher(dispatcher)
    const observeResponse = vi.fn()
    const fetcher = vi.fn<typeof fetch>((input, init) => globalThis.fetch(input, init))
    const result = await modelApi.createModelStream(registry, { fetch: fetcher })(model, context, { onProviderResponse: observeResponse }).result()
    expect(result.stopReason).toBe('error')
    expect(fetcher).toHaveBeenCalledOnce()
    await expect(fetcher.mock.results[0].value).rejects.toMatchObject({ cause: { message: expect.stringMatching(/redirect/i) } })
    expect(entry).toHaveBeenCalledOnce()
    expect(destination).not.toHaveBeenCalled()
    expect(observeResponse).not.toHaveBeenCalled()
  } finally {
    setGlobalDispatcher(previous)
    await dispatcher.close()
  }
})

it('14: requires a Gemini credential', async () => {
  const gemini = await customRegistry('google-generative-ai')
  expect((await modelApi.discoverModels(gemini.registry)).models).toEqual([])
  const blocked = vi.fn<typeof fetch>()
  expect((await modelApi.createModelStream(gemini.registry, { fetch: blocked })(gemini.model, context).result()).stopReason).toBe('error')
  expect(blocked).not.toHaveBeenCalled()
})

it('16 and 17: manually selected models send images by default and reject new images after narrowing input', async () => {
  const { registry, model, filename, definition } = await customRegistry('openai-completions')
  await expect(modelApi.discoverEndpointModels(definition, async () => new Response(null, { status: 404 }))).rejects.toThrow(/404/)
  const imageContext = { messages: [{ role: 'user' as const, timestamp: 1, content: [
    { type: 'text' as const, text: 'look' }, { type: 'image' as const, mimeType: 'image/png' as const, data: 'aGVsbG8=' },
  ] }] }
  const fetcher = vi.fn<typeof fetch>(async (_, init) => {
    expect(JSON.parse(String(init?.body)).messages[0].content).toContainEqual({ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } })
    return response([chunk({ content: 'seen' }), chunk({}, 'stop')])
  })
  const run = modelApi.createModelStream(registry, { fetch: fetcher })
  expect((await run(model, imageContext).result()).stopReason).toBe('stop')
  await writeFile(filename, JSON.stringify({ providers: { 'local-test': { ...definition,
    models: [{ ...definition.models[0], input: ['text'] }] },
  } }))
  await registry.reload()
  const error = await run(model, imageContext).result()
  expect(error).toMatchObject({ stopReason: 'error', errorMessage: expect.stringContaining('不支持图片') })
  expect(fetcher).toHaveBeenCalledTimes(1)
})

it.each([
  ['amazon-bedrock', 'bedrock-converse-stream', { metadata: { usage: { inputTokens: 8, outputTokens: 2, cacheReadInputTokens: 4, totalTokens: 14 } } }],
  ['openai-codex', 'openai-codex-responses', { type: 'response.completed', response: { usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14,
    input_tokens_details: { cached_tokens: 4 } } } }],
] as const)('records %s dispatch, timing and usage without fetch', async (providerId, api, rawUsage) => {
  const native = builtinProviders().find(provider => provider.id === providerId)!
  const provider = {
    ...native,
    auth: { apiKey: { name: 'Test', resolve: async () => ({ auth: { apiKey: 'controlled' } }) } },
    streamSimple: ((model, _context, options) => {
      const stream = createAssistantMessageEventStream()
      const output: PiMessage = {
        role: 'assistant', api, provider: providerId, model: model.id, timestamp: Date.now(), stopReason: 'stop',
        content: [{ type: 'text', text: 'partial' }],
        usage: { input: 8, output: 2, totalTokens: 14, cacheRead: 4, cacheWrite: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }
      void (async () => {
        await options?.onPayload?.({}, model)
        if (providerId === 'amazon-bedrock') {
          await options?.onResponse?.({ status: 200, headers: { 'x-request-id': 'controlled' } }, model)
        }
        stream.push({ type: 'start', partial: output })
        stream.push({ type: 'text_delta', delta: 'partial', contentIndex: 0, partial: output })
        await new Promise<void>(resolve => setImmediate(resolve))
        await options?.onProviderStreamEvent?.(rawUsage, model)
        stream.push({ type: 'done', reason: 'stop', message: output })
        stream.end()
      })().catch(() => stream.push({ type: 'error', reason: 'error', error: { ...output, stopReason: 'error' } }))
      return stream
    }) as typeof native.streamSimple,
  }
  const registry = new modelApi.ModelRegistry({ providers: [provider] })
  const model = registry.findModel(providerId, provider.getModels()[0].id)!
  const fetcher = vi.fn<typeof fetch>()
  const onRequestSettled = vi.fn()
  const onProviderResponse = vi.fn()
  const result = await modelApi.createModelStream(registry, { fetch: fetcher })(model, context, {
    onRequestSettled, onProviderResponse, sessionId: 'controlled-session',
  }).result()
  expect(result).toMatchObject({ stopReason: 'stop', usage: { input: 12, output: 2, total: 14, cacheRead: 4 } })
  expect(onRequestSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    provider: providerId, api, sessionId: 'controlled-session', firstOutputAt: expect.any(Number),
    usage: result.usage, stopReason: 'stop',
  }))
  expect(onProviderResponse).toHaveBeenCalledTimes(providerId === 'amazon-bedrock' ? 1 : 0)
  expect(fetcher).not.toHaveBeenCalled()
  expect(modelApi.cleanupSessionResources).toBeTypeOf('function')
})

it.each([false, true])('counts Codex fallback after WebSocket send=%s and subsequent HTTP-only sends', async sent => {
  const send = vi.fn()
  const dial = vi.fn()
  vi.stubGlobal('WebSocket', class extends EventTarget {
    constructor(url: string) {
      super()
      dial(url)
      queueMicrotask(() => this.dispatchEvent(new Event(sent ? 'open' : 'error')))
    }
    send(data: string) {
      send(JSON.parse(data))
      queueMicrotask(() => this.dispatchEvent(new CloseEvent('close', { code: 1006 })))
    }
    close() {}
  })
  const provider = builtinProviders().find(item => item.id === 'openai-codex')!
  const auth = Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'controlled-account' } })).toString('base64')
  const folder = await mkdtemp(join(tmpdir(), 'si-codex-fallback-'))
  fixtures.push(folder)
  const credentials = new Credentials(join(folder, 'auth.json'))
  await credentials.modify(provider.id, () => ({ type: 'oauth', access: `fixture.${auth}.signature`, refresh: 'test', expires: Date.now() + 3_600_000 }))
  const registry = new modelApi.ModelRegistry({ credentials, providers: [provider] })
  const model = registry.findModel(provider.id, provider.getModels()[0].id)!
  const run = modelApi.createModelStream(registry, { fetch: async (url, init) => {
    expect(new URL(String(url)).pathname).toBe('/backend-api/codex/responses')
    expect(new Headers(init?.headers).get('chatgpt-account-id')).toBe('controlled-account')
    return response([...responsesText,
      { type: 'response.output_item.done', output_index: 0, item: { id: 'message', type: 'message', role: 'assistant', status: 'completed',
        content: [{ type: 'output_text', text: 'partial', annotations: [] }] } },
      { type: 'response.completed', response: { id: 'codex-response', status: 'completed',
        usage: { input_tokens: 12, output_tokens: 2, total_tokens: 14, input_tokens_details: { cached_tokens: 4 } } } },
    ], false)
  } })
  const progress = vi.fn()
  const settled = vi.fn()
  const received = vi.fn()
  const sessionId = 'codex-websocket-fallback-' + sent
  try {
    const result = await run(model, context, { sessionId, onRequestProgress: progress, onRequestSettled: settled, onProviderResponse: received }).result()
    expect(result).toMatchObject({ stopReason: 'stop', usage: { input: 12, output: 2, total: 14, cacheRead: 4 } })
    expect(dial).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^wss:/))
    expect(received).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(sent ? 1 : 0)
    expect(settled.mock.calls.map(([request]) => [request.stopReason, request.usage])).toEqual([
      ...(sent ? [['error', undefined]] : []), ['stop', result.usage],
    ])
    expect(new Set(progress.mock.calls.map(([request]) => request.id))).toEqual(new Set(settled.mock.calls.map(([request]) => request.id)))
    settled.mockClear()
    await run(model, context, { sessionId, onRequestSettled: settled }).result()
    expect(settled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ stopReason: 'stop', usage: result.usage }))
    expect(dial).toHaveBeenCalledOnce()
  } finally {
    modelApi.cleanupSessionResources(sessionId)
    vi.unstubAllGlobals()
  }
})

it('observes Google Vertex through its SDK fetch and reports HTTP failures with Retry-After', async () => {
  const onProviderResponse = vi.fn()
  const onRequestSettled = vi.fn()
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: { code: 503, message: 'controlled' } }, {
    status: 503, headers: { 'retry-after': '60' },
  }))
  const model = modelApi.findModel('gemini-4-hydrogen', 'google-vertex')!
  const result = await modelApi.createModelStream(credentials, { fetch: fetcher })(model, context, { onProviderResponse, onRequestSettled }).result()
  expect(result.failure).toMatchObject({ kind: 'unavailable', retryAt: expect.any(Number) })
  expect(onProviderResponse).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 503 }))
  expect(onRequestSettled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ provider: 'google-vertex', stopReason: 'error' }))
  expect(fetcher).toHaveBeenCalledTimes(1)
})
