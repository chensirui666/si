import { describe, expect, it } from 'vitest'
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

  it('keeps one cache identity across tool steps and offers additions only after tool results', async () => {
    const executed: string[] = []
    const tools: ExecutableTool[] = ['read', 'issue_read'].map(name => ({
      name, description: 'Read ' + name + '.', parameters: Type.Object({}),
      async execute() { executed.push(name); return 'Result from ' + name },
    }))
    const requests: { sessionId: string | null; body: { messages: unknown[]; tools: unknown[] } }[] = []
    const settled: ModelRequest[] = []
    const stream = createModelStream({ readApiKey: async () => 'test-key' }, { fetch: async (_url, init) => {
      requests.push({ sessionId: new Headers(init?.headers).get('x-deepseek-harness-session-id'), body: JSON.parse(String(init?.body)) })
      const call = (name: string, index: number) => [
        { type: 'content_block_start', index, content_block: { type: 'tool_use', name, id: 'call-' + requests.length + '-' + index, input: {} } },
        { type: 'content_block_stop', index },
      ]
      const calls = requests.length === 1 ? [...call('read', 0), ...call('issue_read', 1)]
        : requests.length === 2 ? call('issue_read', 0) : []
      const frames = [
        { type: 'message_start', message: { id: 'msg', content: [], usage: { input_tokens: 20 } } },
        ...calls,
        { type: 'message_delta', delta: { stop_reason: calls.length ? 'tool_use' : 'end_turn' } },
        { type: 'message_stop' },
      ]
      return new Response(frames.map(frame => 'event: ' + frame.type + '\ndata: ' + JSON.stringify(frame) + '\n\n').join(''), {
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
    expect(requests.map(request => request.sessionId)).toEqual(['main', 'main', 'main', 'other'])
    expect(settled.map(({ sessionId }) => sessionId)).toEqual(['main', 'main', 'main', 'other'])
    expect(new Set(settled.map(({ id }) => id)).size).toBe(4)
    expect(requests[1].body.tools).toMatchObject([{ name: 'read' }, { name: 'issue_read', defer_loading: true }])
    expect(requests[1].body.messages.slice(-2)).toMatchObject([
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 'call-1-0' },
        { type: 'tool_result', tool_use_id: 'call-1-1', is_error: true },
      ] },
      { role: 'system', content: [{ type: 'tool_addition', tool: { type: 'tool_reference', name: 'issue_read' } }] },
    ])
    expect(JSON.stringify(requests[2].body.messages).match(/tool_addition/g)).toHaveLength(1)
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
