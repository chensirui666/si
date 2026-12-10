import { record } from './model-failure.js'
import type { ModelUsage } from './types.js'

type ReportedUsage = ModelUsage & { thoughts?: number }

function count(...values: unknown[]): number | undefined {
  return values.find((value): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0)
}

export function readProviderUsage(value: unknown, usage: ReportedUsage): boolean {
  let changed = false
  const event = record(value)
  const choiceUsage = Array.isArray(event.choices) ? record(event.choices[0]).usage : undefined
  for (const raw of [event.usage ?? choiceUsage, record(event.message).usage, record(event.response).usage, event.usageMetadata, record(event.metadata).usage]) {
    if (!raw) continue
    const field = record(raw)
    const prompt = record(field.prompt_tokens_details)
    const input = record(field.input_tokens_details)
    const values: ReportedUsage = {
      input: count(field.input_tokens, field.prompt_tokens, field.promptTokenCount, field.inputTokens),
      output: count(field.output_tokens, field.completion_tokens, field.candidatesTokenCount, field.outputTokens),
      total: count(field.total_tokens, field.totalTokenCount, field.totalTokens),
      cacheRead: count(field.cache_read_input_tokens, input.cached_tokens, prompt.cached_tokens,
        field.prompt_cache_hit_tokens, field.cached_tokens, field.cachedContentTokenCount,
        record(field.promptTokensDetails).cachedTokens, record(field.promptTokenDetails).cachedTokens,
        record(field.prompt_token_details).cached_tokens, field.numCachedTokens, field.num_cached_tokens, field.cacheReadInputTokens),
      cacheWrite: count(field.cache_creation_input_tokens, input.cache_write_tokens, prompt.cache_write_tokens, field.cacheWriteInputTokens),
      thoughts: count(field.thoughtsTokenCount),
    }
    for (const [field, count] of Object.entries(values) as [keyof ReportedUsage, number | undefined][]) {
      if (count !== undefined && usage[field] !== count) {
        usage[field] = count
        changed = true
      }
    }
  }
  return changed
}

export function modelUsage(raw: ReportedUsage, api: string): ModelUsage | undefined {
  const { input, output, thoughts, cacheRead, cacheWrite, total } = raw
  const cached = (cacheRead ?? 0) + (cacheWrite ?? 0)
  // Match Pi's disjoint input buckets while keeping numbers that later usage frames omit.
  const uncached = input === undefined ? undefined : api === 'anthropic-messages' || api === 'bedrock-converse-stream' ? input : Math.max(0, input - cached)
  const usage: ModelUsage = {}
  if (uncached !== undefined) usage.input = uncached + cached
  if (output !== undefined || thoughts !== undefined) usage.output = (output ?? 0) + (thoughts ?? 0)
  if (total !== undefined) usage.total = total
  if (cacheRead !== undefined) usage.cacheRead = cacheRead
  if (cacheWrite !== undefined) usage.cacheWrite = cacheWrite
  return Object.keys(usage).length ? usage : undefined
}
