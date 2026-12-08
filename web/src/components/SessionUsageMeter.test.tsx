import { act, render, screen } from '@testing-library/react'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'
import { expect, it } from 'vitest'
import { i18n } from '../i18n/copy'
import { SessionUsageMeter } from './SessionUsageMeter'

const usage: NonNullable<ConversationSnapshot['modelUsage']> = {
  turns: 1, steps: 2, requests: 3, llmMs: 6400, averageFirstOutputMs: 1000, outputTokensPerSecond: 45,
  inputTokens: 150, outputTokens: 53, cacheReadTokens: 60, cacheWriteTokens: 4, cacheHitRate: 0.6,
  cacheCoverage: { requests: 2, inputTokens: 100 },
}

function value(label: string) {
  return screen.getByText(label, { selector: 'dt' }).nextElementSibling
}

it('整场主对话显示全部指标和服务端缓存命中率的样本范围', async () => {
  await act(() => i18n.changeLanguage('en'))
  try {
    render(<SessionUsageMeter usage={usage} />)
    expect(value('Conversation turns')).toHaveTextContent(/^1$/)
    expect(value('Model steps')).toHaveTextContent(/^2$/)
    expect(value('LLM time (excluding retry waits)')).toHaveTextContent('6.4 sec')
    expect(value('Average time to first token')).toHaveTextContent('1 sec')
    expect(value('Generation speed')).toHaveTextContent('45 tok/s')
    expect(value('Total input tokens')).toHaveTextContent(/^150$/)
    expect(value('Output tokens')).toHaveTextContent(/^53$/)
    expect(value('Cache read tokens')).toHaveTextContent(/^60$/)
    expect(value('Cache write tokens')).toHaveTextContent(/^4$/)
    expect(value('Cache hit rate')).toHaveTextContent(/^60%$/)
    expect(screen.getByText('Cache coverage: 100 / 150 input tokens')).toBeInTheDocument()
  } finally {
    await act(() => i18n.changeLanguage('zh-CN'))
  }
})

it('历史用量缺失和实报零区分，零输入没有命中率分母', () => {
  const { rerender } = render(<SessionUsageMeter />)
  expect(screen.getAllByText('—', { selector: 'dd' })).toHaveLength(10)

  const zero = { ...usage, cacheReadTokens: 0, cacheWriteTokens: 0, cacheHitRate: 0 }
  rerender(<SessionUsageMeter usage={zero} />)
  expect(value('缓存读取 token')).toHaveTextContent(/^0$/)
  expect(value('缓存写入 token')).toHaveTextContent(/^0$/)
  expect(value('缓存命中率')).toHaveTextContent(/^0%$/)

  rerender(<SessionUsageMeter usage={{ ...zero, inputTokens: 0, cacheCoverage: { requests: 3, inputTokens: 0 } }} />)
  expect(value('总输入 token')).toHaveTextContent(/^0$/)
  expect(value('缓存命中率')).toHaveTextContent(/^—$/)
  expect(screen.queryByText(/NaN|Infinity/)).not.toBeInTheDocument()

  rerender(<SessionUsageMeter usage={{ ...usage, cacheCoverage: { requests: 2, inputTokens: 150 } }} />)
  expect(screen.getByText('缓存统计覆盖 2 / 3 次请求')).toBeInTheDocument()
})

it('缓存读全覆盖时仍提示部分缓存写入，并在输入分母相同时展示请求范围', () => {
  const fullRead = { ...usage, cacheCoverage: { requests: 3, inputTokens: 150 }, cacheHitRate: 0.4, cacheWriteTokens: 0 }
  const { rerender } = render(<SessionUsageMeter usage={{ ...fullRead, cacheWriteCoverage: { requests: 1, inputTokens: 100 } }} />)
  expect(value('缓存写入 token')).toHaveTextContent(/^0$/)
  expect(screen.getByText('缓存写入统计覆盖 100 / 150 输入 token')).toBeInTheDocument()
  expect(screen.getByText('缓存命中 40%')).toBeInTheDocument()
  expect(screen.queryByText(/^缓存统计覆盖/)).toBeNull()
  rerender(<SessionUsageMeter usage={{ ...fullRead, cacheWriteCoverage: { requests: 1, inputTokens: 150 } }} />)
  expect(screen.getByText('缓存写入统计覆盖 1 / 3 次请求')).toBeInTheDocument()
  rerender(<SessionUsageMeter usage={{ ...fullRead, requests: 2, cacheWriteCoverage: { requests: 1, inputTokens: 0 } }} />)
  expect(screen.getByText('缓存写入统计覆盖 0 / 150 输入 token')).toBeInTheDocument()
})
