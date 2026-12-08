import { Type, type Static } from 'typebox'
import { Check } from 'typebox/value'
import { MemoryStoreError, type MemoryOperation, type MemoryProject, type MemoryStore } from './memory-store.js'
import type { CodingTool } from './tools.js'

export const MEMORY_TOOL_NAME = 'memory'

const scopeParameter = Type.Union([Type.Literal('user'), Type.Literal('project')])
const memoryType = Type.Union([Type.Literal('feedback'), Type.Literal('project'), Type.Literal('reference')])
const nonBlank = Type.String({ pattern: '\\S' })
const singleLine = Type.String({ pattern: '^[^\\r\\n]*\\S[^\\r\\n]*$' })
const expiresAt = Type.String({ format: 'date-time', description: 'Full date and time with timezone, e.g. 2026-11-27T09:00:00+08:00.' })
const noteFields = { title: singleLine, summary: singleLine, content: nonBlank }
const targetFields = { entryId: nonBlank, expectedRevision: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }) }
const changes = Type.Partial(Type.Object({ ...noteFields, type: memoryType, expiresAt: Type.Union([expiresAt, Type.Null()]) }),
  { additionalProperties: false, minProperties: 1 })
const mergeFromEntryIds = Type.Array(nonBlank, { minItems: 1, uniqueItems: true })

const writeOperation = Type.Object({
  operation: Type.Literal('write'), ...noteFields, type: Type.Optional(memoryType), expiresAt: Type.Optional(expiresAt),
}, { additionalProperties: false })
const updateOperation = Type.Object({
  operation: Type.Literal('update'), ...targetFields, changes,
  mergeFromEntryIds: Type.Optional(mergeFromEntryIds),
}, { additionalProperties: false })
const deleteOperation = Type.Object({ operation: Type.Literal('delete'), ...targetFields }, { additionalProperties: false })
const operation = Type.Union([writeOperation, updateOperation, deleteOperation])
const singleOperationFields = Type.Partial(Type.Object({
  operation: Type.Union([writeOperation.properties.operation, updateOperation.properties.operation, deleteOperation.properties.operation]),
  ...noteFields, ...targetFields, type: memoryType, expiresAt, changes, mergeFromEntryIds,
})).properties

const parameters = Type.Object({
  scope: scopeParameter, ...singleOperationFields, operations: Type.Optional(Type.Array(operation, { minItems: 2 })),
}, { additionalProperties: false })

const description = `Change one entry at a time by default. Set operation to write, update, or delete and scope to user or project. The session determines the project.

For write, provide title, one-sentence summary, and Markdown content. For project scope, also set type to feedback, project, or reference. Omit type for user scope.
For update, provide entryId, expectedRevision from the entry you read, and changes. Omitted fields stay unchanged.
For delete, provide entryId and the expectedRevision you read.

Set expiresAt only on project-type entries with a known expiry. Use changes.expiresAt to update it or null to clear it.

If a personal addition exceeds capacity, follow the receipt and retry with scope: user and an operations batch. To merge, put source IDs in mergeFromEntryIds on the update and include a delete for each source in the batch. Source records are preserved. The batch saves only if every operation is valid and the final content fits.

A successful save records the session and time. On capacity errors, follow the receipt and continue the task. For explicit requests to remember, correct, or forget, report the actual outcome.`

const successMessages = {
  saved: 'Saved. Continue the current task.',
  deleted: 'Deleted. Continue the current task.',
  unchanged: 'Identical memory already exists. Continue the current task.',
}

const forbiddenMessage = 'This session cannot write long-term memory.'

type Scope = Static<typeof scopeParameter>
type WireOperation = Static<typeof operation>

function invalidRequest(message: string): never {
  throw new MemoryStoreError('invalid_request', message)
}

function validateOperation(input: WireOperation, scope: Scope, batch: boolean): MemoryOperation {
  if (input.operation === 'delete') return input
  const note = input.operation === 'write' ? input : input.changes
  if (scope === 'user' && (note.type !== undefined || note.expiresAt !== undefined)) {
    invalidRequest('Omit type and expiresAt for personal memory.')
  }
  if (scope === 'project' && input.operation === 'write' && !note.type) invalidRequest('Provide type for a new project memory entry.')
  if (note.type !== undefined && note.type !== 'project' && typeof note.expiresAt === 'string') {
    invalidRequest('Only project-type notes can set expiresAt.')
  }
  if (input.operation === 'update' && !batch && input.mergeFromEntryIds) {
    invalidRequest('Submit merges in a personal memory operations batch.')
  }
  return input
}

function receipt(status: string, message: string, isError: boolean, details?: Record<string, unknown>) {
  return { isError, content: [{ type: 'text' as const, text: JSON.stringify({ ...details, status, message }) }] }
}

function explainFailure(error: MemoryStoreError, scope: Scope | undefined, operations: readonly MemoryOperation[]) {
  if (error.code === 'version_conflict') return 'The revision changed. No update was saved. Inspect the returned entry before retrying.'
  if (error.code === 'write_forbidden') return forbiddenMessage
  if (error.code !== 'capacity_exceeded' || !error.details) return error.message

  if (scope === 'user') {
    const { usedChars, limitChars, overByChars } = error.details
    if (operations.length > 1) return `The merged content still exceeds the limit by ${overByChars} characters. The batch was not saved. Skip the addition and continue.`
    if (operations[0]?.operation === 'write') {
      return `Not saved. Personal memory uses ${usedChars}/${limitChars} characters. Free ${overByChars} characters by shortening or merging entries without losing useful data, then retry both changes in one operations batch. If none can be shortened, skip the addition.`
    }
    return `The update exceeds the limit by ${overByChars} characters. The original is intact. Shorten the update if it preserves useful information, or continue the task.`
  }

  const { overByCount, overByDirectoryBytes, overByNoteBytes } = error.details
  const limits = [
    typeof overByCount === 'number' && `index exceeds the limit by ${overByCount} entries`,
    typeof overByDirectoryBytes === 'number' && `index exceeds the limit by ${overByDirectoryBytes} bytes`,
    typeof overByNoteBytes === 'number' && `note exceeds the limit by ${overByNoteBytes} bytes`,
  ].filter(Boolean).join(', ')
  return `Not saved: ${limits}. Update the existing note for the same topic, or shorten the summary or content while preserving useful facts and sources. If it still does not fit, continue the task.`
}

export function createMemoryTool({ store, project, sessionId, canWrite }: {
  store: MemoryStore
  project?: MemoryProject
  sessionId: string
  canWrite: () => boolean
}): CodingTool {
  return {
    name: MEMORY_TOOL_NAME, parameters, description, preserveFailure: true,
    promptSnippet: 'Write, update, or delete long-term memory under the memory rules.',
    async execute(args, { signal }) {
      let scope: Scope | undefined
      let operations: MemoryOperation[] = []
      try {
        signal.throwIfAborted()
        if (!canWrite()) throw new MemoryStoreError('write_forbidden', forbiddenMessage)
        if (!Check(parameters, args)) invalidRequest('memory arguments do not match the schema.')
        const { scope: requestScope, operations: batch, ...single } = args
        scope = requestScope
        if (scope === 'project' && !project) throw new MemoryStoreError('memory_not_available', 'Project memory is unavailable in this session.')
        if (batch) {
          if (scope !== 'user' || Object.keys(single).length || batch.filter(item => item.operation === 'write').length !== 1) {
            invalidRequest('Use operations for personal memory cleanup and one addition. Omit single-operation fields.')
          }
          operations = batch.map(item => validateOperation(item, requestScope, true))
        } else {
          if (!Check(operation, single)) invalidRequest('Provide the fields required by the selected operation.')
          operations = [validateOperation(single, requestScope, false)]
        }
        const result = await store.apply(scope, project, operations, { sessionId, signal, canCommit: canWrite })
        return receipt(result.status, successMessages[result.status], false, result)
      } catch (error) {
        if (signal.aborted && error === signal.reason) {
          throw Object.assign(new Error('Task cancelled. Memory changes were not saved.', { cause: error }), { code: 'interrupted' })
        }
        if (error instanceof MemoryStoreError) return receipt(error.code, explainFailure(error, scope, operations), true, error.details)
        throw error
      }
    },
  }
}
