import type { JsonObject, ToolCall } from './types.js'

export function validateToolArguments(value: unknown, text?: string): Pick<ToolCall, 'arguments' | 'argumentsError'> {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const prototype = Object.getPrototypeOf(value)
    if (prototype === Object.prototype || prototype === null) return { arguments: value as JsonObject }
  }
  return { arguments: {}, argumentsError: `Tool arguments must be a JSON object.\n\nReceived arguments:\n${text ?? JSON.stringify(value)}` }
}

export function parseToolArguments(text: string): Pick<ToolCall, 'arguments' | 'argumentsError'> {
  if (!text.trim()) return { arguments: {} }
  try {
    return validateToolArguments(JSON.parse(text), text)
  } catch {
    return { arguments: {}, argumentsError: `Tool arguments are not valid JSON.\n\nReceived arguments:\n${text}` }
  }
}
