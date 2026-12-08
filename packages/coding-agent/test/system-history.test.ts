import { expect, it } from 'vitest'
import type { Tool } from '@agent-learning/model'
import { Type } from 'typebox'
import { foldSystemHistory, systemChange } from '../src/system-history.js'
import { buildModelHistory } from '../src/compaction.js'
import type { ConversationMessage } from '../src/types.js'

const read: Tool = { name: 'read', description: 'Read a file.', parameters: Type.Object({ path: Type.String() }) }
const lookup: Tool = { name: 'issue_read', description: 'Read an issue.', parameters: Type.Object({ id: Type.Number() }) }

it('replays system body text after the latest snapshot using Pi section and tool semantics', () => {
  const old = { ...systemChange(undefined, { old: 'Obsolete.' }, [lookup], false, 1)!, content: 'Old opening.' }
  const baseline = { ...systemChange(undefined, { current: 'Opening section.' }, [read], false, 2)!, content: 'Opening body.' }
  const update = { role: 'system' as const, timestamp: 3, content: 'Later instructions.', sections: { current: null, extra: 'Current section.' } }
  expect(foldSystemHistory([old, baseline, update])).toEqual({
    role: 'system', snapshot: true, timestamp: 2, content: 'Opening body.\n\nLater instructions.',
    sections: { extra: 'Current section.' }, toolsAdded: [read],
  })
})

it('retains the original declaration order across a persisted reorder and patches only changed definitions or sections', () => {
  const sections = { mcp: '<mcp_servers>Keep this server.</mcp_servers>', personalMemory: 'First version.' }
  const opening = systemChange(undefined, sections, [read, lookup], false, 1)!
  const restored = foldSystemHistory(JSON.parse(JSON.stringify([opening])))
  expect(restored?.toolsAdded?.map(tool => tool.name)).toEqual(['read', 'issue_read'])
  expect(systemChange(restored, sections, [lookup, read], false, 2)).toBeUndefined()
  const updated = { ...lookup, description: 'Read the latest issue.' }
  const delta = systemChange(restored, { ...sections, personalMemory: 'Second version.' }, [updated, read], false, 3)
  expect(delta).toMatchObject({ role: 'system', sections: { personalMemory: 'Second version.' }, toolsAdded: [updated] })
  expect(delta?.sections).not.toHaveProperty('mcp')
  expect(foldSystemHistory([opening, delta!])?.toolsAdded?.map(tool => tool.name)).toEqual(['read', 'issue_read'])
  const removed = systemChange(foldSystemHistory([opening, delta!]), { personalMemory: 'Second version.' }, [read], false, 4)
  expect(removed).toMatchObject({ sections: { mcp: null }, toolsRemoved: [{ name: 'issue_read' }] })
})

it('24 active goal follows the compacted summary and retained history once, without a new stored record', () => {
  const sections = { instructions: 'Opening.', personalMemory: 'Memory at opening.' }
  const goal = 'Active goal (user supplied): "Verify the test."'
  const opening = systemChange(undefined, sections, [read], false, 1)!
  const activated = systemChange(opening, { ...sections, goal }, [read], false, 2)!
  const entries: ConversationMessage[] = [
    { id: 'start', message: opening },
    { id: 'goal', message: activated },
    { id: 'old', message: { role: 'user', content: 'Old history.', timestamp: 3 } },
    { id: 'kept', message: { role: 'user', content: 'Recent history.', timestamp: 4 } },
  ]
  const compacted = {
    id: 'compact', status: 'success', trigger: 'manual', startedAt: 5, finishedAt: 6, summary: 'Saved earlier work.',
    firstKeptMessageId: 'kept', contextLastMessageId: 'kept', estimatedBefore: 100, estimatedAfter: 40,
  } as const
  const history = buildModelHistory(entries, compacted)
  expect(history).toMatchObject([
    { role: 'system', snapshot: true, sections },
    { role: 'user', content: expect.stringContaining('Saved earlier work.') },
    { role: 'user', content: 'Recent history.' },
    { role: 'system', sections: { goal } },
  ])
  const followed = buildModelHistory([...entries, { id: 'follow-up', message: { role: 'user', content: 'Follow-up.', timestamp: 7 } }], compacted)
  expect(followed.slice(0, -1)).toEqual(history)
  expect(systemChange(foldSystemHistory(history), { ...sections, goal }, [read], false, 7)).toBeUndefined()
  expect(systemChange(foldSystemHistory(history), { ...sections, goal, personalMemory: 'Updated memory.' }, [read], false, 7))
    .toMatchObject({ sections: { personalMemory: 'Updated memory.' } })
  expect(entries[0]?.message).toEqual(opening)
})

it.each([true, false])('projects only memory-free goal guidance from before the compaction boundary (%s)', memoryExcluded => {
  const objective = 'Verify the tests.'
  const guide = 'Remember the prior assessment.'
  const opening = systemChange(undefined, { base: 'Opening.' }, [read], false, 1)!
  const entries: ConversationMessage[] = [
    { id: 'start', message: opening },
    { id: 'goal', ...(memoryExcluded && { memoryExcluded: true }), message: {
      role: 'system', content: '', timestamp: 2, sections: { goal: objective, goalRound: guide },
    } },
    { id: 'kept', message: { role: 'user', content: 'Recent history.', timestamp: 3 } },
  ]
  const history = buildModelHistory(entries, {
    id: 'compact', status: 'success', trigger: 'manual', startedAt: 5, finishedAt: 6, memoryExcluded: true,
    summary: 'Safe earlier work.', firstKeptMessageId: 'kept', contextLastMessageId: 'kept', estimatedBefore: 100, estimatedAfter: 40,
  }, true, undefined, () => false)
  expect(foldSystemHistory(history)?.sections).toMatchObject({ goal: objective })
  expect(JSON.stringify(history).includes(guide)).toBe(memoryExcluded)
})
