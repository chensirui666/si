import { expect, it } from 'vitest'
import type { AssistantMessage } from '@agent-learning/model'
import { buildModelHistory, createSummaryContext, omitMemory, prepareCompaction } from '../src/compaction.js'
import type { CompactionRecord, ConversationMessage } from '../src/types.js'

const unavailableMemory = () => false
const oldBody = 'OLD-ASSISTANT-PARAPHRASE'
const oldThinking = 'OLD-ASSISTANT-THINKING'
const oldSummary = 'OLD-COMPACTED-PARAPHRASE'
const oldUserMessage = 'EARLIER-USER-INSTRUCTION'
const safeBody = 'SAFE-ASSISTANT-BODY'
const safeSummary = 'SAFE-COMPACTED-CONTEXT'
const confirmedResult = 'CONFIRMED-ORDINARY-RESULT'
const oldArguments = 'OLD-ASSISTANT-ARGUMENTS'
const oldActualArguments = 'OLD-REWRITTEN-ARGUMENTS'

const assistant = (id: string, content: AssistantMessage['content'], stopReason: AssistantMessage['stopReason']): ConversationMessage => ({
  id, message: { role: 'assistant', content, stopReason, provider: 'deepseek', model: 'deepseek-flash', api: 'openai-completions', timestamp: 0 },
})
const user = (id: string, content: string): ConversationMessage => ({ id, message: { role: 'user', content, timestamp: 0 } })

function historyFixture() {
  const safeAssistant = {
    ...assistant('safe-assistant', [{ type: 'text', text: safeBody }], 'stop'),
    memoryExcluded: true as const,
  }
  const entries: ConversationMessage[] = [
    user('earlier-user', oldUserMessage),
    assistant('old-tool-call', [
      { type: 'thinking', thinking: oldThinking },
      { type: 'text', text: oldBody },
      { type: 'toolCall', id: 'ordinary-1', name: 'read', arguments: { path: oldArguments }, argumentsError: 'OLD-ARGUMENT-ERROR' },
    ], 'toolUse'),
    {
      id: 'old-tool-result',
      toolCall: { assistantMessageId: 'old-tool-call', contentIndex: 2, actualArguments: { path: oldActualArguments } },
      message: {
        role: 'toolResult', toolName: 'read', toolCallId: 'ordinary-1', isError: false,
        content: [{ type: 'text', text: confirmedResult }], timestamp: 0,
      },
    },
    assistant('old-final', [{ type: 'text', text: oldBody }], 'stop'),
    safeAssistant,
    user('recent-user', 'Continue with the new task. '.repeat(30)),
  ]
  const previous: Extract<CompactionRecord, { status: 'success' }> = {
    id: 'previous-compaction', trigger: 'auto', status: 'success', startedAt: 0, finishedAt: 1,
    summary: oldSummary, firstKeptMessageId: 'recent-user', contextLastMessageId: 'recent-user',
    estimatedBefore: 150, estimatedAfter: 20,
  }
  return { entries, previous }
}

it('uses sanitized raw history when memory is disabled and the existing summary has no safety marker', () => {
  const { entries, previous } = historyFixture()
  const original = structuredClone({ entries, previous })
  const history = buildModelHistory(entries, previous, true, undefined, unavailableMemory)
  const contents = JSON.stringify(history)
  expect.soft(contents).not.toContain(oldSummary)
  expect.soft(contents).not.toContain(oldBody)
  expect.soft(contents).not.toContain(oldThinking)
  expect.soft(contents).not.toContain(oldArguments)
  expect.soft(contents).not.toContain('OLD-ARGUMENT-ERROR')
  expect.soft(contents).toContain(oldUserMessage)
  expect.soft(contents).toContain(safeBody)

  const resultIndex = history.findIndex(message => message.role === 'toolResult' && message.toolCallId === 'ordinary-1')
  const toolOwner = history[resultIndex - 1]
  expect.soft(toolOwner).toMatchObject({
    role: 'assistant', content: expect.arrayContaining([expect.objectContaining({ id: 'ordinary-1', name: 'read', arguments: {} })]),
  })
  if (toolOwner?.role === 'assistant') {
    expect(toolOwner.content.filter(block => block.type === 'text' && block.text)).toHaveLength(1)
    expect(toolOwner.content[2]).toMatchObject({ id: 'ordinary-1' })
  }
  expect.soft(history[resultIndex]).toMatchObject({
    role: 'toolResult', toolCallId: 'ordinary-1', isError: false,
    content: [{ type: 'text', text: confirmedResult }],
  })
  expect({ entries, previous }).toEqual(original)
})

it('rebuilds an old summary from sanitized entries even when the source message boundary is unchanged', () => {
  const { entries, previous } = historyFixture()
  const preparation = prepareCompaction(entries, previous, 1, true, true, undefined, undefined, unavailableMemory)
  expect(preparation.status).toBe('ready')
  if (preparation.status !== 'ready') throw new Error('Expected the unverified summary to be rebuilt')

  expect(preparation.previousSummary).toBeUndefined()
  expect(preparation.firstKeptMessageId).toBe('recent-user')
  const summaryRequest = JSON.stringify(createSummaryContext(preparation).messages)
  expect(summaryRequest).not.toContain(oldSummary)
  expect(summaryRequest).not.toContain(oldBody)
  expect(summaryRequest).not.toContain(oldThinking)
  expect(summaryRequest).toContain(oldUserMessage)
  expect(summaryRequest).toContain(safeBody)
  expect(summaryRequest).toContain(confirmedResult)
})

it('retains summaries and assistant content when their sources are allowed', () => {
  const { entries, previous } = historyFixture()
  const marked = {
    ...previous,
    summary: safeSummary,
    firstKeptMessageId: 'safe-assistant',
    contextLastMessageId: 'safe-assistant',
    memoryExcluded: true as const,
  }
  const history = JSON.stringify(buildModelHistory(entries, marked, true, undefined, unavailableMemory))
  expect(history).toContain(safeSummary)
  expect(history).toContain(safeBody)

  const preparation = prepareCompaction(entries, marked, 1, true, true, undefined, undefined, unavailableMemory)
  expect(preparation).toMatchObject({ status: 'ready', previousSummary: safeSummary })

  const legacy = JSON.stringify(buildModelHistory(entries, { ...previous, firstKeptMessageId: 'old-tool-call' }, true))
  expect(legacy).toContain(oldSummary)
  expect(legacy).toContain(oldBody)
  expect(legacy).toContain(oldThinking)
})

it('omits unmarked assistant text and thinking even without a compacted summary', () => {
  const { entries } = historyFixture()
  const history = JSON.stringify(buildModelHistory(entries, undefined, true, undefined, unavailableMemory))
  expect.soft(history).not.toContain(oldBody)
  expect.soft(history).not.toContain(oldThinking)
  expect(history).toContain(safeBody)
  expect(history).toContain(confirmedResult)
})

it('keeps the user excerpt without replaying old assistant excerpts or their snapshot paths', () => {
  const referencedUser = 'REFERENCED-USER-INSTRUCTION'
  const referencedAssistant = 'REFERENCED-ASSISTANT-PARAPHRASE'
  const snapshotPath = '/references/unfiltered-old-conversation.txt'
  const entries: ConversationMessage[] = [{
    ...user('reference', 'Continue with this reference.'),
    references: [{
      sourceSessionId: 'referenced-session', capturedThroughSeq: 3, label: 'Earlier conversation',
      excerpt: [{ role: 'user', text: referencedUser }, { role: 'assistant', text: referencedAssistant }],
      snapshot: { status: 'saved', path: snapshotPath },
    }],
  }]
  const original = structuredClone(entries)
  const hidden = JSON.stringify(buildModelHistory(entries, undefined, true, undefined, unavailableMemory))
  expect.soft(hidden).toContain(referencedUser)
  expect.soft(hidden).not.toContain(referencedAssistant)
  expect.soft(hidden).not.toContain(snapshotPath)
  const enabled = JSON.stringify(buildModelHistory(entries))
  expect(enabled).toContain(referencedAssistant)
  expect(enabled).toContain(snapshotPath)
  expect(entries).toEqual(original)
})

it('removes saved actual arguments from the same projected history used by the goal judge', () => {
  const { entries } = historyFixture()
  const visible = omitMemory(entries, unavailableMemory)
  const judgmentResult = visible.find(entry => entry.id === 'old-tool-result')
  expect(judgmentResult?.toolCall).toEqual({ assistantMessageId: 'old-tool-call', contentIndex: 2 })
  expect(entries.find(entry => entry.id === 'old-tool-result')?.toolCall?.actualArguments).toEqual({ path: oldActualArguments })
})

it('keeps the real user message and omits the old goal continuation reason', () => {
  const { entries } = historyFixture()
  const oldContinuation = { ...user('old-continuation', 'UNVERIFIED-CONTINUATION-REASON'), goalContinuation: true as const }
  const safeContinuation = {
    ...user('safe-continuation', 'VERIFIED-SAFE-CONTINUATION'),
    goalContinuation: true as const, memoryExcluded: true as const,
  }
  const history = JSON.stringify(buildModelHistory([...entries, oldContinuation, safeContinuation], undefined, true, undefined, unavailableMemory))

  expect(history).not.toContain('UNVERIFIED-CONTINUATION-REASON')
  expect(history).toContain('VERIFIED-SAFE-CONTINUATION')
  expect(history).toContain(oldUserMessage)
  expect(oldContinuation.message.content).toBe('UNVERIFIED-CONTINUATION-REASON')
})

it('keeps nested tool names and recorded status while omitting old recovery targets', () => {
  const script = assistant('old-script', [
    { type: 'toolCall', name: 'codemode', id: 'script-1', arguments: { code: 'return await tools.bash(args)' } },
  ], 'toolUse')
  const nested = [{
    runId: 'old-run', id: 'script-1/1', parent: { assistantMessageId: 'old-script', contentIndex: 0 },
    name: 'bash', status: 'failed' as const, argumentsPreview: { command: 'OLD-ASSISTANT-RECOVERY-TARGET' },
  }]
  const history = JSON.stringify(buildModelHistory([script], undefined, true, undefined, unavailableMemory, nested))

  expect(history).toContain('bash')
  expect(history).toContain('failed')
  expect(history).not.toContain('OLD-ASSISTANT-RECOVERY-TARGET')
})

it('does not accept truthy values as a trusted memory exclusion marker', () => {
  const { entries, previous } = historyFixture()
  const untrustedEntries = entries.map(entry => entry.id === 'old-tool-call'
    ? { ...entry, memoryExcluded: 'true' } as unknown as ConversationMessage
    : entry)
  const untrustedSummary = { ...previous, memoryExcluded: 'true' } as unknown as typeof previous
  const history = JSON.stringify(buildModelHistory(untrustedEntries, untrustedSummary, true, undefined, unavailableMemory))

  expect(history).not.toContain(oldSummary)
  expect(history).not.toContain(oldBody)
  expect(history).not.toContain(oldThinking)
  expect(history).not.toContain(oldArguments)
  expect(history).toContain(oldUserMessage)
})
