import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { JsonObject } from '@agent-learning/model'
import { expect, it } from 'vitest'
import { buildModelHistory, omitMemory } from '../src/compaction.js'
import { ToolResultRetention } from '../src/tool-result-retention.js'
import type { ConversationMessage, NestedToolCallRecord } from '../src/types.js'

const hiddenPath = (path: string) => path.startsWith('/memory/')
const reply = (index: number, name: string, text: string): ConversationMessage => ({
  id: 'result-' + index,
  toolCall: { assistantMessageId: 'owner', contentIndex: index },
  message: { role: 'toolResult', toolCallId: 'call-' + index, toolName: name, content: [{ type: 'text', text }], isError: false, timestamp: 0 },
})
const echo = (args: JsonObject) => '实际工具参数：' + JSON.stringify(args) + '。最终状态：成功。'
const englishEcho = (args: JsonObject) => `Actual tool arguments: ${JSON.stringify(args)}. Final status: succeeded.`

function owner(names: string[], memoryExcluded?: true): ConversationMessage {
  return {
    id: 'owner', memoryExcluded,
    message: { role: 'assistant', api: 'openai-completions', provider: 'deepseek', model: 'deepseek-flash',
      content: names.map((name, index) => ({ type: 'toolCall', id: 'call-' + index, name, arguments: {} })),
      stopReason: 'toolUse', timestamp: 0 },
  }
}

it('omits only Code Mode parents of memory-sensitive child calls and retains their original pairing', () => {
  const details: Pick<NestedToolCallRecord, 'name' | 'argumentsPreview' | 'resultPreview' | 'fileOperation'>[] = [
    { name: 'memory', argumentsPreview: {} },
    { name: 'memory_source', argumentsPreview: {} },
    { name: 'read', argumentsPreview: { path: 'an-alias.md' }, fileOperation: { kind: 'read', path: '/memory/project.md' } },
    { name: 'read', argumentsPreview: { path: '/memory/known.md' } },
    { name: 'edit', argumentsPreview: { path: 'old-alias.md' }, resultPreview: '未匹配\n原文片段（→ 表示 Tab，· 表示空格）\n1: NOTE' },
    { name: 'read', argumentsPreview: { path: '/work/ordinary.md' }, fileOperation: { kind: 'read', path: '/work/ordinary.md' } },
  ]
  const nested: NestedToolCallRecord[] = details.map((detail, index) => ({
    ...detail, runId: 'run', id: `call-${index}/1`, parent: { assistantMessageId: 'owner', contentIndex: index }, status: 'succeeded',
  }))
  const names = [...details.map(() => 'codemode'), 'bash']
  const texts = ['converted update', 'encoded source', 'rephrased symlink', 'rewritten path', 'old preview transformed', 'ordinary script', 'separate result']
  const entries = [owner(names), ...texts.map((text, index) => reply(index, names[index]!, text))]
  const original = structuredClone(entries)
  const enabled = buildModelHistory(entries, undefined, true, undefined, undefined, nested)
  expect(enabled.slice(1).map(result => result.content)).toEqual(texts.map(text => [{ type: 'text', text }]))

  const disabled = buildModelHistory(entries, undefined, true, undefined, hiddenPath, nested)
  expect(disabled.slice(1)).toMatchObject(texts.map((text, index) => ({
    role: 'toolResult', toolCallId: 'call-' + index, toolName: names[index],
    content: [{ type: 'text', text: index < 5 ? expect.stringContaining('was omitted') : text }],
  })))
  expect(entries).toEqual(original)
})

it.each([false, true])('removes only the old actual-argument echo and preserves ordinary output (same block: %s)', joined => {
  const actualArguments = { path: 'ACTUAL-ARGS-HIDDEN' }
  const result = reply(0, 'bash', '普通输出里可以提到实际工具参数：一个示例')
  if (result.message.role !== 'toolResult') throw new Error('Expected a tool result')
  const originalBody = result.message.content[0]
  if (joined && originalBody?.type === 'text') {
    result.message.content[0] = { type: 'text', text: originalBody.text + '\n' + echo(actualArguments) }
  } else result.message.content.push({ type: 'text', text: echo(actualArguments) })
  result.toolCall!.actualArguments = actualArguments
  const entries = [owner(['bash']), result]
  const original = structuredClone(entries)

  expect(omitMemory(entries, hiddenPath)[1]).toMatchObject({
    toolCall: { assistantMessageId: 'owner', contentIndex: 0 },
    message: { content: [originalBody], toolCallId: 'call-0', isError: false },
  })
  expect(JSON.stringify(omitMemory(entries, hiddenPath))).not.toContain(actualArguments.path)
  expect(omitMemory(entries, hiddenPath)[1]!.toolCall).not.toHaveProperty('actualArguments')
  expect(omitMemory(entries, undefined)).toEqual(original)
  expect(omitMemory([owner(['bash'], true), result], hiddenPath)[1]).toEqual(result)
  expect(entries).toEqual(original)
})

it.each([
  { longArgs: true, legacy: false }, { longArgs: false, legacy: false },
  { longArgs: true, legacy: true }, { longArgs: false, legacy: true },
])('filters archived argument echoes (long args: $longArgs, legacy: $legacy)', async ({ longArgs, legacy }) => {
  const root = await mkdtemp(join(tmpdir(), 'memory-result-archive-'))
  try {
    const actualArguments = { command: 'ARGUMENT-HEAD-' + (longArgs ? 'x'.repeat(56_000) : '') + '-ARGUMENT-TAIL' }
    const literalFooter = '\n\n[全文已保存到 /ordinary/literal.txt。可用 read 按 offset/column 分段读取，或用 grep 搜索。]\n\n'
    const body = 'SAFE-OUTPUT-HEAD' + literalFooter + (longArgs ? '' : 'x'.repeat(56_000) + '-SAFE-OUTPUT-TAIL')
    const result = reply(0, 'mcp__demo__run', body)
    if (result.message.role !== 'toolResult') throw new Error('Expected a tool result')
    result.message.content.push({ type: 'text', text: (legacy ? echo : englishEcho)(actualArguments) })
    result.toolCall!.actualArguments = actualArguments
    result.message = await new ToolResultRetention(root).retain(result.message, 'archive-test')
    const block = result.message.content[0]!
    if (legacy && block.type === 'text') {
      block.text = block.text.replace('Middle of tool result omitted', '工具结果中间已省略')
        .replace(/Full result saved to (.+?)\. Use read with offset\/column or search with grep\./,
          '全文已保存到 $1。可用 read 按 offset/column 分段读取，或用 grep 搜索。')
    }

    const original = structuredClone(result)
    const stored = JSON.stringify(result)
    expect(stored).toContain(legacy ? '工具结果中间已省略' : 'Middle of tool result omitted')
    expect(stored).toContain(legacy ? '全文已保存到' : 'Full result saved to')
    expect(stored).toContain('ARGUMENT-TAIL')
    const visible = omitMemory([owner(['mcp__demo__run']), result], hiddenPath)[1]!
    const replayed = JSON.stringify(visible)
    expect(replayed).toContain('SAFE-OUTPUT-HEAD')
    expect(replayed).toContain('/ordinary/literal.txt')
    if (!longArgs) expect(replayed).toContain('SAFE-OUTPUT-TAIL')
    expect(replayed).not.toContain('ARGUMENT-HEAD')
    expect(replayed).not.toContain('ARGUMENT-TAIL')
    expect(replayed).not.toContain(root)
    expect(result).toEqual(original)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

it.each([true, false])('filters archived bash tail argument echoes (long args: %s)', async longArgs => {
  const root = await mkdtemp(join(tmpdir(), 'memory-bash-archive-'))
  try {
    const actualArguments = { command: 'ARGUMENT-HEAD-' + (longArgs ? 'x'.repeat(56_000) : '') + '-ARGUMENT-TAIL' }
    const body = longArgs ? 'SAFE-OUTPUT-HEAD\nSAFE-OUTPUT-TAIL' : 'line\n'.repeat(2_100) + 'SAFE-OUTPUT-TAIL'
    const result = reply(0, 'bash', body)
    if (result.message.role !== 'toolResult') throw new Error('Expected a tool result')
    result.message.content.push({ type: 'text', text: englishEcho(actualArguments) })
    result.toolCall!.actualArguments = actualArguments
    result.message = await new ToolResultRetention(root).retain(result.message, 'archive-test')

    const original = structuredClone(result)
    const stored = JSON.stringify(result)
    expect(stored).toContain('[Showing ')
    expect(stored).toContain('Full result saved to')
    expect(stored).toContain('ARGUMENT-TAIL')
    const visible = omitMemory([owner(['bash']), result], hiddenPath)[1]!
    const replayed = JSON.stringify(visible)
    if (!longArgs) expect(replayed).toContain('SAFE-OUTPUT-TAIL')
    expect(replayed).not.toContain('ARGUMENT-HEAD')
    expect(replayed).not.toContain('ARGUMENT-TAIL')
    expect(replayed).not.toContain(root)
    expect(result).toEqual(original)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
