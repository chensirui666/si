import { test, expect } from '@playwright/experimental-ct-react'
import type { AssistantMessage as Message } from '@agent-learning/model'
import { AssistantMessage } from './AssistantMessage'
import { MessageList } from './MessageList'
import type { ConversationMessage, RunRecord, RunningState } from '@agent-learning/server/protocol'
import { MarkdownText } from './markdown/MarkdownText'

const base: Message = { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash', timestamp: 1, content: [], stopReason: 'pending' }

test('工具开始即显示，展开后可读流式参数和最终参数错误', async ({ mount }) => {
  const running = { kind: 'task' as const, runId: 'u', assistantMessageId: 'a', phase: 'model' as const, activeTools: [] }
  const message: Message = { ...base, content: [{ type: 'toolCall', id: '', name: '', arguments: {} }] }
  const component = await mount(<AssistantMessage messages={[{ id: 'a', message }]} running={running} activeContent={[{ messageId: 'a', contentIndex: 0, type: 'toolCall', argumentsText: '{"city":' }]} />)
  await component.getByText('工具调用', { exact: true }).click()
  await expect(component.locator('pre')).toBeVisible()
  await expect(component.locator('pre')).toHaveText('{"city":')
  await expect(component.locator('pre')).toHaveCSS('font-family', /^ui-monospace,.*Noto Sans Mono CJK SC/)
  await expect(component.locator('pre')).toHaveCSS('font-size', '14px')
  await expect(component.locator('pre')).toHaveCSS('line-height', '22px')
  await component.update(<AssistantMessage messages={[{ id: 'a', message: { ...message, content: [{ type: 'toolCall', id: 'call', name: 'weather', arguments: {}, argumentsError: '参数 JSON 无效，原文：{"city":' }], stopReason: 'toolUse' } }]} running={running} />)
  await expect(component.getByText('weather')).toBeVisible()
  await expect(component.getByText('参数 JSON 无效，原文：{"city":')).toBeVisible()
})

test('Markdown GFM 流式尾部更新、最终引用校准与恶意内容隔离', async ({ mount, page }) => {
  await page.setViewportSize({ width: 390, height: 700 })
  const initial = '# 标题\n\n[引用][ref]\n\n第三段\n\n**尚未完成'
  const component = await mount(<div style={{ width: 280 }}><MarkdownText text={initial} streaming /></div>)
  const heading = await component.getByRole('heading', { name: '标题' }).elementHandle()
  const final = initial + '**\n\n| 字段 | 值 |\n| --- | --- |\n| a | b |\n\n- [x] 完成\n\n~~删除~~\n\n```js\n<script>window.injected = true</script>\n```\n\n[安全](https://example.com) [恶意](javascript:alert%281%29) ![危险图片](data:image/svg+xml,x)\n\n<img src=x onerror="window.injected = true">\n\n[ref]: https://example.com/ref'
  await component.update(<div style={{ width: 280 }}><MarkdownText text={final} streaming /></div>)
  expect(await component.getByRole('heading', { name: '标题' }).evaluate((element, old) => element === old, heading)).toBe(true)
  await expect(component.locator('strong')).toHaveText('尚未完成')
  await expect(component.getByRole('table')).toBeVisible()
  await expect(component.getByRole('checkbox')).toBeChecked()
  await expect(component.locator('del')).toHaveText('删除')
  await expect(component.getByRole('link', { name: '恶意' })).toHaveCount(0)
  await expect(component.locator('script,img,[onerror]')).toHaveCount(0)
  await expect(component.getByRole('link', { name: '安全' })).toHaveAttribute('rel', 'noopener noreferrer')
  expect(await page.evaluate(() => 'injected' in window)).toBe(false)
  await component.update(<div style={{ width: 280 }}><MarkdownText text={final} /></div>)
  await expect(component.getByRole('link', { name: '引用' })).toHaveAttribute('href', 'https://example.com/ref')
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
})

test('终止状态保留正文，正常的工具阶段没有报错提示', async ({ mount }) => {
  const component = await mount(<AssistantMessage messages={[{ id: 'a', message: base }]} />)
  await expect(component).toHaveText('')
  for (const [stopReason, status] of [['stop', ''], ['length', '达到长度限制，回答可能不完整'], ['toolUse', ''], ['error', '实际错误'], ['aborted', '本轮已停止']] as const) {
    await component.update(<AssistantMessage messages={[{ id: 'a', message: { ...base, content: [{ type: 'text', text: '保留正文' }], stopReason, errorMessage: stopReason === 'error' ? '实际错误' : undefined } }]} />)
    await expect(component.getByText('保留正文')).toBeVisible()
    if (status) await expect(component.getByText(status)).toBeVisible()
    else await expect(component.locator('.message-ending')).toHaveCount(0)
  }
})

test('代码块显示语言并原样复制长代码', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const code = `  const value = '${'x'.repeat(100)}'\n  console.log(value)`
  const component = await mount(<div style={{ width: 280 }}><MarkdownText text={'```ts\n' + code + '\n```'} /></div>)
  await expect(component.getByText('ts', { exact: true })).toBeVisible()
  await component.getByRole('button', { name: '复制', exact: true }).click()
  await expect(component.getByRole('button', { name: '已复制' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(code)
  expect(await component.locator('pre').evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
})

test('整条回复同时复制 Markdown 和富文本，剪贴板只包含回复正文', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const first = '## 核对结果\n\n- **可读**\n\n```ts\n  const n = 1\n```'
  const last = '| 名称 | 数量 |\n| --- | ---: |\n| 项目 | 3 |'
  const component = await mount(<AssistantMessage messages={[
    { id: 'a', message: { ...base, stopReason: 'toolUse', content: [{ type: 'thinking', thinking: '内部执行过程' }, { type: 'text', text: first }] } },
    { id: 'b', message: { ...base, stopReason: 'stop', content: [{ type: 'text', text: last }] } },
  ]} />)
  await component.getByRole('button', { name: '复制整条回复', exact: true }).click()
  await expect(component.getByRole('button', { name: '已复制' })).toBeVisible()
  const result = await page.evaluate(async () => {
    const [item] = await navigator.clipboard.read()
    return { text: await (await item.getType('text/plain')).text(), html: await (await item.getType('text/html')).text() }
  })
  expect(result.text).toBe(first + '\n\n' + last)
  for (const tag of ['h2', 'ul', 'strong', 'pre', 'table']) expect(result.html).toContain('<' + tag)
  expect(result.html).not.toMatch(/内部执行过程|复制|<button/)
})

test('窄屏宽表保持独立滚动，支持原样复制和展开预览', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.setViewportSize({ width: 390, height: 700 })
  const table = '| 项目 | 类型 | 总 Star | 我的判断 |\n| --- | --- | ---: | --- |\n| `storytold/photocraft` | 图片编辑 | 79k | 一段会在窄屏正常折行的说明 |'
  const component = await mount(<div style={{ width: 290 }}><MarkdownText text={'## 榜单\n\n' + table} /></div>)
  const cell = component.getByRole('cell', { name: '79k' })
  await expect(cell).toHaveCSS('text-align', 'right')
  await expect(cell).toHaveCSS('vertical-align', 'top')
  await expect(cell).toHaveCSS('border-left-width', '0px')
  await expect(component.getByRole('columnheader', { name: '项目' })).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
  await expect(component.locator('code wbr')).toHaveCount(1)
  await expect.poll(() => component.locator('.markdown-table-scroll').evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await component.getByRole('table').hover()
  await component.getByRole('button', { name: '复制表格' }).click()
  await expect(component.getByRole('button', { name: '已复制' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(table)
  const expand = component.getByRole('button', { name: '展开表格' })
  await expand.click()
  const preview = page.getByRole('dialog', { name: '表格预览' })
  await expect(preview.getByRole('table')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(preview).toBeHidden()
  await expect(expand).toBeFocused()

  await component.update(<div style={{ width: 290 }}><MarkdownText text={'## 短目录\n\n| 名称 | 类型 |\n| --- | --- |\n| .localized | 文件 |'} /></div>)
  await expect(component.getByRole('button', { name: '展开表格' })).toHaveCount(0)
})

test('增量渲染冻结前文后，表格仍复制对应的原始 Markdown', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const prefix = '第一段\n\n第二段\n\n第三段\n\n'
  const table = '| 项目 | 判断 |\n| --- | --- |\n| `a/b` | **确认** |'
  const component = await mount(<MarkdownText text={prefix + '| 项目 | 判断 |'} streaming />)
  await component.update(<MarkdownText text={prefix + table + '\n\n尾段'} streaming />)
  await component.getByRole('table').hover()
  await component.getByRole('button', { name: '复制表格' }).click()
  await expect(component.getByRole('button', { name: '已复制' })).toBeVisible()
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(table)
})

test('Code Mode 的子调用在重挂载后保留独立状态和详情', async ({ mount }) => {
  const message: Message = { ...base, stopReason: 'toolUse', content: [
    { type: 'toolCall', id: 'script', name: 'codemode', arguments: { code: 'return 1' } },
  ] }
  const parent = { assistantMessageId: 'a', contentIndex: 0 }
  const running = { kind: 'task' as const, runId: 'run', assistantMessageId: 'a', phase: 'tools' as const, activeTools: [parent] }
  const records: import('@agent-learning/server/protocol').NestedToolCallRecord[] = [
    { runId: 'run', parent, id: 'script/1', name: 'read', argumentsPreview: { path: 'target.md' }, resultPreview: 'selected', status: 'succeeded' as const },
    { runId: 'run', parent, id: 'script/2', name: 'find', argumentsPreview: { pattern: '*.md' }, status: 'running' as const },
  ]
  const first = await mount(<AssistantMessage messages={[{ id: 'a', message }]} running={running} nestedToolCalls={records} />)
  await expect(first.locator('.nested-tool-calls summary')).toHaveCount(2)
  await first.unmount()
  const restored = await mount(<AssistantMessage messages={[{ id: 'a', message }]} running={running} nestedToolCalls={records} />)
  const children = restored.locator('.nested-tool-calls details')
  await expect(children.nth(0).locator('[data-state="ok"]')).toBeVisible()
  await expect(children.nth(1).locator('[data-state="running"]')).toBeVisible()
  await children.nth(0).locator('summary').click()
  await expect(children.nth(0).getByText('selected', { exact: true })).toBeVisible()
  await expect(children.nth(1)).not.toHaveAttribute('open', '')
})

test('文件工具行显示轻量差异，键盘可折叠并复制全部已保存行', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.setViewportSize({ width: 390, height: 700 })
  await page.clock.install()
  const directory = 'src/' + 'long-directory/'.repeat(8) + 'components'
  const path = directory + '/note.txt'
  const call = { type: 'toolCall' as const, id: 'edit', name: 'edit', arguments: { path } }
  const messages = [{ id: 'a', message: { ...base, stopReason: 'toolUse' as const, content: [call] } }]
  const fileChange = { operation: 'edit' as const, displayPath: path, key: '/work/note.txt', added: 2, removed: 1, truncated: true,
    hunks: [{ oldStart: 5, newStart: 5, lines: ['-old', '+new', ...Array.from({ length: 30 }, (_, index) => ' context-' + index)] },
      { oldStart: 904, newStart: 904, lines: ['+tail'] }] }
  const result = { id: 'r', toolCall: { assistantMessageId: 'a', contentIndex: 0 }, fileChange, message: { role: 'toolResult' as const, toolName: 'edit', toolCallId: 'edit',
    timestamp: 2, isError: false, content: [{ type: 'text' as const, text: 'Edited note.txt' }] } }
  const component = await mount(<MessageList messages={[...messages, result]} />)
  await component.getByText('执行过程').click()
  const tool = component.locator('.file-change-tool')
  const toolSummary = tool.locator('summary')
  await toolSummary.hover()
  await expect(toolSummary).toHaveCSS('background-color', 'rgb(245, 245, 243)')
  await expect(toolSummary.locator('.file-change-stats')).toHaveText('+2 -1')
  await expect(toolSummary.locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-pen-line/)
  await expect(toolSummary.locator('.file-change-name')).toHaveText('note.txt')
  const toolDirectory = toolSummary.locator('.file-change-directory')
  await expect(toolDirectory).toHaveText(directory)
  expect(await toolDirectory.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
  await expect(tool.locator('.file-diff')).toHaveCount(0)
  await toolSummary.press('Enter')
  await expect(toolSummary).toHaveAttribute('aria-expanded', 'true')
  await expect(tool.locator('.file-diff-header .file-change-name')).toHaveText('note.txt')
  await expect(tool.locator('.file-diff-header .file-change-icon')).toHaveAttribute('class', /lucide-file-pen-line/)
  await expect(tool.locator('.file-diff-section-title')).toHaveCount(0)
  await expect(tool.locator('.file-diff-lines')).toHaveCSS('--file-diff-number-width', '3ch')
  await expect(tool.locator('.file-diff-row')).toHaveCount(16)
  await expect(tool.locator('.file-diff-body')).toHaveAttribute('data-folded', 'true')
  const removed = tool.locator('.file-diff-row[data-kind="-"]').first()
  const added = tool.locator('.file-diff-row[data-kind="+"]').first()
  await expect(removed).toHaveText('5-old')
  await expect(removed.locator('code')).toHaveCSS('color', 'rgb(54, 31, 30)')
  await expect(removed).toHaveCSS('border-left-color', 'rgb(220, 76, 66)')
  await expect(added.locator('code')).toHaveCSS('color', 'rgb(28, 43, 33)')
  await expect(added).toHaveCSS('border-left-color', 'rgb(34, 160, 85)')
  await expect(added.locator('code')).toHaveCSS('font-size', '12.5px')
  await expect(added.locator('code')).toHaveCSS('line-height', '20px')
  await expect(tool.getByText('仅展示部分变更')).toBeVisible()
  await expect(tool.getByText('tail', { exact: true })).toHaveCount(0)
  const copy = tool.getByRole('button', { name: '复制差异', exact: true })
  await expect(copy).toHaveText('')
  await copy.press('Enter')
  await expect(tool.getByRole('button', { name: '已复制差异' })).toBeVisible()
  await expect(tool.getByRole('status')).toHaveText('已复制差异')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('+tail\n[仅展示部分变更]')
  await page.clock.runFor(1500)
  await expect(copy).toBeVisible()
  await expect(tool.getByRole('status')).toBeEmpty()
  const expand = tool.getByRole('button', { name: '展开其余 18 行' })
  await expect(expand).toHaveAttribute('aria-expanded', 'false')
  await expand.press('Enter')
  await expect(tool.getByText('tail', { exact: true })).toBeVisible()
  const omission = tool.getByText('已省略 868 行未改动代码', { exact: true })
  await expect(omission).toBeVisible()
  await expect(omission).toHaveCSS('border-top-style', 'dashed')
  await expect(omission).toHaveCSS('border-bottom-style', 'dashed')
  await expect(omission).toHaveCSS('text-align', 'center')
  const collapse = tool.getByRole('button', { name: '收起', exact: true })
  await expect(collapse).toHaveAttribute('aria-expanded', 'true')
  await collapse.press('Space')
  await expect(tool.getByText('tail', { exact: true })).toHaveCount(0)
  await component.update(<MessageList messages={[...messages, { ...result, message: { ...result.message, isError: true } }]} />)
  await expect(component.locator('.tool-block .file-change-stats')).toHaveCount(0)
  await expect(component.locator('.tool-details')).toBeVisible()
})

test('汇总按任务归并插话两侧的编辑，在一个内嵌代码区显示并复制', async ({ mount, page, context }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  const run = (id: string, status: RunRecord['status']): RunRecord => ({
    id, sessionId: 'session', clientMessageId: id, modelId: base.model, kind: 'task', status, startedAt: 1,
    ...(status !== 'running' && { finishedAt: 2 }),
  })
  const user = (id: string, runId?: string): ConversationMessage => ({
    id, message: { role: 'user', content: id, timestamp: 1 }, ...(runId && { runId, steering: true }),
  })
  const reply = (id: string, text: string): ConversationMessage => ({
    id, message: { ...base, stopReason: 'stop', content: [{ type: 'text', text }] },
  })
  const mutation = (id: string, path: string, key: string, line: number, operation: 'edit' | 'overwrite' = 'edit'): ConversationMessage[] => {
    const name = operation === 'edit' ? 'edit' : 'write'
    return [{
      id, message: { ...base, stopReason: 'toolUse', content: [{ type: 'toolCall', id, name, arguments: { path } }] },
    }, {
      id: id + '-result', toolCall: { assistantMessageId: id, contentIndex: 0 },
      message: { role: 'toolResult', toolCallId: id, toolName: name, isError: false, timestamp: 2, content: [{ type: 'text', text: 'Updated' }] },
      fileChange: { operation, displayPath: path, key, added: 1, removed: 1, truncated: false,
        hunks: [{ oldStart: line, newStart: line, lines: ['-old-' + id, '+new-' + id] }] },
    }]
  }
  const messages = [
    user('previous'), ...mutation('old-tool', 'previous.txt', 'previous', 1), reply('old-answer', '上一轮回答'),
    user('current'), ...mutation('first-tool', 'src/note.txt', 'canonical', 4),
    user('补充一点', 'current'), ...mutation('second-tool', 'alias.txt', 'canonical', 34, 'overwrite'), reply('final', '本轮最后答复'),
  ]
  const running: RunningState = { kind: 'task', runId: 'current', assistantMessageId: 'final', phase: 'model', activeTools: [] }
  const previous = run('previous', 'completed')
  const component = await mount(<MessageList messages={messages} runs={[previous, run('current', 'running')]} running={running} />)
  const summary = component.getByRole('region', { name: '已编辑 1 个文件' })
  await expect(summary).toHaveCount(0)
  const finished = [previous, run('current', 'completed')]
  await component.update(<MessageList messages={messages} runs={finished} />)
  await expect(summary).toBeVisible()
  await expect(component.getByRole('listitem').filter({ hasText: '本轮最后答复' }).getByRole('region', { name: '已编辑 1 个文件' })).toHaveCount(1)
  await expect(summary.locator('.file-changes-heading .file-change-stats')).toHaveText('+2 -2')
  const fileRow = summary.locator('summary')
  await expect(fileRow.locator('.file-change-stats')).toHaveText('+2 -2')
  await expect(fileRow.locator('.file-change-name')).toHaveText('note.txt')
  await expect(fileRow.locator('.file-change-directory')).toHaveText('src')
  await expect(fileRow.locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-pen-line/)
  await fileRow.press('Enter')
  await expect(fileRow).toHaveAttribute('aria-expanded', 'true')
  await expect(summary.getByRole('region', { name: '文件对比' })).toHaveCount(1)
  const titles = summary.locator('.file-diff-section-title')
  await expect(titles).toHaveText(['第 1 次修改 · 编辑', '第 2 次修改 · 写入'])
  await expect(titles.first()).toHaveCSS('border-top-style', 'solid')
  await expect(titles.last()).toHaveCSS('border-bottom-style', 'solid')
  await expect(titles.first().locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-pen-line/)
  await expect(titles.last().locator('.file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
  await expect(summary.locator('.file-diff-omission')).toHaveCount(0)
  await expect(summary.locator('.file-diff-header .file-change-path')).toHaveCount(0)
  await expect(summary.locator('.file-diff-row[data-kind="+"]')).toHaveText(['4+new-first-tool', '34+new-second-tool'])
  await summary.getByRole('button', { name: '复制差异' }).click()
  await expect(summary.getByRole('status')).toHaveText('已复制差异')
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain('+new-first-tool\n\n@@ -34,1 +34,1 @@\n-old-second-tool\n+new-second-tool')
  await fileRow.press('Space')
  await expect(fileRow).toHaveAttribute('aria-expanded', 'false')
  await expect(summary.locator('.file-diff')).toHaveCount(0)

  const submission = { kind: 'message' as const, sessionId: 'session', modelId: base.model }
  await component.update(<MessageList messages={[...messages,
    { ...submission, clientMessageId: 'queued-send', text: '排队待发', state: 'pending', deferred: true },
    { ...submission, clientMessageId: 'failed-send', text: '尚未被接收', state: 'failed' },
  ]} runs={finished} />)
  await expect(summary).toBeVisible()
  await component.update(<MessageList messages={[...messages, user('next')]} runs={[...finished, run('next', 'running')]}
    running={{ ...running, runId: 'next', assistantMessageId: 'next-reply' }} />)
  await expect(summary).toHaveCount(0)
})

test('运行中、旧记录和无统计的文件工具不显示新增删除行数', async ({ mount }) => {
  const call = { type: 'toolCall' as const, id: 'write', name: 'write', arguments: { path: 'large.txt' } }
  const messages = [{ id: 'a', message: { ...base, stopReason: 'toolUse' as const, content: [call] } }]
  const running = { kind: 'task' as const, runId: 'u', assistantMessageId: 'a', phase: 'tools' as const,
    activeTools: [{ assistantMessageId: 'a', contentIndex: 0 }] }
  const user: ConversationMessage = { id: 'u', message: { role: 'user', content: 'Write', timestamp: 1 } }
  const component = await mount(<MessageList messages={[user, ...messages]} running={running} />)
  const tool = component.locator('.tool-block')
  await expect(tool.locator('summary .file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
  await expect(tool.locator('.file-change-stats')).toHaveCount(0)
  const result: ConversationMessage = { id: 'r', toolCall: { assistantMessageId: 'a', contentIndex: 0 }, message: { role: 'toolResult', toolName: 'write', toolCallId: 'write',
    timestamp: 2, isError: false, content: [{ type: 'text', text: 'Wrote large.txt' }] } }
  const rendered = (entry: ConversationMessage) => <MessageList messages={[user, ...messages, entry]} />
  await component.update(rendered(result))
  await component.getByText('执行过程').click()
  await tool.locator('summary').click()
  await expect(tool.getByText('Wrote large.txt')).toBeVisible()
  await expect(tool.locator('.file-change-stats')).toHaveCount(0)
  await component.update(rendered({ ...result, fileChange: { operation: 'overwrite', displayPath: 'large.txt', key: 'large', omittedReason: 'budget' } }))
  await expect(tool.getByText('改动过大，未生成对比')).toBeVisible()
  await expect(tool.locator('.file-diff-header .file-change-icon')).toHaveAttribute('class', /lucide-file-plus/)
  await expect(tool.locator('.file-change-stats')).toHaveCount(0)
})
