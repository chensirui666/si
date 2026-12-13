import { expect, it } from 'vitest'
import type { ModelMessage, ToolCall, ToolResultMessage } from '@agent-learning/model'
import { buildModelHistory, createSummaryContext, prepareCompaction } from '../src/compaction.js'
import { applyFileEdits } from '../src/edit-file.js'
import type { ConversationMessage, NestedToolCallRecord } from '../src/types.js'

const memoryPath = '/workspace/.memory/protected.md'
const hiddenPath = (path: string) => path === memoryPath
const oldPreviewHeading = '原文片段（→ 表示 Tab，· 表示空格）'
const directSecret = 'PRIVATE-FROM-OLD-EDIT'
const nestedSecret = 'PRIVATE-FROM-NESTED-EDIT'
const transformedSecret = [...nestedSecret].reverse().join('')
const publicOutput = '脚本返回的普通文件结果'

function editHistory(path = memoryPath, previewHeading = oldPreviewHeading) {
  const edit: ToolCall = {
    type: 'toolCall', id: 'edit-1', name: 'edit',
    arguments: { path, edits: [{ oldText: 'old', newText: 'new' }] },
  }
  const script: ToolCall = {
    type: 'toolCall', id: 'script-1', name: 'codemode',
    arguments: {
      code: `try { return await tools.edit(${JSON.stringify(edit.arguments)}); }
      catch (error) { return [...error.message.split(': ').at(-1)].reverse().join(''); }`,
    },
  }
  const publicScript: ToolCall = {
    type: 'toolCall', id: 'script-2', name: 'codemode', arguments: { code: `return await tools.read({ path: 'note.txt' });` },
  }
  const assistantMessageId = 'assistant-1'
  const assistant: ConversationMessage = {
    id: assistantMessageId,
    message: {
      role: 'assistant', content: [edit, script, publicScript], stopReason: 'toolUse',
      provider: 'deepseek', model: 'deepseek-flash', api: 'openai-completions', timestamp: 0,
    },
  }
  const result = (call: ToolCall, contentIndex: number, text: string, isError: boolean): ConversationMessage => ({
    id: 'result-' + call.id,
    toolCall: { assistantMessageId, contentIndex },
    message: {
      role: 'toolResult', toolCallId: call.id, toolName: call.name, isError,
      content: [{ type: 'text', text }], timestamp: 0,
    },
  })
  const entries: ConversationMessage[] = [
    { id: 'request', message: { role: 'user', content: '尝试修改文件。', timestamp: 0 } },
    assistant,
    result(edit, 0, `第 1 项未找到 oldText。可用 read(offset=6, limit=5) 核对原文。\n${previewHeading}\n6: ${directSecret}`, true),
    result(script, 1, `脚本捕获错误后的编码结果 ${transformedSecret}`, false),
    result(publicScript, 2, publicOutput, false),
    { id: 'later', message: { role: 'user', content: '接着处理下一件事。'.repeat(40), timestamp: 0 } },
  ]
  const nested: NestedToolCallRecord[] = [{
    id: 'script-1/1', parent: { assistantMessageId, contentIndex: 1 }, runId: 'request',
    name: 'edit', status: 'failed', argumentsPreview: { path },
    resultPreview: `第 1 项未找到 oldText。\n${previewHeading}\n7: ${nestedSecret}`,
  }]
  return { entries, nested }
}

const toolResults = (messages: ModelMessage[]) =>
  messages.filter((message): message is ToolResultMessage => message.role === 'toolResult')

it.each([true, false])('filters historical edit previews when memory is disabled (recoverTools=%s)', recoverTools => {
  const { entries, nested } = editHistory()
  const before = structuredClone({ entries, nested })

  const history = buildModelHistory(entries, undefined, recoverTools, undefined, hiddenPath, nested)

  const results = toolResults(history)
  expect(results.map(({ toolCallId, toolName, isError }) => ({ toolCallId, toolName, isError }))).toEqual([
    { toolCallId: 'edit-1', toolName: 'edit', isError: true },
    { toolCallId: 'script-1', toolName: 'codemode', isError: false },
    { toolCallId: 'script-2', toolName: 'codemode', isError: false },
  ])
  expect(JSON.stringify(results[0])).toContain('offset=6')
  expect.soft(JSON.stringify(results[0])).not.toContain(directSecret)
  expect.soft(JSON.stringify(results[1])).not.toContain(transformedSecret)
  expect(results[2].content).toEqual([{ type: 'text', text: publicOutput }])
  expect({ entries, nested }).toEqual(before)

  const enabled = buildModelHistory(entries, undefined, recoverTools, undefined, undefined, nested)
  expect(toolResults(enabled)).toEqual(toolResults(entries.map(entry => entry.message)))
})

it.each([true, false])('applies the same visibility to the compaction model input (enabled=%s)', enabled => {
  const { entries, nested } = editHistory()
  const preparation = prepareCompaction(entries, undefined, 1, false, true, undefined, undefined,
    enabled ? undefined : hiddenPath, nested)
  expect(preparation.status).toBe('ready')
  if (preparation.status !== 'ready') throw new Error('Expected earlier edits to be summarized')
  expect(preparation.firstKeptMessageId).toBe('later')
  const summaryMessages = createSummaryContext(preparation).messages
  expect(summaryMessages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'edit-1', toolName: 'edit', isError: true }))
  expect(summaryMessages).toContainEqual(expect.objectContaining({ role: 'toolResult', toolCallId: 'script-1', toolName: 'codemode', isError: false }))
  const input = JSON.stringify(summaryMessages)
  expect(input).toContain('offset=6')
  expect(input).toContain(publicOutput)
  if (enabled) {
    expect(input).toContain(directSecret)
    expect(input).toContain(transformedSecret)
  } else {
    expect.soft(input).not.toContain(directSecret)
    expect.soft(input).not.toContain(transformedSecret)
  }
})

it('filters old previews whose saved edit path is an alias outside the managed directory', () => {
  const { entries, nested } = editHistory('/workspace/old-note-link.md')
  const results = toolResults(buildModelHistory(entries, undefined, true, undefined, hiddenPath, nested))

  expect(JSON.stringify(results[0])).toContain('offset=6')
  expect(JSON.stringify(results[0])).not.toContain(directSecret)
  expect(JSON.stringify(results[1])).not.toContain(transformedSecret)
  expect(results[2].content).toEqual([{ type: 'text', text: publicOutput }])
})

it('keeps newly authorized ordinary file previews and their Code Mode results with memory disabled', () => {
  const readablePreviewHeading = 'Readable source excerpts (→ = tab, · = space)'
  const match = applyFileEdits('\tfunction demo()', [{ oldText: '  function demo()', newText: 'X' }])
  expect(match).toMatchObject({ ok: false, previews: expect.stringContaining(readablePreviewHeading) })

  const { entries, nested } = editHistory('/workspace/note.txt', readablePreviewHeading)
  const history = buildModelHistory(entries, undefined, true, undefined, hiddenPath, nested)
  expect(toolResults(history)).toEqual(toolResults(entries.map(entry => entry.message)))

  const preparation = prepareCompaction(entries, undefined, 1, false, true, undefined, undefined, hiddenPath, nested)
  expect(preparation.status).toBe('ready')
  if (preparation.status !== 'ready') throw new Error('Expected ordinary edits to be summarized')
  const input = JSON.stringify(createSummaryContext(preparation).messages)
  expect(input).toContain(directSecret)
  expect(input).toContain(transformedSecret)
})
