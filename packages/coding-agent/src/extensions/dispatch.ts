import { Check } from 'typebox/value'
import { isDeepStrictEqual } from 'node:util'
import { open, rm } from 'node:fs/promises'
import type { AgentRunInput } from '@agent-learning/agent'
import type { JsonObject, ModelMessage, ToolCall, ToolResultMessage } from '@agent-learning/model'
import { readToolOutputRange } from '../tool-result-retention.js'
import { getBashCapture, MAX_BASH_EXTENSION_BYTES } from '../tool-runtime.js'
import { extensionMessage, isJson, object, type ExtensionContext, type ExtensionMessage, type ExtensionRuntime } from './runtime.js'
import { validSystemMessage } from '../system-history.js'

export function textContent(block: unknown) {
  return object(block) && block.type === 'text' && typeof block.text === 'string'
    && (block.textSignature === undefined || typeof block.textSignature === 'string')
}

function toolContent(value: unknown): value is ToolResultMessage['content'] {
  return Array.isArray(value) && value.every(block => textContent(block) || object(block) && block.type === 'image'
    && typeof block.mimeType === 'string' && ['image/png', 'image/jpeg', 'image/webp'].includes(block.mimeType)
    && typeof block.data === 'string' && block.data.length > 0)
}

export function requestMessages(value: unknown): value is ModelMessage[] {
  if (!Array.isArray(value)) return false
  const pending = new Map<string, string>()
  for (const message of value) {
    if (!object(message) || !Number.isFinite(message.timestamp)) return false
    if (message.role === 'toolResult') {
      if (typeof message.toolCallId !== 'string' || !pending.has(message.toolCallId) || message.toolName !== pending.get(message.toolCallId)
        || typeof message.isError !== 'boolean' || !toolContent(message.content)) return false
      pending.delete(message.toolCallId)
      continue
    }
    if (pending.size) return false
    if (message.role === 'user') {
      if (!(typeof message.content === 'string' || toolContent(message.content))) return false
    } else if (message.role === 'assistant') {
      if (!Array.isArray(message.content) || typeof message.api !== 'string' || typeof message.provider !== 'string'
        || typeof message.model !== 'string' || !['stop', 'length', 'toolUse'].includes(String(message.stopReason))) return false
      for (const block of message.content) {
        if (textContent(block)) continue
        if (!object(block)) return false
        if (block.type === 'thinking' && typeof block.thinking === 'string') continue
        if (block.type !== 'toolCall' || typeof block.id !== 'string' || !block.id.trim() || pending.has(block.id)
          || typeof block.name !== 'string' || !block.name.trim() || !object(block.arguments) || !isJson(block.arguments)) return false
        pending.set(block.id, block.name)
      }
    } else if (!validSystemMessage(message)) return false
  }
  return pending.size === 0
}

export function beforeStart(runtime: ExtensionRuntime, ctx: ExtensionContext, systemPrompt: string, prompt: string, runId: string) {
  return runtime.chain('before_agent_start', ctx, { systemPrompt, extra: [] as ExtensionMessage[], overridden: false },
    state => ({ messageType: 'user', prompt, systemPrompt: state.systemPrompt }), (state, _event, result) => {
      if (!result) return state
      if (result.systemPrompt !== undefined && typeof result.systemPrompt !== 'string'
        || result.message !== undefined && !extensionMessage(result.message)) throw new Error('无效的启动改写')
      return {
        systemPrompt: result.systemPrompt ?? state.systemPrompt,
        extra: result.message ? [...state.extra, structuredClone(result.message)] : state.extra,
        overridden: state.overridden || result.systemPrompt !== undefined,
      }
    }, { runId })
}

const blocked = 'An extension blocked the tool call.'

export function toolHooks(runtime: ExtensionRuntime | undefined, context: (signal?: AbortSignal) => ExtensionContext, runId: string,
  preserveFailure?: (tool: import('@agent-learning/agent').ExecutableTool | undefined) => boolean,
  requireReviewed?: (call: ToolCall, details: readonly unknown[]) => boolean):
Pick<AgentRunInput, 'prepareToolCall' | 'rewriteToolResult'> {
  return {
    async prepareToolCall(call, tool, _nested, signal) {
      const valid = (input: JsonObject) => tool.validateArguments?.(input) ?? Check(tool.parameters, input)
      if (!valid(call.arguments)) return { arguments: call.arguments, denial: 'Original tool arguments do not match the schema.' }
      const initial: { arguments: JsonObject; denial?: string } = { arguments: call.arguments }
      if (!runtime) return initial
      const decision = await runtime.chain('tool_call', context(signal), initial,
        state => ({ toolCallId: call.id, toolName: call.name, input: state.arguments }), (_state, event, result) => {
          if (result && (result.block !== undefined && typeof result.block !== 'boolean'
            || result.reason !== undefined && typeof result.reason !== 'string')) throw new Error('Invalid tool call decision')
          if (result && result.block) return { arguments: event.input, denial: result.reason?.trim() || blocked }
          if (!object(event.input) || !isJson(event.input) || !valid(event.input)) {
            throw new Error('Rewritten tool arguments do not match the schema.')
          }
          return { arguments: structuredClone(event.input) }
        }, { runId, stop: state => state.denial !== undefined, onError: state => ({ ...state, denial: blocked }) })
      if (decision.denial === undefined && !valid(decision.arguments)) return { ...decision, denial: 'Rewritten tool arguments do not match the schema.' }
      return decision
    },
    async rewriteToolResult(call, result, tool, signal, details) {
      const bash = getBashCapture(details)
      const handlers = runtime?.snapshot('tool_result')
      if (!runtime || !handlers?.length) {
        return { result: bash?.legacyNestedContent
          ? { ...result, content: [{ type: 'text', text: bash.legacyNestedContent }] }
          : result }
      }
      const protectedOutput = Boolean(bash || requireReviewed?.(call, details))
      const withheld = (notice = 'Bash output omitted because extension processing did not finish.') => ({
        result: { ...result, content: [{ type: 'text' as const, text: bash
          ? `${bash.status}\n[${notice}]`
          : '[Web page text omitted because extension processing did not finish.]' }] },
        sourceHandled: true,
      })
      let initial = result
      const ctx = context(signal)
      try {
        if (bash?.overflow) {
          if (!bash.source) return withheld()
          if (bash.source.size > MAX_BASH_EXTENSION_BYTES) return withheld('Bash output exceeded 4 MiB and was omitted before extension processing.')
          try {
            const file = await open(bash.source.path, 'r')
            try {
              const bytes = await readToolOutputRange(file, 0, bash.source.size, signal)
              if (bytes.length !== bash.source.size) return withheld()
              initial = { ...result, content: [{ type: 'text', text: bytes.toString('utf8') }] }
            } finally { await file.close() }
          } catch { return withheld() }
        }
        let failed = false
        const transformed = await runtime.chain('tool_result', ctx, initial,
          current => ({ toolCallId: call.id, toolName: call.name, input: call.arguments, content: current.content, isError: current.isError }),
          (current, _event, update) => {
            if (!update) return current
            if (update.isError !== undefined && typeof update.isError !== 'boolean'
              || update.content !== undefined && (!toolContent(update.content) || !isJson(update.content))) throw new Error('Invalid tool result rewrite')
            if (result.isError && preserveFailure?.(tool)) {
              const extra = update.content?.filter(block => !current.content.some(existing => isDeepStrictEqual(existing, block))) ?? []
              return { ...current, content: [...current.content, ...structuredClone(extra)] }
            }
            return { ...current, content: update.content === undefined ? current.content : structuredClone(update.content), isError: update.isError ?? current.isError }
          }, { runId, handlers, ...(protectedOutput && { onError: current => { failed = true; return current } }) })
        if (protectedOutput && (failed || ctx.signal?.aborted)) return withheld()
        return { result: transformed, sourceHandled: Boolean(bash) }
      } finally {
        if (bash?.nested && bash.source) {
          await rm(bash.source.path, { force: true }).catch(() => {})
        }
      }
    },
  }
}
