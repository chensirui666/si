import { describe, expect, it, vi } from 'vitest'
import { Type } from 'typebox'
import { createModelStream, findModel, type AssistantMessage, type ModelContext, type ModelEventStream, type ModelRequest } from '@agent-learning/model'
import { Agent } from '../src/index.js'
import type { AgentEvent, ExecutableTool } from '../src/index.js'

const model = findModel('deepseek-flash')!
const context: ModelContext = {
  systemPrompt: 'Use the supplied tools.',
  messages: [{ role: 'user', timestamp: 0, content: 'What is two plus three?' }],
}
const reply = (content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason'] = 'stop'): AssistantMessage => ({
  role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, content, stopReason,
})
function output(message: AssistantMessage): ModelEventStream {
  return {
    result: async () => message,
    async *[Symbol.asyncIterator]() {
      if (message.stopReason === 'error') yield { type: 'error', reason: 'error', error: message }
      else yield { type: 'done', reason: message.stopReason as 'stop' | 'toolUse', message }
    },
  }
}

describe('generic Agent', () => {
  it('runs a tool, feeds the result back and publishes the associated details', async () => {
    const requests: ModelContext[] = []
    const events: AgentEvent[] = []
    const calls: string[] = []
    const tool: ExecutableTool = {
      name: 'add_numbers', description: 'Add two numbers.',
      parameters: Type.Object({ left: Type.Number(), right: Type.Number() }),
      async execute({ left, right }, { recordDetails }) {
        calls.push('sum')
        recordDetails({ calculation: `${left}+${right}` })
        return String(Number(left) + Number(right))
      },
    }
    const agent = new Agent({ stream: (_model, input) => {
      requests.push(input)
      return output(requests.length === 1
        ? reply([{ type: 'toolCall', id: 'sum', name: tool.name, arguments: { left: 2, right: 3 } }], 'toolUse')
        : reply([{ type: 'text', text: '5' }]))
    } })
    const unsubscribe = agent.subscribe(event => events.push(event))
    const result = await agent.run({ model, context, tools: [tool], signal: new AbortController().signal })
    unsubscribe()

    expect(calls).toEqual(['sum'])
    expect(requests[0]).toMatchObject({ systemPrompt: context.systemPrompt, tools: [{ name: tool.name }] })
    expect(requests[1].messages.at(-1)).toMatchObject({ role: 'toolResult', toolCallId: 'sum', content: [{ text: '5' }] })
    expect(events).toContainEqual(expect.objectContaining({
      type: 'tool_result', contentIndex: 0, result: expect.objectContaining({ toolCallId: 'sum' }),
      details: [{ calculation: '2+3' }],
    }))
    expect(result).toMatchObject({ type: 'response', message: { stopReason: 'stop', content: [{ text: '5' }] } })
  })

  it('hands an overflow response to the caller without retrying', async () => {
    let calls = 0
    const overflow: AssistantMessage = { ...reply([], 'error'), errorCode: 'context_overflow' }
    const agent = new Agent({ stream: () => { calls++; return output(overflow) } })
    expect(await agent.run({ model, context, signal: new AbortController().signal })).toEqual({ type: 'response', message: overflow })
    expect(calls).toBe(1)
  })

  it('keeps one session identity across tool steps and offers additions only after tool results', async () => {
    const executed: string[] = []
    const tools: ExecutableTool[] = ['read', 'issue_read'].map(name => ({
      name, description: 'Read ' + name + '.', parameters: Type.Object({}),
      async execute() { executed.push(name); return 'Result from ' + name },
    }))
    const requests: { messages: unknown[]; tools: unknown[] }[] = []
    const settled: ModelRequest[] = []
    const stream = createModelStream({ readApiKey: async () => 'test-key' }, { fetch: async (_url, init) => {
      requests.push(JSON.parse(String(init?.body)))
      const call = (name: string, index: number) => ({
        index, id: 'call-' + requests.length + '-' + index, type: 'function', function: { name, arguments: '{}' },
      })
      const calls = requests.length === 1 ? [call('read', 0), call('issue_read', 1)]
        : requests.length === 2 ? [call('issue_read', 0)] : []
      const chunk = (delta: object, finish_reason: string | null) => ({
        id: 'msg', model: model.id, choices: [{ index: 0, delta, finish_reason }],
      })
      const frames = [chunk(calls.length ? { tool_calls: calls } : { content: 'Done.' }, null), chunk({}, calls.length ? 'tool_calls' : 'stop')]
      return new Response(frames.map(frame => 'data: ' + JSON.stringify(frame) + '\n\n').join('') + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      })
    } })
    const agent = new Agent({ stream })
    const [read, issue] = tools.map(({ name, description, parameters }) => ({ name, description, parameters }))
    const initial: ModelContext = { messages: [
      { role: 'system', content: 'Use the supplied tools.', snapshot: true, toolsAdded: [read], timestamp: 0 },
      ...context.messages,
    ] }
    const options = { model, signal: new AbortController().signal, streamOptions: () => ({
      onRequestSettled: (request: ModelRequest) => { settled.push(request) },
    }) }
    const result = await agent.run({
      ...options, context: initial, tools, sessionId: 'main', cacheRetention: 'long',
      prepareContext: current => {
        const messages = current.messages
        if (messages.length === 5) return { ...current, messages: [
          ...messages, { role: 'system', content: '', timestamp: 5, toolsAdded: [issue] },
        ] }
        return current
      },
    })
    expect(result).toMatchObject({ type: 'response', message: { stopReason: 'stop' } })
    await agent.run({ ...options, context: initial, sessionId: 'other', cacheRetention: 'none' })
    expect(executed).toEqual(['read', 'issue_read'])
    expect(settled.map(({ sessionId }) => sessionId)).toEqual(['main', 'main', 'main', 'other'])
    expect(new Set(settled.map(({ id }) => id)).size).toBe(4)
    expect(requests[0].tools).toMatchObject([{ function: { name: 'read' } }])
    expect(requests[1].tools).toMatchObject([{ function: { name: 'read' } }, { function: { name: 'issue_read' } }])
    expect(requests[1].messages.slice(-2)).toMatchObject([
      { role: 'tool', tool_call_id: 'call-1-0' },
      { role: 'tool', tool_call_id: 'call-1-1' },
    ])
    expect(requests[2].tools).toEqual(requests[1].tools)
  })
})

it('commits nested checkpoints before returning one result to the model', async () => {
  const steps: string[] = []
  const requests: ModelContext[] = []
  const nested: ExecutableTool = {
    name: 'child', description: '', parameters: Type.Object({}),
    async execute() { steps.push('effect'); return 'selected' },
  }
  const parent: ExecutableTool = {
    name: 'parent', nestedExecution: true, description: '', parameters: Type.Object({}),
    async execute(_args, execution) {
      const outcome = await execution.executeTool!('child', {}, execution.signal)
      return outcome.result.content
    },
  }
  const agent = new Agent({ stream: (_model, request) => {
    requests.push(request)
    return output(requests.length === 1
      ? reply([{ type: 'toolCall', name: 'parent', id: 'outer', arguments: {} }], 'toolUse')
      : reply([{ type: 'text', text: 'done' }]))
  } })
  await agent.run({
    model, context, tools: [parent], signal: new AbortController().signal,
    resolveNestedTools: () => [nested],
    saveNestedToolCheckpoint: checkpoint => { steps.push(checkpoint.status) },
  })
  expect(steps).toEqual(['running', 'effect', 'succeeded'])
  expect(requests[1].messages.filter(message => message.role === 'toolResult')).toMatchObject([
    { toolCallId: 'outer', content: [{ text: 'selected' }] },
  ])
})

it.each(['invalid JSON', 'duplicate IDs'])('rejects streamed %s before tool execution', async problem => {
  const execute = vi.fn(async () => 'unexpected execution')
  const tool: ExecutableTool = { name: 'read', description: 'Read a file.', parameters: Type.Object({ path: Type.String() }), execute }
  const calls = problem === 'duplicate IDs' ? [
    { index: 0, id: 'same', type: 'function', function: { name: 'read', arguments: '{"path":"one' } },
    { index: 1, id: 'same', type: 'function', function: { name: 'read', arguments: '{"path":"two' } },
  ] : [{ index: 0, id: 'invalid', type: 'function', function: { name: 'read', arguments: '{"path":"first\nsecond"}' } }]
  const events: AgentEvent[] = []
  const fetch = vi.fn(async () => {
    const first = fetch.mock.calls.length === 1
    const event = (delta: object, finish_reason: string | null) => JSON.stringify({
      id: 'test', object: 'chat.completion.chunk', model: model.id, choices: [{ index: 0, delta, finish_reason }],
    })
    return new Response([event(first ? { tool_calls: calls } : { content: 'Acknowledged.' }, null),
      ...(first && problem === 'duplicate IDs' ? [event({ tool_calls: [
        { index: 0, id: '', function: { arguments: '"}' } },
        { index: 1, function: { arguments: '"}' } },
      ] }, null)] : []),
      event({}, first ? 'tool_calls' : 'stop'), '[DONE]'].map(frame => `data: ${frame}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  const stream = createModelStream({ readApiKey: async () => 'fixture-key' }, { fetch })
  const agent = new Agent({ stream })
  agent.subscribe(event => events.push(event))
  const result = await agent.run({ model, context, tools: [tool], signal: new AbortController().signal })
  expect(execute).not.toHaveBeenCalled()
  if (problem === 'duplicate IDs') {
    expect(result).toMatchObject({ type: 'failure', message: expect.stringContaining('重复') })
  } else {
    const toolResult = events.find(event => event.type === 'tool_result')
    expect(toolResult).toMatchObject({ result: { isError: true, content: [{ text: expect.stringContaining('not valid JSON') }] } })
  }
  fetch.mockClear()
  const output = await stream(model, context).result()
  expect(output.content).toMatchObject(problem === 'duplicate IDs'
    ? [{ id: 'same', arguments: { path: 'one' } }, { id: 'same', arguments: { path: 'two' } }]
    : [{ id: 'invalid', argumentsError: expect.stringContaining('first\nsecond') }])
})

it.each([
  ['google', 'gemini-4-hydrogen'],
  ['google-vertex', 'gemini-4-hydrogen'],
] as const)('rejects a duplicate %s tool batch after preserving the original wire IDs', async (provider, id) => {
  const model = findModel(id, provider)!
  const execute = vi.fn(async () => 'unexpected execution')
  const tools = [{ name: 'read', description: 'Read a file.', parameters: Type.Object({ path: Type.String() }), execute }]
  const chunks = ['first', 'second'].map((path, index) => ({
    candidates: [{ content: { role: 'model', parts: [
      { functionCall: { id: 'duplicate', name: 'read', args: { path } } },
    ] }, ...(index === 1 && { finishReason: 'STOP' }) }],
  }))
  const stream = createModelStream({ readApiKey: async () => 'fixture-key' }, {
    fetch: async () => new Response(chunks.map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    }),
  })
  const agent = new Agent({ stream })
  const done: AssistantMessage[] = []
  agent.subscribe(event => { if (event.type === 'model' && event.event.type === 'done') done.push(event.event.message) })
  expect(await agent.run({ model, context, tools, signal: new AbortController().signal }))
    .toMatchObject({ type: 'failure', message: expect.stringContaining('重复') })
  expect(done[0].content).toMatchObject([
    { id: 'duplicate', arguments: { path: 'first' } },
    { id: 'duplicate', arguments: { path: 'second' } },
  ])
  expect(execute).not.toHaveBeenCalled()
})

it.each([[], null, false, 42, 'direct input'].map(input => ({ input })))('rejects direct non-object Messages tool input $input', async ({ input }) => {
  const model = findModel('claude-sonnet-5-5', 'anthropic')!
  const execute = vi.fn(async () => 'unexpected execution')
  const tools = [{ name: 'read', description: 'Read a file.', parameters: Type.Object({}), execute }]
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => messagesSse([
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'bad-input', name: 'read', input } },
    { type: 'content_block_stop', index: 0 },
  ], 'tool_use')).mockImplementationOnce(async () => messagesSse([], 'end_turn'))
  const agent = new Agent({ stream: createModelStream({ readApiKey: async () => 'fixture-key' }, { fetch }) })
  const events: AgentEvent[] = []
  agent.subscribe(event => events.push(event))
  await agent.run({ model, context, tools, signal: new AbortController().signal })
  expect(events.find(event => event.type === 'tool_result')).toMatchObject({
    result: { isError: true, content: [{ text: expect.stringContaining('must be a JSON object') }] },
  })
  expect(execute).not.toHaveBeenCalled()
})

it('executes a no-argument tool when the provider streams only whitespace', async () => {
  const model = findModel('claude-sonnet-5-5', 'anthropic')!
  const execute = vi.fn(async () => 'Done.')
  const tools = [{ name: 'check', description: 'Check the state.', parameters: Type.Object({}), execute }]
  const fetch = vi.fn<typeof globalThis.fetch>().mockImplementationOnce(async () => messagesSse([
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'empty-input', name: 'check', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: ' \t\n ' } },
    { type: 'content_block_stop', index: 0 },
  ], 'tool_use')).mockImplementationOnce(async () => messagesSse([], 'end_turn'))
  const agent = new Agent({ stream: createModelStream({ readApiKey: async () => 'fixture-key' }, { fetch }) })
  const events: AgentEvent[] = []
  agent.subscribe(event => events.push(event))
  await agent.run({ model, context, tools, signal: new AbortController().signal })
  expect(execute).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ toolCallId: 'empty-input' }))
  expect(events.find(event => event.type === 'tool_result')).toMatchObject({
    result: { toolCallId: 'empty-input', isError: false, content: [{ text: 'Done.' }] },
  })
})

function messagesSse(blocks: object[], stop_reason: string) {
  const frames = [
    { type: 'message_start', message: { id: 'reply', type: 'message', role: 'assistant', model: 'test', content: [], usage: {} } },
    ...blocks, { type: 'message_delta', delta: { stop_reason } }, { type: 'message_stop' },
  ]
  return new Response(frames.map(frame => `event: ${'type' in frame && frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''), {
    headers: { 'content-type': 'text/event-stream' },
  })
}
