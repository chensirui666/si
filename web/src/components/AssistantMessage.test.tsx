import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import type { AssistantMessage as Message } from '@agent-learning/model'
import { AssistantMessage } from './AssistantMessage'
import { MarkdownText } from './markdown/MarkdownText'
import { IncrementalMarkdownParser } from './markdown/incremental'

const message: Message = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, stopReason: 'pending', content: [{ type: 'thinking', thinking: '想一想' }, { type: 'text', text: '**答案**' }, { type: 'toolCall', id: 'tool', name: 'search', arguments: {}, argumentsError: '无效 JSON: {' }] }

describe('回复内容', () => {
  it.each([['stop', ''], ['length', '达到长度限制，回答可能不完整'], ['toolUse', '模型请求了工具调用，本阶段不执行工具'], ['aborted', '回答已中止'], ['error', '网络中断']] as const)('明确展示 %s 终止原因并保留部分正文', (stopReason, text) => {
    const view = render(<AssistantMessage message={{ ...message, stopReason, errorMessage: stopReason === 'error' ? '网络中断' : undefined }} />)
    if (text) expect(screen.getByText(text)).toBeVisible()
    else expect(view.container.querySelector('.message-ending')).toBeNull()
    expect(screen.getByText('答案')).toBeVisible()
  })
  it('空内容块不伪造回答或思考折叠区域', () => {
    const view = render(<AssistantMessage message={{ ...message, content: [] }} />)
    expect(view.container.textContent).toBe('')
    view.rerender(<AssistantMessage message={{ ...message, content: [{ type: 'thinking', thinking: '' }, { type: 'text', text: '' }] }} />)
    expect(view.container.textContent).toBe('')
    expect(view.container.querySelector('details')).toBeNull()
  })
})

it('安全 GFM 支持列表、表格、任务、代码、删除线和引用，禁止模型 HTML 与危险链接', () => {
  const text = '# 标题\n\n~~删除~~ [安全](https://example.com) [危险](javascript:alert%281%29)\n\n- [x] 完成\n- [ ] 待办\n\n| a | b |\n| - | - |\n| 1 | 2 |\n\n```html\n<script>alert(1)</script>\n```\n\n<div onclick="alert(1)">注入</div>\n\n[引用][ref]\n\n[ref]: https://example.com/ref'
  const view = render(<MarkdownText text={text} />)
  expect(screen.getByRole('heading', { name: '标题' })).toBeVisible()
  expect(view.container.querySelector('del')).toHaveTextContent('删除')
  expect(screen.getAllByRole('checkbox')).toHaveLength(2)
  expect(screen.getByRole('table')).toBeInTheDocument()
  expect(screen.getByRole('link', { name: '安全' })).toHaveAttribute('rel', 'noopener noreferrer')
  expect(screen.getByRole('link', { name: '引用' })).toHaveAttribute('href', 'https://example.com/ref')
  expect(screen.queryByRole('link', { name: '危险' })).toBeNull()
  expect(view.container.querySelector('script,[onclick]')).toBeNull()
  expect(view.container.querySelector('pre')).toHaveTextContent('<script>alert(1)</script>')
})

it('稳定前块冻结，只重解析尾部，最终完整解析校准跨块引用', () => {
  const parser = new IncrementalMarkdownParser()
  const initial = '[引用][ref]\n\n第二段\n\n第三段\n\n第四段'
  const before = parser.update(initial)
  const after = parser.update(initial + '继续\n\n[ref]: https://example.com')
  expect(after[0]).toBe(before[0])
  const view = render(<MarkdownText text={initial} streaming />)
  const first = view.container.querySelector('p')
  view.rerender(<MarkdownText text={initial + '继续\n\n[ref]: https://example.com'} streaming />)
  expect(view.container.querySelector('p')).toBe(first)
  view.rerender(<MarkdownText text={initial + '继续\n\n[ref]: https://example.com'} />)
  expect(screen.getByRole('link', { name: '引用' })).toHaveAttribute('href', 'https://example.com')
})
