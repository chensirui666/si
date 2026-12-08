import { record } from './model-failure.js'
import { parseToolArguments } from './tool-arguments.js'
import type { ModelContext, ModelInfo, ReasoningEffort, ToolCall } from './types.js'

export function isDeepSeekMessages(model: Pick<ModelInfo, 'provider' | 'api'>) {
  return model.provider === 'deepseek' && model.api === 'anthropic-messages'
}

export function deepSeekMessagesPayload(payload: unknown, tools: ModelContext['tools'], effort: ReasoningEffort = 'high') {
  const { thinking: _thinking, output_config: _outputConfig, ...request } = record(payload)
  if (tools?.length && Array.isArray(request.tools)) {
    const schemas = new Map(tools.map(tool => [tool.name, tool.parameters]))
    request.tools = request.tools.map(value => {
      const tool = record(value)
      const schema = typeof tool.name === 'string' ? schemas.get(tool.name) : undefined
      return schema ? { ...tool, input_schema: schema } : value
    })
  }
  if (effort === 'off') return { ...request, thinking: { type: 'disabled' } }
  const supportedEffort = effort === 'low' || effort === 'max' ? effort : 'high'
  return { ...request, thinking: { type: 'enabled' }, output_config: { effort: supportedEffort } }
}

type ToolInput = { id: string; initial: unknown; json: string }

export function trackDeepSeekMessages() {
  const blocks = new Map<number, ToolInput | undefined>()
  const usedIndexes = new Set<number>()
  const toolIds = new Set<string>()
  const inputs = new Map<string, Pick<ToolCall, 'arguments' | 'argumentsError'>>()
  let started = false
  let complete = false

  return {
    inputs,
    get complete() { return complete },
    observe(value: unknown) {
      const event = record(value)
      const { type, index } = event
      if (type === 'message_start') {
        if (started) throw new Error('Model stream has a duplicate message_start')
        started = true
        return
      }
      if (type === 'message_stop' || type === 'message_delta') {
        if (!started || complete || blocks.size) throw new Error('Model stream ended before all message blocks were closed')
        complete = type === 'message_stop'
        return
      }
      if (type !== 'content_block_start' && type !== 'content_block_delta' && type !== 'content_block_stop') return
      if (!started || complete || typeof index !== 'number' || !Number.isInteger(index) || index < 0) {
        throw new Error('Model stream has a content block outside its message')
      }
      if (type === 'content_block_start') {
        if (usedIndexes.has(index)) throw new Error('Model stream has a duplicate content block index')
        usedIndexes.add(index)
        const block = record(event.content_block)
        let input: ToolInput | undefined
        if (block.type === 'tool_use') {
          if (typeof block.id !== 'string' || !block.id || toolIds.has(block.id)) throw new Error('Model stream has an invalid tool call ID')
          toolIds.add(block.id)
          input = { id: block.id, initial: 'input' in block ? block.input : {}, json: '' }
        }
        blocks.set(index, input)
        return
      }
      if (!blocks.has(index)) throw new Error('Model stream has a fragment for a closed content block')
      const input = blocks.get(index)
      if (type === 'content_block_delta') {
        const delta = record(event.delta)
        if (input || delta.type === 'input_json_delta') {
          if (!input || delta.type !== 'input_json_delta' || typeof delta.partial_json !== 'string') {
            throw new Error('Model stream has an invalid tool call fragment')
          }
          input.json += delta.partial_json
        }
        return
      }
      // Pi 1.5.2 finalizes every call from deltas, even when Messages sent the entire input at block start.
      if (input) inputs.set(input.id, parseToolArguments(input.json || (JSON.stringify(input.initial) ?? 'null')))
      blocks.delete(index)
    },
  }
}
