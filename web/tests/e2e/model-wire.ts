type Text = { type: 'text'; text: string }
type Image = { type: 'image_url'; image_url: { url: string } }
type FunctionCall = { id: string; type: 'function'; function: { name: string; arguments: string } }
type Message = {
  role: string
  content: string | null | (Text | Image)[]
  reasoning_content?: string
  tool_call_id?: string
  tool_calls?: FunctionCall[]
}

export type RequestBody = {
  model: string
  stream: boolean
  messages: Message[]
  thinking: { type: string }
  reasoning_effort: string
  max_tokens: number
  tools?: unknown
}

type MessagesBlock = Text
  | { type: 'image'; source: { media_type: string; data: string } }
  | { type: 'thinking'; thinking: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; tool_use_id: string; content: string | (Text | { type: 'image'; source: { media_type: string; data: string } })[] }

type MessagesRequest = Omit<RequestBody, 'messages'> & {
  system?: string | Text[]
  messages: { role: string; content: string | MessagesBlock[] }[]
  output_config?: { effort?: string }
  tools?: { name: string; description?: string; input_schema: object }[]
}

const isMessages = (url: string | URL | Request | undefined) => {
  const path = typeof url === 'string' ? url : url instanceof URL ? url.pathname : url?.url
  return path?.split('?')[0]?.endsWith('/messages') === true
}

function messageContent(content: string | (Text | Extract<MessagesBlock, { type: 'image' }>)[]): Message['content'] {
  if (typeof content === 'string') return content
  if (content.every(block => block.type === 'text')) return content.map(block => block.text).join('')
  return content.map(block => block.type === 'text' ? block : {
    type: 'image_url', image_url: { url: `data:${block.source.media_type};base64,${block.source.data}` },
  })
}

/** Existing fixtures inspect the same message fields for both provider protocols. */
export function fixtureRequest(url: string | URL | Request | undefined, body: string): RequestBody {
  if (!isMessages(url)) return JSON.parse(body) as RequestBody
  const { system, messages, output_config, tools, ...request } = JSON.parse(body) as MessagesRequest
  const history: Message[] = []
  const systemText = typeof system === 'string' ? system : system?.map(block => block.text).join('\n\n')
  if (systemText) history.push({ role: 'system', content: systemText })
  for (const { role, content } of messages) {
    if (typeof content === 'string') {
      history.push({ role, content })
      continue
    }
    const text = content.filter(block => block.type === 'text' || block.type === 'image')
    if (role === 'assistant') {
      const thinking = content.filter(block => block.type === 'thinking').map(block => block.thinking).join('')
      const calls = content.filter(block => block.type === 'tool_use').map(({ id, name, input }): FunctionCall => ({
        id, type: 'function', function: { name, arguments: JSON.stringify(input) },
      }))
      history.push({ role, content: text.length ? messageContent(text) : null,
        ...(thinking && { reasoning_content: thinking }), ...(calls.length && { tool_calls: calls }) })
    } else {
      for (const block of content) if (block.type === 'tool_result') {
        history.push({ role: 'tool', content: messageContent(block.content), tool_call_id: block.tool_use_id })
      }
      if (text.length) history.push({ role, content: messageContent(text) })
    }
  }
  return {
    ...request, messages: history,
    thinking: { type: request.thinking && request.thinking.type !== 'disabled' ? 'enabled' : 'disabled' },
    ...(output_config?.effort && { reasoning_effort: output_config.effort }),
    ...(tools && { tools: tools.map(({ name, description, input_schema }) => ({ type: 'function', function: { name, description, parameters: input_schema } })) }),
  }
}

type Finish = 'stop' | 'tool_calls' | 'length'
type Usage = { prompt_tokens: number; completion_tokens: number; total_tokens: number;
  prompt_cache_hit_tokens?: number; cache_write_tokens?: number; prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number } }
const stopReasons: Record<Finish, string> = { stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens' }
export const eventStream = { headers: { 'Content-Type': 'text/event-stream' } }

export function fixtureStream(url: string | URL | Request | undefined, write: (frame: string) => void,
  { id, model, usage }: { id: string; model: string; usage?: Usage }) {
  if (!isMessages(url)) {
    const chunk = (delta: object, finishReason: Finish | null) => write(`data: ${JSON.stringify({
      id, object: 'chat.completion.chunk', created: 1, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    })}\n\n`)
    return {
      delta: (delta: object) => chunk(delta, null),
      finish(reason: Finish = 'stop') {
        chunk({}, reason)
        if (usage) write(`data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 1, model, choices: [], usage })}\n\n`)
        write('data: [DONE]\n\n')
      },
    }
  }

  type ToolDelta = { index: number; id?: string; function?: { name?: string; arguments?: string } }
  let started = false, nextIndex = 0
  let runningText: { type: 'text' | 'thinking'; index: number } | undefined
  const toolIndexes = new Map<number, number>()
  const send = (event: string, value: object = {}) => write(`event: ${event}\ndata: ${JSON.stringify({ type: event, ...value })}\n\n`)
  const start = () => {
    if (started) return
    started = true
    send('message_start', { message: { id, type: 'message', role: 'assistant', model, content: [],
      stop_reason: null, stop_sequence: null, usage: {
        input_tokens: (usage?.prompt_tokens ?? 0) - (usage?.prompt_cache_hit_tokens ?? 0) - (usage?.cache_write_tokens ?? 0),
        output_tokens: 0,
        ...(usage?.prompt_cache_hit_tokens !== undefined && { cache_read_input_tokens: usage.prompt_cache_hit_tokens }),
        ...(usage?.cache_write_tokens !== undefined && { cache_creation_input_tokens: usage.cache_write_tokens }),
      } } })
  }
  const closeText = () => {
    if (!runningText) return
    if (runningText.type === 'thinking') {
      send('content_block_delta', { index: runningText.index, delta: { type: 'signature_delta', signature: 'fixture-thinking-signature' } })
    }
    send('content_block_stop', { index: runningText.index })
    runningText = undefined
  }
  const text = (type: 'text' | 'thinking', value: string) => {
    if (runningText?.type !== type) {
      closeText()
      runningText = { type, index: nextIndex++ }
      send('content_block_start', { index: runningText.index, content_block: { type, [type]: '', ...(type === 'thinking' && { signature: '' }) } })
    }
    send('content_block_delta', { index: runningText.index, delta: { type: `${type}_delta`, [type]: value } })
  }
  return {
    delta(value: object) {
      start()
      const { content, reasoning_content, tool_calls } = value as { content?: string; reasoning_content?: string; tool_calls?: ToolDelta[] }
      if (reasoning_content) text('thinking', reasoning_content)
      if (content) text('text', content)
      for (const call of tool_calls ?? []) {
        closeText()
        let index = toolIndexes.get(call.index)
        if (index === undefined) {
          index = nextIndex++
          toolIndexes.set(call.index, index)
          send('content_block_start', { index, content_block: { type: 'tool_use', id: call.id, name: call.function?.name, input: {} } })
        }
        if (call.function?.arguments) {
          send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: call.function.arguments } })
        }
      }
    },
    finish(reason: Finish = 'stop') {
      start()
      closeText()
      for (const index of toolIndexes.values()) send('content_block_stop', { index })
      send('message_delta', { delta: { stop_reason: stopReasons[reason], stop_sequence: null },
        ...(usage && { usage: { output_tokens: usage.completion_tokens } }) })
      send('message_stop')
    },
  }
}

export function fixtureReply(url: string | URL | Request | undefined, delta: object, reason: Finish = 'stop',
  options: { id?: string; model?: string; usage?: Usage } = {}) {
  let body = ''
  const result = fixtureStream(url, frame => { body += frame }, { id: 'fixture-response', model: 'deepseek-flash', ...options })
  result.delta(delta)
  result.finish(reason)
  return new Response(body, eventStream)
}
