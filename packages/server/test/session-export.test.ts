import { describe, expect, it } from 'vitest'
import { parseMarkdown } from '../../../web/src/components/markdown/incremental.js'
import { formatSessionExport } from '../src/webserver/session-export.js'

describe('会话导出的 Markdown 围栏', () => {
  it.each([
    { label: '无序列表', body: '- 示例\n\n  ```js\n  const n = 1', closer: '  ```' },
    { label: '嵌套列表', body: '10. 第一级\n    - ~~~~js\n      const n = 1', closer: '      ~~~~' },
    { label: '制表符缩进', body: '- 示例\n\t```js\n\tconst n = 1', closer: '\t```' },
    { label: '正文以 BOM 开头', body: '\uFEFF示例\n\n```js\nconst n = 1', closer: '```' },
  ])('$label：在原层级闭合围栏，后续回复单独显示', ({ body, closer }) => {
    const { content } = formatSessionExport({
      summary: { id: 'session', workspaceId: 'workspace', name: '对话', createdAt: '2026-12-03T00:00:00Z' },
      messages: [
        { role: 'user', text: body },
        { role: 'assistant', text: '后续回复' },
      ],
    }, 'markdown')

    expect(parseMarkdown(content).children.slice(-2)).toMatchObject([
      { type: 'heading', depth: 2, children: [{ type: 'text', value: 'Assistant' }] },
      { type: 'paragraph', children: [{ type: 'text', value: '后续回复' }] },
    ])
    expect(content).toContain(`${body}\n${closer}\n\n## Assistant\n\n后续回复`)
  })
})
