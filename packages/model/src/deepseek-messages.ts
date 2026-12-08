import { randomUUID } from 'node:crypto'
import type { Context } from '@earendil-works/pi-ai'
import { contentText } from '@earendil-works/pi-ai/utils/text'
import { declarationsEqual, normalizeContext } from '@earendil-works/pi-ai/utils/transcript'
import { record } from './model-failure.js'
import { parseToolArguments } from './tool-arguments.js'
import type { ModelInfo, ReasoningEffort, Tool, ToolCall } from './types.js'

export function isDeepSeekMessages(model: Pick<ModelInfo, 'provider' | 'api'>) {
  return model.provider === 'deepseek' && model.api === 'anthropic-messages'
}

export function prepareDeepSeekMessages(context: Context, effort: ReasoningEffort = 'high') {
  const { messages } = normalizeContext(context)
  const { active, deferred, additions } = deepSeekToolState(messages)
  return preparePayload(messages, active, deferred, additions, effort)
}

export function deepSeekToolState(messages: Context['messages']) {
  const active = new Map<string, Tool>()
  const deferred = new Map<string, number>()
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'system') continue
    let rebuild = active.size === 0
    for (const { name } of message.toolsRemoved ?? []) {
      if (active.delete(name)) rebuild = true
    }
    for (const tool of message.toolsAdded ?? []) {
      const previous = active.get(tool.name)
      if (!previous) deferred.set(tool.name, index)
      else if (!declarationsEqual(previous, tool)) rebuild = true
      active.set(tool.name, tool)
    }
    // DeepSeek requires one immediate tool and only supports additions in history.
    // https://api-docs.deepseek.com/guides/anthropic_api/#loading-deferred-tools
    if (rebuild) deferred.clear()
  }

  const additions = new Map<number, string[]>()
  for (const [name, index] of deferred) {
    const names = additions.get(index) ?? []
    names.push(name)
    additions.set(index, names)
  }
  return { active, deferred, additions }
}

function preparePayload(messages: Context['messages'], active: Map<string, Tool>, deferred: Map<string, number>,
  additions: Map<number, string[]>, effort: ReasoningEffort) {
  // Pi moves in-history system messages past tool results. Keep an anchor through that
  // conversion even when an update has no text, then replace it before sending the payload.
  const anchors = new Map<string, { names: string[]; afterResults: boolean }>()
  const projected = messages.map((message, index) => {
    const names = additions.get(index)
    if (message.role !== 'system' || !names) return message
    const anchor = randomUUID()
    anchors.set(anchor, { names, afterResults: messages[index - 1]?.role === 'toolResult' })
    const text = contentText(message.content)
    return { ...message, content: text ? `${anchor}\n\n${text}` : anchor }
  })

  return {
    context: { messages: projected },
    onPayload(payload: unknown) {
      const { thinking: _thinking, output_config: _outputConfig, ...request } = withoutCacheControl(payload)
      if (Array.isArray(request.system)) request.system = request.system.map(withoutCacheControl)
      if (Array.isArray(request.tools)) request.tools = request.tools.map(value => {
        const tool = withoutCacheControl(value)
        const name = String(tool.name)
        const definition = active.get(name)
        return definition ? { ...tool, input_schema: definition.parameters, ...(deferred.has(name) && { defer_loading: true }) } : tool
      })
      if (Array.isArray(request.messages)) {
        const toolUpdates: Record<string, unknown>[] = []
        const wire = request.messages.map(value => {
          const message = { ...record(value) }
          // Pi wraps the latest string to attach its cache marker. Use one shape at every turn.
          if (message.role === 'user' && typeof message.content === 'string') {
            message.content = [{ type: 'text', text: message.content }]
          } else if (Array.isArray(message.content)) {
            message.content = message.content.flatMap(value => {
              const block = withoutCacheControl(value)
              if (message.role !== 'system' || block.type !== 'text' || typeof block.text !== 'string') return [block]
              const [anchor] = block.text.split('\n', 1)
              const addition = anchors.get(anchor)
              if (!addition) return [block]
              if (addition.afterResults) toolUpdates.push(message)
              const text = block.text.slice(anchor.length + 2)
              return [
                ...(text ? [{ ...block, text }] : []),
                ...addition.names.map(name => ({ type: 'tool_addition', tool: { type: 'tool_reference', name } })),
              ]
            })
          }
          return message
        })
        // A user follow-up without an intervening assistant must not move the saved activation.
        for (const message of toolUpdates.reverse()) {
          const update = wire.indexOf(message)
          // Pi flushes system updates before the next assistant and may rewrite call IDs.
          for (let result = update - 1; result >= 0 && wire[result].role !== 'assistant'; result--) {
            const entry = wire[result]
            if (entry.role !== 'user' || !Array.isArray(entry.content)
              || !entry.content.some(block => record(block).type === 'tool_result')) continue
            if (update > result + 1) wire.splice(result + 1, 0, ...wire.splice(update, 1))
            break
          }
        }
        request.messages = wire
      }
      if (effort === 'off') return { ...request, thinking: { type: 'disabled' } }
      const supportedEffort = effort === 'low' || effort === 'max' ? effort : 'high'
      return { ...request, thinking: { type: 'enabled' }, output_config: { effort: supportedEffort } }
    },
  }
}

function withoutCacheControl(value: unknown) {
  const { cache_control: _cacheControl, ...rest } = record(value)
  return rest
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
