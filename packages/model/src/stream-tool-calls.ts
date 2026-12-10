import type { Api, AssistantMessage as PiMessage } from '@earendil-works/pi-ai'
import { record } from './model-failure.js'
import { parseToolArguments, validateToolArguments } from './tool-arguments.js'
import type { AssistantMessage, JsonObject } from './types.js'

type CompletionCall = { id: string; name: string; text: string; custom: boolean }
function fromCompletionWire(call: CompletionCall): AssistantMessage['content'][number] {
  return {
    type: 'toolCall', id: call.id, name: call.name,
    ...(call.custom ? { arguments: { input: call.text } } : parseToolArguments(call.text)),
  }
}

export function collectToolCalls(api: Api) {
  const messages = api === 'anthropic-messages'
  const google = api === 'google-generative-ai' || api === 'google-vertex'
  const blockIndexes = new Set<number>()
  const responseCalls = new Map<unknown, string>()
  const argumentDeltas = new Map<number, string>()
  const completeArguments = new Map<string, string>()
  const responseToolIds = new Map<string, string>()
  const firstResponseToolIds = new Map<string, string>()
  const wireInputs = new Map<number, ReturnType<typeof validateToolArguments>>()
  const googleToolIds: (string | undefined)[] = []
  let messagesToolCount = 0
  const completionCalls = new Map<number, CompletionCall>()
  let unindexedCompletion = false
  const contentOf = (message: PiMessage, endIndex?: number, terminal = false): AssistantMessage['content'] => {
    let ordinal = 0
    const indexed = terminal ? [...completionCalls.values()] : []
    const ids = indexed.flatMap(call => call.id ? [call.id] : [])
    const rebuildIndexed = !unindexedCompletion && ids.length !== new Set(ids).size
    let rebuilt = false
    const toolIds = new Set<string>()
    return message.content.flatMap((block, index): AssistantMessage['content'] => {
      if (block.type !== 'toolCall') return [block]
      // Pi may merge two indices on the first fragment and create a nameless block on a later fragment.
      if (rebuildIndexed) {
        if (rebuilt) return []
        rebuilt = true
        return indexed.map(fromCompletionWire)
      }
      const position = ordinal++
      const call = { ...block, arguments: block.arguments as JsonObject }
      if (!terminal && index !== endIndex) return [call]
      if (terminal && block.id) {
        // Pi Completions can merge distinct wire indices that share an ID.
        const sameId = indexed.filter(call => call.id === block.id)
        if (sameId.length > 1) {
          if (toolIds.has(block.id)) return []
          toolIds.add(block.id)
          return sameId.map(fromCompletionWire)
        }
      }
      const raw = completeArguments.get(block.id) ?? argumentDeltas.get(index)
      const id = googleToolIds[position] ?? (terminal ? responseToolIds.get(block.id) ?? block.id : block.id)
      const initial = wireInputs.get(position)
      if (initial?.argumentsError) return [{ ...call, id, ...initial }]
      if (raw) {
        const { argumentsError: _repaired, ...original } = call
        return [{ ...original, id, ...parseToolArguments(raw) }]
      }
      return [{ ...call, id, ...(initial ?? validateToolArguments(block.arguments)) }]
    })
  }
  const observeToolArguments = (event: Record<string, unknown>) => {
    if (messages && event.type === 'content_block_start' && typeof event.index === 'number') {
      if (blockIndexes.has(event.index)) throw new Error('Duplicate Messages content block index.')
      blockIndexes.add(event.index)
      const block = record(event.content_block)
      if (block.type === 'tool_use') {
        if (Object.hasOwn(block, 'input')) wireInputs.set(messagesToolCount, validateToolArguments(block.input))
        messagesToolCount++
      }
    }
    if (google && Array.isArray(event.candidates)) {
      const parts = record(record(event.candidates[0]).content).parts
      if (Array.isArray(parts)) for (const part of parts) {
        const call = record(part).functionCall
        if (!call) continue
        const { id, args } = record(call)
        if (args !== undefined) wireInputs.set(googleToolIds.length, validateToolArguments(args))
        googleToolIds.push(typeof id === 'string' && id ? id : undefined)
      }
    }
    if (event.type === 'response.output_item.added' || event.type === 'response.output_item.done') {
      const item = record(event.item)
      if (item.type === 'function_call') {
        const id = `${item.call_id}|${item.id}`
        responseCalls.set(event.output_index, id)
        if (typeof item.call_id === 'string' && item.call_id) {
          const firstId = firstResponseToolIds.get(item.call_id)
          if (firstId) responseToolIds.set(id, firstId)
          else firstResponseToolIds.set(item.call_id, id)
        }
        if (typeof item.arguments === 'string' && item.arguments) completeArguments.set(id, item.arguments)
      }
    }
    const responseCall = responseCalls.get(event.output_index)
    if (responseCall && event.type === 'response.function_call_arguments.done' && typeof event.arguments === 'string') {
      completeArguments.set(responseCall, event.arguments)
    }
    if (responseCall && event.type === 'response.function_call_arguments.delta' && typeof event.delta === 'string') {
      completeArguments.set(responseCall, (completeArguments.get(responseCall) ?? '') + event.delta)
    }
    if (api !== 'openai-completions' || !Array.isArray(event.choices)) return
    const calls = record(record(event.choices[0]).delta).tool_calls
    if (!Array.isArray(calls)) return
    for (const value of calls) {
      const call = record(value)
      if (typeof call.index !== 'number') { unindexedCompletion = true; continue }
      const current = completionCalls.get(call.index) ?? { id: '', name: '', text: '', custom: false }
      const fn = record(call.function), customInput = record(call.custom)
      if (typeof call.id === 'string' && call.id) current.id = call.id
      if (typeof fn.name === 'string') current.name = fn.name
      if (typeof customInput.name === 'string') { current.name = customInput.name; current.custom = true }
      if (typeof fn.arguments === 'string') current.text += fn.arguments
      if (typeof customInput.input === 'string') current.text += customInput.input
      completionCalls.set(call.index, current)
    }
  }

  return {
    contentOf, observeToolArguments,
    append(index: number, delta: string) {
      if (delta) argumentDeltas.set(index, (argumentDeltas.get(index) ?? '') + delta)
    },
  }
}
