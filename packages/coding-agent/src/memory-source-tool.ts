import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { MemoryStoreError, type MemoryProject, type MemoryStore } from './memory-store.js'
import type { CodingTool } from './tools.js'
import type { ConversationMessage } from './types.js'

export const MEMORY_SOURCE_TOOL_NAME = 'memory_source'

const pageSize = 6
const messageLimit = 750
const cursor = { minimum: 0, maximum: Number.MAX_SAFE_INTEGER }
const parameters = Type.Object({
  scope: Type.Union([Type.Literal('user'), Type.Literal('project')]),
  entryId: Type.String({ pattern: '^[a-zA-Z0-9_-]{1,100}$' }),
  sourceIndex: Type.Optional(Type.Integer({ ...cursor, description: 'Source index, starting at 0 for the newest. Use nextSourceIndex for another source.' })),
  offset: Type.Optional(Type.Integer({ ...cursor, description: 'Excerpt offset, default 0. Use nextOffset for older messages.' })),
}, { additionalProperties: false })

function receipt(status: string, message: string, details: Record<string, unknown> = {}) {
  return {
    isError: status !== 'found' && status !== 'user_edit',
    content: [{ type: 'text' as const, text: JSON.stringify({ status, message, ...details }) }],
  }
}

function visibleText({ message, extension }: ConversationMessage) {
  if (extension || (message.role !== 'user' && message.role !== 'assistant')) return
  const { role, timestamp, content } = message
  const text = (typeof content === 'string' ? content : content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')).trim()
  if (!text) return
  // shortcut: return the start of long messages, add within-message paging if long quotes are needed.
  return text.length > messageLimit
    ? { role, timestamp, text: text.slice(0, messageLimit).replace(/[\uD800-\uDBFF]$/u, ''), truncated: true }
    : { role, timestamp, text }
}

export function createMemorySourceTool({ store, project, readSession }: {
  store: MemoryStore
  project?: MemoryProject
  readSession: (id: string) => Promise<readonly ConversationMessage[] | undefined>
}): CodingTool {
  return {
    name: MEMORY_SOURCE_TOOL_NAME, parameters, preserveFailure: true,
    description: 'Verify a memory source or exact wording only on request. Use a personal or current project entry ID to read paginated conversation excerpts from around the save time. Read the note for normal recall.',
    promptSnippet: 'Read the source conversation for a memory entry when asked.',
    async execute(args, { signal }) {
      signal.throwIfAborted()
      if (!Check(parameters, args)) return receipt('invalid_request', 'memory_source arguments do not match the schema.')
      const { scope, entryId, sourceIndex = 0, offset = 0 } = args
      try {
        const entry = await store.readEntry(scope, project, entryId)
        signal.throwIfAborted()
        if (!entry) return receipt('entry_not_found', 'No active memory entry found in this scope.')
        const sources = [...entry.sources].reverse().sort((a, b) => b.timestamp - a.timestamp)
        const source = sources[sourceIndex]
        if (!source) return receipt('source_unavailable', 'This source is unavailable.')
        const { timestamp } = source
        const date = new Date(timestamp).toISOString()
        const nextSource = sourceIndex + 1 < sources.length ? { nextSourceIndex: sourceIndex + 1 } : {}
        if ('type' in source && source.type === 'user_edit') {
          return receipt('user_edit', 'The user edited this memory directly.', { timestamp, editedAt: date, ...nextSource })
        }
        const history = await readSession(source.sessionId).catch(() => undefined)
        signal.throwIfAborted()
        const unavailable = () => receipt('source_unavailable', 'The source session or original message is unavailable.', nextSource)
        if (!history) return unavailable()

        const legacy = 'messageId' in source
        const last = legacy ? history.findIndex(entry => entry.id === source.messageId) : history.length - 1
        if (last < 0) return unavailable()
        const messages: NonNullable<ReturnType<typeof visibleText>>[] = []
        let eligible = 0
        let nextOffset: number | undefined
        for (let index = last; index >= 0; index--) {
          const item = history[index]
          const sentAt = item.message.timestamp
          if (sentAt > timestamp || (sentAt === timestamp && !legacy)) continue
          const message = visibleText(item)
          if (!message) continue
          if (eligible < offset) {
            eligible++
            continue
          }
          if (messages.length === pageSize) {
            nextOffset = offset + pageSize
            break
          }
          messages.push(message)
        }
        if (!messages.length) {
          return receipt('excerpt_unavailable', 'This page has no conversation text to quote.', nextSource)
        }
        return receipt('found', 'Loaded an excerpt from the source conversation.', {
          sessionId: source.sessionId,
          timestamp,
          ...(legacy ? { messageAt: date } : { savedAt: date }),
          messages: messages.reverse(),
          ...(nextOffset === undefined ? {} : { nextOffset }),
          ...nextSource,
        })
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof MemoryStoreError) return receipt(error.code, 'Could not read the source for this memory entry.')
        throw error
      }
    },
  }
}
