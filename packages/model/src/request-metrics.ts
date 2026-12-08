import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { record } from './model-failure.js'
import { modelUsage, readProviderUsage } from './request-usage.js'
import type { ModelInfo, ModelRequest, ModelRequestProgress, ModelStopReason, ModelStreamOptions } from './types.js'

// Google GenAI uses Node's fetch internally and Pi 1.5.2 rejects a custom fetch for it.
// Scope dispatch events to the SDK call without replacing global fetch.
// https://github.com/nodejs/undici/blob/main/docs/docs/api/DiagnosticsChannel.md#event-undicirequestcreate
const googleDispatch = new AsyncLocalStorage<() => void>()
channel('undici:request:create').subscribe(value => {
  const dispatch = googleDispatch.getStore()
  if (!dispatch) return
  const { method, path } = record(record(value).request)
  if (method === 'POST' && typeof path === 'string' && path.includes(':streamGenerateContent')) dispatch()
})

export function observeGoogleDispatch<T>(dispatch: () => void, run: () => T): T {
  return googleDispatch.run(dispatch, run)
}

function nonempty(...values: unknown[]) {
  return values.some(value => typeof value === 'string' && value.length > 0)
}

function hasOutput(event: Record<string, unknown>): boolean {
  const type = event.type
  if (type === 'content_block_start') {
    const block = record(event.content_block)
    return nonempty(block.text, block.thinking) || block.type === 'tool_use' && nonempty(block.name)
  }
  if (type === 'content_block_delta') {
    const delta = record(event.delta)
    return nonempty(delta.text, delta.thinking, delta.partial_json)
  }
  if (type === 'response.output_item.added' || type === 'response.output_item.done') {
    const item = record(event.item)
    return (item.type === 'function_call' || item.type === 'custom_tool_call') && nonempty(item.name, item.arguments, item.input)
  }
  if (typeof type === 'string' && /^response\.(?:output_text|reasoning_text|reasoning_summary_text|function_call_arguments|custom_tool_call_input|refusal)\.delta$/.test(type)) {
    return nonempty(event.delta)
  }
  if (Array.isArray(event.choices)) return event.choices.some(choice => {
    const delta = record(record(choice).delta)
    return nonempty(delta.content, delta.reasoning_content, delta.reasoning, delta.reasoning_text)
      || Array.isArray(delta.content) && delta.content.some(part => {
        const { text, thinking } = record(part)
        return nonempty(part, text) || Array.isArray(thinking) && thinking.some(detail => nonempty(record(detail).text))
      })
      || Array.isArray(delta.tool_calls) && delta.tool_calls.some(call => {
        const tool = record(record(call).function)
        const custom = record(record(call).custom)
        return nonempty(tool.name, tool.arguments, custom.name, custom.input)
      })
  })
  if (Array.isArray(event.candidates)) return event.candidates.some(candidate => {
    const parts = record(record(candidate).content).parts
    return Array.isArray(parts) && parts.some(part => nonempty(record(part).text, record(record(part).functionCall).name))
  })
  return false
}

function now() { return { time: Date.now(), monotonic: performance.now() } }

export function trackModelRequests(model: ModelInfo, options?: ModelStreamOptions) {
  let active: { id: string; start: ReturnType<typeof now>; firstOutputAt?: number; transportEnd?: ReturnType<typeof now> } | undefined
  let usage: Parameters<typeof readProviderUsage>[1] = {}
  const checkpoint = (attempt: NonNullable<typeof active>, end: ReturnType<typeof now>): Omit<ModelRequest, 'stopReason'> => ({
    id: attempt.id, model: model.id, api: model.api, provider: model.provider, sessionId: options?.sessionId,
    startedAt: attempt.start.time, firstOutputAt: attempt.firstOutputAt, endedAt: Math.max(attempt.start.time, end.time),
    durationMs: Math.max(0, Math.round(end.monotonic - attempt.start.monotonic)), usage: modelUsage(usage, model.api),
  })
  const progress = (end: ReturnType<typeof now>) => {
    if (active && options?.onRequestProgress) {
      const entry: ModelRequestProgress = { ...checkpoint(active, end), stopReason: 'pending' }
      options.onRequestProgress(entry)
    }
  }
  const settle = (stopReason: ModelStopReason, end = now()) => {
    if (!active) return
    const attempt = active
    active = undefined
    options?.onRequestSettled?.({ ...checkpoint(attempt, end), stopReason })
  }
  return {
    dispatch() {
      if (active) settle('error', active.transportEnd)
      usage = {}
      active = { id: randomUUID(), start: now() }
      try { progress(active.start) }
      catch (error) { active = undefined; throw error }
    },
    transportEnded() { if (active) active.transportEnd = now() },
    observe(value: unknown, receivedAt: number) {
      const first = active && active.firstOutputAt === undefined && hasOutput(record(value))
      if (first && active) active.firstOutputAt = receivedAt
      const changed = readProviderUsage(value, usage)
      if (first || changed) progress(now())
    },
    get usage() { return modelUsage(usage, model.api) },
    settle,
  }
}
