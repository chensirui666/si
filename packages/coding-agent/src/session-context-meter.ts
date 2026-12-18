import { createHash } from 'node:crypto'
import { estimateContextTokens, sameSelection, type ContextEstimate, type ModelContext, type ModelInfo, type ModelSelection } from '@agent-learning/model'

export type ContextMeterState = {
  selection: ModelSelection
  compactionId?: string
  lastMessageId?: string
  usage: { tokens: number; contextWindow: number; compactionTriggerTokens?: number; breakdown: ContextEstimate }
  anchor?: { input: number; estimate: number; configFingerprint: string; messagesFingerprint: string; messageCount: number }
}

type UsageAnchor = NonNullable<ContextMeterState['anchor']>
type UsageSample = UsageAnchor & { key: string; estimated?: true }
type MeterConfig = { memoryEnabled: boolean; configuration: Omit<ModelContext, 'messages'> }

function estimateTotal({ systemTokens, toolsTokens, messageTokens }: ContextEstimate) {
  return systemTokens + toolsTokens + messageTokens
}

function fingerprint(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function modelKey(model: ModelInfo) {
  return JSON.stringify([model.provider, model.id, model.defaultReasoningEffort])
}

function hasSystemSnapshot(context: ModelContext) {
  return context.messages.some(message => message.role === 'system' && message.snapshot)
}

function matchesUsagePrefix(context: ModelContext, model: ModelInfo, sample?: UsageSample): sample is UsageSample {
  return !!sample && sample.key === modelKey(model) && sample.messageCount <= context.messages.length
    && fingerprint(context.messages.slice(0, sample.messageCount)) === sample.messagesFingerprint
}

function calibratedTokens(sample: UsageAnchor, estimate: number) {
  return Math.max(0, sample.input + estimate - sample.estimate)
}

export class SessionContextMeter {
  private sample?: UsageSample
  private gateSample?: UsageSample
  private meterHeader?: Pick<ContextEstimate, 'systemTokens' | 'toolsTokens'> & { key: string }
  private configurationKeyBeforeMemory?: string

  constructor(private readonly triggerTokens?: () => number | undefined) {}

  hasSample() { return !!this.sample }

  resetSamples() {
    this.sample = this.gateSample = undefined
  }

  clearConfigPin() { this.configurationKeyBeforeMemory = undefined }

  snapshotConfig({ memoryEnabled, configuration }: MeterConfig) {
    return JSON.stringify([memoryEnabled, configuration])
  }

  pinConfig(snapshot: string) { this.configurationKeyBeforeMemory = snapshot }

  private configFingerprint(config: MeterConfig) {
    // Persisted anchors hash the JSON string of the serialized configuration key.
    return fingerprint(this.configurationKeyBeforeMemory ?? this.snapshotConfig(config))
  }

  private usageAnchor(context: ModelContext, input: number, estimate: number, config: MeterConfig): UsageAnchor {
    return { input, estimate, configFingerprint: this.configFingerprint(config),
      messageCount: context.messages.length, messagesFingerprint: fingerprint(context.messages) }
  }

  private rememberHeader(model: ModelInfo, { systemTokens, toolsTokens }: ContextEstimate) {
    this.meterHeader = { key: modelKey(model), systemTokens, toolsTokens }
  }

  recordTerminal(context: ModelContext, model: ModelInfo, input: number | undefined, config: MeterConfig) {
    const breakdown = estimateContextTokens(context, model)
    this.rememberHeader(model, breakdown)
    if (input !== undefined && input > 0) this.sample = this.gateSample = {
      ...this.usageAnchor(context, input, estimateTotal(breakdown), config), key: modelKey(model),
    }
  }

  onCompacted(model: ModelInfo, getContext: () => ModelContext) {
    this.resetSamples()
    if (this.meterHeader?.key !== modelKey(model)) this.rememberHeader(model, estimateContextTokens(getContext(), model))
  }

  estimate(context: ModelContext, model?: ModelInfo) {
    return estimateTotal(estimateContextTokens(context, model))
  }

  pressure(context: ModelContext, model: ModelInfo, config: MeterConfig) {
    const estimate = this.estimate(context, model), sample = this.gateSample
    return matchesUsagePrefix(context, model, sample) && sample.configFingerprint === this.configFingerprint(config)
      ? calibratedTokens(sample, estimate) : estimate
  }

  compactionTriggerTokens(model: ModelInfo): number {
    const inputBudget = Math.max(1, model.contextWindow - model.maxTokens)
    const margin = Math.min(16_384, Math.floor(inputBudget / 8))
    const defaultTrigger = Math.min(Math.floor(model.contextWindow * 0.8), inputBudget - margin)
    return Math.max(1, Math.min(this.triggerTokens?.() ?? Infinity, defaultTrigger))
  }

  measure(context: ModelContext, model: ModelInfo, compacted = false): Pick<ContextMeterState, 'usage' | 'anchor'> {
    const breakdown = estimateContextTokens(context, model)
    // Admission builds a provisional header. Reuse the last complete one only without a system snapshot.
    const header = this.meterHeader
    if (header?.key === modelKey(model) && !hasSystemSnapshot(context)) {
      breakdown.systemTokens = header.systemTokens
      breakdown.toolsTokens = header.toolsTokens
    }
    const estimate = estimateTotal(breakdown)
    const usage = { tokens: estimate, contextWindow: model.contextWindow, compactionTriggerTokens: this.compactionTriggerTokens(model), breakdown }
    const sample = this.sample
    if (compacted || !matchesUsagePrefix(context, model, sample)) return { usage }
    const { key: _key, estimated, ...anchor } = sample
    usage.tokens = calibratedTokens(anchor, estimate)
    return { usage, ...(!estimated && { anchor }) }
  }

  restore({ model, selection, lastMessageId, compactionId, saved, config, getContext }: {
    model?: ModelInfo
    selection?: ModelSelection
    lastMessageId?: string
    compactionId?: string
    saved?: ContextMeterState
    config: MeterConfig
    getContext: () => ModelContext
  }) {
    if (!model || !lastMessageId) return null
    const compactionTriggerTokens = this.compactionTriggerTokens(model)
    if (saved && sameSelection(saved.selection, selection)
      && saved.lastMessageId === lastMessageId && saved.compactionId === compactionId) {
      this.rememberHeader(model, saved.usage.breakdown)
      const key = modelKey(model)
      // Only live requests calibrate the budget gate. Older snapshots can still calibrate the display.
      this.sample = saved.anchor ? { ...saved.anchor, key } : {
        ...this.usageAnchor(getContext(), saved.usage.tokens, estimateTotal(saved.usage.breakdown), config), key, estimated: true,
      }
      return { ...saved.usage, contextWindow: model.contextWindow, compactionTriggerTokens }
    }
    const context = getContext()
    if (hasSystemSnapshot(context)) return this.measure(context, model).usage
    // Older sessions can recover effective messages but have no saved prompt or tool estimates.
    const { messageTokens } = estimateContextTokens({ messages: context.messages }, model)
    return { tokens: messageTokens, contextWindow: model.contextWindow, compactionTriggerTokens, breakdown: { messageTokens } }
  }
}
