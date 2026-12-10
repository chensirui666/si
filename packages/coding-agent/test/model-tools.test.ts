import { describe, expect, it } from 'vitest'
import { createModelStream, findModel, type AssistantMessage, type ModelContext, type ModelEventStream } from '@agent-learning/model'
import { defaultTools } from '../src/tools.js'

const model = findModel('claude-sonnet-5-5', 'anthropic')!
const credentials = { readApiKey: async () => 'offline-tools-test-key' }
const input: ModelContext = {
  messages: [{ role: 'user', content: '使用 read 读取 note.txt，从第 1 行开始，最多 5 行。', timestamp: 1 }],
  tools: defaultTools,
}

function toolFrames(argumentsText = '{"path":"note.txt","offset":1,"limit":5}', name = 'read') {
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'original-call-id', name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: argumentsText } },
    { type: 'content_block_stop', index: 0 },
  ]
}

function textFrames(text: string) {
  return [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'content_block_stop', index: 0 },
  ]
}

function sse(blocks: { type: string }[], stopReason?: string) {
  const start = { type: 'message_start', message: { id: 'tools-response', model: model.id, content: [], usage: {} } }
  const end = stopReason ? [{ type: 'message_delta', delta: { stop_reason: stopReason } }, { type: 'message_stop' }] : []
  return [start, ...blocks, ...end].map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join('')
}

function response(blocks: { type: string }[], stopReason = 'end_turn') {
  return new Response(sse(blocks, stopReason), {
    headers: { 'content-type': 'text/event-stream' },
  })
}

function deliveredCalls(message: AssistantMessage) {
  return message.stopReason === 'stop' || message.stopReason === 'toolUse'
    ? message.content.filter(block => block.type === 'toolCall')
    : []
}

async function receive(stream: ModelEventStream) {
  for await (const _event of stream) {}
  const message = await stream.result()
  return { message, calls: deliveredCalls(message) }
}

describe('tool declarations through Anthropic Messages and the real SDK', () => {
  it('sends every real declaration with its name, description and complete parameter rules', async () => {
    let requestBody: Record<string, unknown> | undefined
    let requestPath: string | undefined
    const run = createModelStream(credentials, { fetch: async (url, init) => {
      requestPath = new URL(String(url)).pathname
      requestBody = JSON.parse(String(init!.body))
      return response(textFrames('收到。'))
    } })

    const { message } = await receive(run(model, input))

    expect(message.stopReason).toBe('stop')
    expect(requestPath).toBe('/v1/messages')
    expect(defaultTools.map(tool => tool.name)).toEqual(['read', 'bash', 'process', 'edit', 'write', 'find', 'grep', 'ls', 'web_search', 'web_fetch', 'present'])
    const declarations = requestBody!.tools as { name: string; description: string; input_schema: { required?: string[] } }[]
    expect(JSON.stringify(declarations)).not.toMatch(/\p{Script=Han}/u)
    const normalized = declarations.filter(tool => tool.name !== '__pi_deferred_placeholder__').map(({ name, description, input_schema: { required, ...schema } }) => ({
      name, description, input_schema: { ...schema, ...(required?.length && { required }) },
    }))
    expect(normalized).toEqual(defaultTools.map(tool => ({
      name: tool.name, description: tool.description, input_schema: JSON.parse(JSON.stringify(tool.parameters)),
    })))
  })

  it.each([
    { name: 'unknown_tool', argumentsText: '{"anything":true}', expected: { anything: true } },
    { name: 'read', argumentsText: '{"limit":5}', expected: { limit: 5 } },
  ])('keeps unvalidated $name arguments after sending the actual declarations', async ({ name, argumentsText, expected }) => {
    const run = createModelStream(credentials, { fetch: async () => response(toolFrames(argumentsText, name), 'tool_use') })

    const { calls } = await receive(run(model, input))

    expect(calls).toEqual([{ type: 'toolCall', id: 'original-call-id', name, arguments: expected }])
  })

  it('keeps the original call and argumentsError for later validation', async () => {
    const run = createModelStream(credentials, { fetch: async () => response(toolFrames('{"path":'), 'tool_use') })

    const { calls } = await receive(run(model, input))

    expect(calls).toHaveLength(1)
    expect(calls[0]).toMatchObject({ type: 'toolCall', id: 'original-call-id', name: 'read', arguments: {} })
    expect(calls[0]!.argumentsError).toEqual(expect.any(String))
  })
})

describe('independent caller waits for the final delivery decision', () => {
  it.each([['end_turn', 'stop'], ['tool_use', 'toolUse']])('delivers the original call only after %s completes', async (finish, reason) => {
    const run = createModelStream(credentials, { fetch: async () => response(toolFrames(), finish) })

    const { message, calls } = await receive(run(model, input))

    expect(message.stopReason).toBe(reason)
    expect(calls).toEqual([{ type: 'toolCall', id: 'original-call-id', name: 'read', arguments: { path: 'note.txt', offset: 1, limit: 5 } }])
    expect(calls[0]).toBe(message.content[0])
  })

  it('returns an empty call list for a completed text response', async () => {
    const run = createModelStream(credentials, { fetch: async () => response(textFrames('只有文字。')) })

    const { message, calls } = await receive(run(model, input))

    expect(message).toMatchObject({ stopReason: 'stop', content: [{ type: 'text', text: '只有文字。' }] })
    expect(calls).toEqual([])
  })

  it.each([['max_tokens', 'length'], ['refusal', 'error']])('withholds calls after %s while preserving received parameters', async (finish, reason) => {
    const run = createModelStream(credentials, { fetch: async () => response(toolFrames(), finish) })

    const { message, calls } = await receive(run(model, input))

    expect(message).toMatchObject({
      stopReason: reason,
      content: [{ type: 'toolCall', id: 'original-call-id', name: 'read', arguments: { path: 'note.txt', offset: 1, limit: 5 } }],
    })
    expect(calls).toEqual([])
  })

  it('withholds a call cancelled after its arguments arrive and keeps the original message', async () => {
    const controller = new AbortController()
    const run = createModelStream(credentials, { fetch: async () => new Response(new ReadableStream<Uint8Array>({
      start(body) { body.enqueue(new TextEncoder().encode(sse(toolFrames().slice(0, -1)))) },
    }), { headers: { 'content-type': 'text/event-stream' } }) })
    const stream = run(model, input, { signal: controller.signal })
    for await (const event of stream) {
      if (event.type === 'toolcall_delta') controller.abort()
    }
    const message = await stream.result()

    expect(controller.signal.aborted).toBe(true)
    expect(message).toMatchObject({
      stopReason: 'aborted',
      content: [{ type: 'toolCall', id: 'original-call-id', name: 'read', arguments: { path: 'note.txt', offset: 1, limit: 5 } }],
    })
    expect(deliveredCalls(message)).toEqual([])
  })
})
