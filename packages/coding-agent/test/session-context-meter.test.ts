import { createHash } from 'node:crypto'
import { defaultSelection, estimateContextTokens, type ModelContext, type ModelInfo } from '@agent-learning/model'
import { Type } from 'typebox'
import { describe, expect, it, vi } from 'vitest'
import { SessionContextMeter, type ContextMeterState } from '../src/session-context-meter.js'

const model: ModelInfo = {
  provider: 'test', id: 'small', name: 'Small', api: 'openai-completions', defaultReasoningEffort: 'off',
  contextWindow: 10_000, maxTokens: 1000,
}
const config = { memoryEnabled: true, configuration: {
  systemPrompt: 'Base instructions', tools: [{ name: 'read', description: 'Read a file', parameters: Type.Object({}) }],
} }
const user = (content: string) => ({ role: 'user' as const, content, timestamp: 1 })
const context: ModelContext = { ...config.configuration, messages: [user('Hello')] }
const appended = { ...context, messages: [...context.messages, user('Continue')] }
const provisional = { messages: context.messages }
const snapshot: ModelContext = { messages: [{ role: 'system', snapshot: true, content: 'Updated'.repeat(80), timestamp: 2 }, ...context.messages] }
const breakdown = estimateContextTokens(context, model)
const total = breakdown.systemTokens + breakdown.toolsTokens + breakdown.messageTokens
const selection = defaultSelection(model)
const history = { model, selection, lastMessageId: 'last', compactionId: 'summary', config }

function sampled() {
  const meter = new SessionContextMeter()
  meter.recordTerminal(context, model, 900, config)
  return meter
}

function savedState(): ContextMeterState {
  return { selection, lastMessageId: history.lastMessageId, compactionId: history.compactionId, ...sampled().measure(context, model) }
}

describe('SessionContextMeter', () => {
  it('首次按三项估算，实报后只校准总量并保留原存储格式的指纹', () => {
    const meter = new SessionContextMeter()
    expect(meter.hasSample()).toBe(false)
    expect(meter.measure(context, model)).toEqual({ usage: {
      tokens: total, contextWindow: 10_000, compactionTriggerTokens: 7875, breakdown,
    } })
    meter.recordTerminal(context, model, 900, config)
    const next = estimateContextTokens(appended, model)
    const tokens = 900 + next.messageTokens - breakdown.messageTokens
    const hash = (value: string) => createHash('sha256').update(value).digest('hex')
    expect(meter.measure(appended, model)).toEqual({
      usage: { tokens, contextWindow: 10_000, compactionTriggerTokens: 7875, breakdown: next },
      anchor: { input: 900, estimate: total, messageCount: 1, messagesFingerprint: hash(JSON.stringify(context.messages)),
        configFingerprint: hash(JSON.stringify(JSON.stringify([true, config.configuration]))) },
    })
    expect(meter.pressure(appended, model, config)).toBe(tokens)
  })

  it('展示沿用上次完整请求的提示词与工具，门控按当前请求估算并校验配置', () => {
    const meter = sampled()
    const raw = estimateContextTokens(provisional, model).messageTokens
    expect(meter.measure(provisional, model).usage).toMatchObject({ tokens: 900, breakdown })
    expect(meter.pressure(provisional, model, config)).toBe(900 + raw - total)
    expect(meter.pressure(provisional, model, { ...config, memoryEnabled: false })).toBe(raw)
    expect(meter.measure(snapshot, model).usage.breakdown).toEqual(estimateContextTokens(snapshot, model))
  })

  it('动态记忆注入前冻结配置，重新配置时解除绑定', () => {
    const meter = new SessionContextMeter()
    const dynamic = structuredClone({ memoryEnabled: true, configuration: { systemPrompt: 'Base' } })
    const base = meter.snapshotConfig(dynamic)
    dynamic.configuration.systemPrompt += ' + memory'
    meter.pinConfig(base)
    meter.recordTerminal(context, model, 900, dynamic)
    meter.clearConfigPin()
    expect(meter.pressure(context, model, dynamic)).toBe(total)
    dynamic.configuration.systemPrompt = 'Base'
    expect(meter.pressure(context, model, dynamic)).toBe(900)
    meter.pinConfig(base)
    expect(meter.pressure(context, model, config)).toBe(900)
  })

  it.each([undefined, 0, -1])('终态输入为 %s 时仍刷新提示词与工具估算，保留双样本', input => {
    const meter = sampled()
    meter.recordTerminal(provisional, model, input, config)
    expect(meter.measure(context, model).usage.breakdown).toEqual(estimateContextTokens(provisional, model))
    expect(meter.measure(context, model).anchor?.input).toBe(900)
    expect(meter.pressure(context, model, config)).toBe(900)
  })

  it.each([{ provider: 'other' }, { id: 'other' }, { defaultReasoningEffort: 'high' as const }])('模型键变化时隔离样本和缓存，切回后仍可复用 %o', change => {
    const meter = sampled()
    const other = { ...model, ...change }
    const raw = estimateContextTokens(provisional, other)
    expect(meter.measure(provisional, other).usage).toMatchObject({ tokens: raw.messageTokens, breakdown: raw })
    expect(meter.pressure(context, other, config)).toBe(meter.estimate(context, other))
    expect(meter.measure(provisional, model).usage.tokens).toBe(900)
    expect(meter.pressure(context, model, config)).toBe(900)
  })

  it('已采样消息被替换或移除时不校准，不保存旧锚点', () => {
    const meter = sampled()
    for (const messages of [[], [user('Changed')]]) {
      const changed = { ...context, messages }
      const raw = meter.estimate(changed, model)
      expect(meter.measure(changed, model)).toEqual({ usage: expect.objectContaining({ tokens: raw }) })
      expect(meter.pressure(changed, model, config)).toBe(raw)
    }
  })

  it('保存压缩结果前跳过校准，成功后才清除双样本，仅在模型变化时补记请求头', () => {
    const meter = sampled()
    const getContext = vi.fn(() => context)
    expect(meter.measure(context, model, true)).toEqual({ usage: expect.objectContaining({ tokens: total }) })
    expect(meter.measure(context, model).usage.tokens).toBe(900)
    expect(meter.pressure(context, model, config)).toBe(900)
    meter.onCompacted(model, getContext)
    expect(getContext).not.toHaveBeenCalled()
    expect(meter.hasSample()).toBe(false)
    expect(meter.pressure(context, model, config)).toBe(total)
    const other = { ...model, id: 'other' }
    meter.onCompacted(other, getContext)
    expect(getContext).toHaveBeenCalledOnce()
    expect(meter.measure(provisional, other).usage.breakdown).toEqual(estimateContextTokens(context, other))
  })

  it('保存失败时清除双样本，保留提示词和工具估算', () => {
    const meter = sampled()
    meter.resetSamples()
    expect(meter.hasSample()).toBe(false)
    expect(meter.pressure(context, model, config)).toBe(total)
    expect(meter.measure(provisional, model).usage).toMatchObject({ tokens: total, breakdown })
  })

  it('恢复真实锚点时不构造上下文，仅校准展示并刷新容量和压缩线', () => {
    const meter = new SessionContextMeter(() => 2000)
    const getContext = vi.fn(() => context)
    const current = { ...model, contextWindow: 20_000 }
    const saved = savedState()
    expect(meter.restore({ ...history, model: current, saved, getContext })).toEqual({
      ...saved.usage, contextWindow: 20_000, compactionTriggerTokens: 2000,
    })
    expect(getContext).not.toHaveBeenCalled()
    expect(meter.measure(provisional, current).anchor).toEqual(saved.anchor)
    expect(meter.measure(provisional, current).usage.tokens).toBe(900)
    expect(meter.pressure(context, current, config)).toBe(total)
  })

  it('无锚点的完整快照仅生成临时展示样本，后续保存不写回估算锚点', () => {
    const meter = new SessionContextMeter()
    const getContext = vi.fn(() => context)
    const saved = { ...savedState(), anchor: undefined }
    expect(meter.restore({ ...history, saved, getContext })).toEqual(saved.usage)
    expect(getContext).toHaveBeenCalledOnce()
    expect(meter.hasSample()).toBe(true)
    const next = estimateContextTokens(appended, model)
    expect(meter.measure(appended, model)).toEqual({ usage: {
      tokens: 900 + next.messageTokens - breakdown.messageTokens,
      contextWindow: model.contextWindow, compactionTriggerTokens: 7875, breakdown: next,
    } })
    expect(meter.pressure(context, model, config)).toBe(total)
  })

  it.each([{ model: undefined }, { lastMessageId: undefined }])('缺少模型或末条消息时不读取历史 %o', missing => {
    const getContext = vi.fn(() => context)
    expect(new SessionContextMeter().restore({ ...history, ...missing, getContext })).toBeNull()
    expect(getContext).not.toHaveBeenCalled()
  })

  it.each([{ selection: { ...selection, modelId: 'other' } }, { lastMessageId: 'old' }, { compactionId: 'old' }])('快照失配仅估算消息，保留已有样本 %o', change => {
    const meter = sampled()
    const saved = { ...savedState(), ...change }
    const { messageTokens } = estimateContextTokens(provisional, model)
    expect(meter.restore({ ...history, saved, getContext: () => context })).toEqual({
      tokens: messageTokens, contextWindow: 10_000, compactionTriggerTokens: 7875, breakdown: { messageTokens },
    })
    expect(meter.measure(context, model).usage.tokens).toBe(900)
    expect(meter.pressure(context, model, config)).toBe(900)
  })

  it('缺少已保存用量时从系统快照恢复完整分项', () => {
    const meter = sampled()
    const current = estimateContextTokens(snapshot, model)
    expect(meter.restore({ ...history, getContext: () => snapshot })).toEqual({
      tokens: current.systemTokens + current.toolsTokens + current.messageTokens,
      contextWindow: model.contextWindow, compactionTriggerTokens: 7875, breakdown: current,
    })
  })

  it('整体替换或移除压缩配置时读取当前阈值', () => {
    const options: { compaction?: { triggerTokens: number } } = { compaction: { triggerTokens: 2000 } }
    const meter = new SessionContextMeter(() => options.compaction?.triggerTokens)
    expect(meter.compactionTriggerTokens(model)).toBe(2000)
    options.compaction = { triggerTokens: 3000 }
    expect(meter.compactionTriggerTokens(model)).toBe(3000)
    delete options.compaction
    expect(meter.compactionTriggerTokens(model)).toBe(7875)
  })

  it('自动压缩线受八成上限、输出预算、安全余量及自定义上限约束', () => {
    const trigger = (contextWindow: number, maxTokens: number, triggerTokens = Infinity) =>
      new SessionContextMeter(() => triggerTokens).compactionTriggerTokens({ ...model, contextWindow, maxTokens })
    expect(trigger(10_000, 500)).toBe(8000)
    expect(trigger(100_000, 50_000, 90_000)).toBe(43_750)
    expect(trigger(1_000_000, 300_000)).toBe(700_000 - 16_384)
    expect(trigger(10_000, 1000, 1234)).toBe(1234)
    expect(trigger(1000, 1000)).toBe(1)
  })
})
