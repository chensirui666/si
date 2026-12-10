import { act, render, screen } from '@testing-library/react'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'
import { expect, it } from 'vitest'
import { i18n } from '../i18n/copy'
import { SessionUsageMeter } from './SessionUsageMeter'

const usage: NonNullable<ConversationSnapshot['modelUsage']> = {
  turns: 1, steps: 2, requests: 3, llmMs: 64000, averageFirstOutputMs: 1200, outputTokensPerSecond: 45.1,
  inputTokens: 150, outputTokens: 53, cacheReadTokens: 60, cacheWriteTokens: 4, cacheHitRate: 0.6,
  cacheCoverage: { requests: 2, inputTokens: 100 },
}

it('按界面语言展示紧凑的用量，并注明缓存统计是否完整', async () => {
  await act(() => i18n.changeLanguage('en'))
  try {
    render(<SessionUsageMeter usage={usage} />)
    expect(screen.getByText('Turns 1 · Steps 2 | LLM 1m4s | First token avg. 1.2s · 45 tok/s | Cache hit 60% (partial) | Input 150 tok · Output 53 tok')).toBeVisible()
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'))
  }
})

it('省略未上报的字段，保留真实的零和接近满命中的值', () => {
  const { container, rerender } = render(<SessionUsageMeter />)
  expect(container).toBeEmptyDOMElement()

  const legacy = { ...usage, llmMs: null, averageFirstOutputMs: null, outputTokensPerSecond: null,
    outputTokens: null, cacheHitRate: null, cacheCoverage: { requests: 0, inputTokens: 0 } }
  rerender(<SessionUsageMeter usage={legacy} />)
  expect(screen.getByText('1 轮 · 2 步 | 输入 150 tok')).toBeVisible()

  const reported = { ...legacy, cacheCoverage: { requests: 3, inputTokens: 150 } }
  rerender(<SessionUsageMeter usage={{ ...reported, cacheHitRate: 0 }} />)
  expect(screen.getByText(/缓存命中 0%/)).toBeVisible()
  rerender(<SessionUsageMeter usage={{ ...reported, cacheHitRate: 0.999995 }} />)
  expect(screen.getByText(/缓存命中 99\.9995%/)).toBeVisible()
})
