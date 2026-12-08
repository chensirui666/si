import type { ModelRequest, ModelRequestProgress, ModelUsage } from '@agent-learning/model'

export type ModelRequestPurpose = 'main' | 'title' | 'compaction' | 'goal-judge'
export type SessionModelRequest = (ModelRequest | ModelRequestProgress) & (
  | { purpose: 'main'; runId: string; stepId: string }
  | { purpose: Exclude<ModelRequestPurpose, 'main'>; runId?: string; stepId?: never }
)

export type SessionModelUsage = {
  turns: number
  steps: number
  requests: number
  llmMs: number | null
  averageFirstOutputMs: number | null
  outputTokensPerSecond: number | null
  inputTokens: number | null
  outputTokens: number | null
  cacheReadTokens: number | null
  cacheWriteTokens: number | null
  cacheHitRate: number | null
  cacheCoverage: { requests: number; inputTokens: number }
  cacheWriteCoverage?: SessionModelUsage['cacheCoverage']
}

type Sample = {
  runId: string
  stepId: string
  stepSettled?: boolean
  usage?: ModelUsage
  durationMs?: number
  startedAt?: number
  firstOutputAt?: number
  endedAt?: number
}

export function summarizeModelUsage(requests: readonly Sample[], legacy: readonly Sample[] = []): SessionModelUsage {
  const turns = new Set<string>()
  const steps = new Set<string>()
  const sums: ModelUsage = {}
  let llmMs = 0, firstOutputMs = 0, firstOutputs = 0, generationMs = 0, generationTokens = 0
  let cacheRequests = 0, cacheInput = 0, cacheRead = 0
  let writeRequests = 0, writeInput = 0
  for (const sample of [...requests, ...legacy]) {
    turns.add(sample.runId)
    if (sample.stepSettled !== false) steps.add(JSON.stringify([sample.runId, sample.stepId]))
    const { usage, durationMs, startedAt, firstOutputAt, endedAt } = sample
    llmMs += durationMs ?? 0
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite'] as const) {
      if (usage?.[key] !== undefined) sums[key] = (sums[key] ?? 0) + usage[key]
    }
    if (usage?.input !== undefined && usage.cacheRead !== undefined) {
      cacheRequests++
      cacheInput += usage.input
      cacheRead += usage.cacheRead
    }
    if (usage?.cacheWrite !== undefined) {
      writeRequests++
      writeInput += usage.input ?? 0
    }
    if (firstOutputAt === undefined || startedAt === undefined || firstOutputAt < startedAt) continue
    firstOutputMs += firstOutputAt - startedAt
    firstOutputs++
    if (endedAt !== undefined && endedAt > firstOutputAt && usage?.output !== undefined) {
      generationMs += endedAt - firstOutputAt
      generationTokens += usage.output
    }
  }
  return {
    turns: turns.size, steps: steps.size, requests: requests.length,
    llmMs: requests.length ? llmMs : null,
    averageFirstOutputMs: firstOutputs ? firstOutputMs / firstOutputs : null,
    outputTokensPerSecond: generationMs ? generationTokens * 1000 / generationMs : null,
    inputTokens: sums.input ?? null, outputTokens: sums.output ?? null, cacheReadTokens: sums.cacheRead ?? null,
    cacheWriteTokens: sums.cacheWrite ?? null, cacheHitRate: cacheInput ? cacheRead / cacheInput : null,
    cacheCoverage: { requests: cacheRequests, inputTokens: cacheInput },
    cacheWriteCoverage: { requests: writeRequests, inputTokens: writeInput },
  }
}
