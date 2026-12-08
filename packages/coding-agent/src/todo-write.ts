import { Type, type Static } from 'typebox'
import { Check } from 'typebox/value'
import type { CodingTool } from './tools.js'

export const TODO_WRITE_TOOL_NAME = 'todo_write'

const item = Type.Object({
  content: Type.String({ minLength: 1, description: 'A short description of one verifiable outcome.' }),
  status: Type.Union([Type.Literal('pending'), Type.Literal('in_progress'), Type.Literal('completed')], {
    description: 'Use pending before work starts, in_progress during work, and completed after the work is done.',
  }),
}, { additionalProperties: false })

export type TodoItem = Static<typeof item>

const todoList = Type.Array(item, { description: 'The complete replacement list. Use an empty array to clear it.' })
const parameters = Type.Object({ todos: todoList }, { additionalProperties: false })

export function isTodoList(value: unknown): value is TodoItem[] {
  return Check(todoList, value) && value.every(todo => todo.content.trim().length > 0)
}

const snapshot = Symbol('todo snapshot')
type TodoDetails = { kind: typeof snapshot; todos: TodoItem[] }

export function createTodoWriteTool(): CodingTool {
  return {
    name: TODO_WRITE_TOOL_NAME,
    description: 'Use a checklist to track progress on multi-stage tasks. Skip it for simple tasks. '
      + 'List short, ordered items that are easy to verify as you go. Group actions that serve the same outcome in one item. '
      + 'Split out outcomes worth checking on their own, decisions that require user input, and prerequisites that could block later work. '
      + 'Submit the full list each time and revise it when the scope or sequence changes. '
      + 'Update statuses as work progresses and mark items completed only after verifying their outcomes.',
    parameters,
    preserveFailure: true,
    async execute(args, { signal, recordDetails }) {
      signal.throwIfAborted()
      if (!Check(parameters, args) || !isTodoList(args.todos)) {
        throw new Error('Provide a todos array with non-empty content and a valid status for each item.')
      }
      const detail: TodoDetails = { kind: snapshot, todos: args.todos }
      recordDetails(detail)
      const completed = detail.todos.filter(todo => todo.status === 'completed').length
      return `Checklist updated: ${completed}/${detail.todos.length} completed.`
    },
  }
}

export function todoDetails(details: readonly unknown[]) {
  return details.find((detail): detail is TodoDetails => detail !== null && typeof detail === 'object'
    && 'kind' in detail && detail.kind === snapshot)?.todos
}

export function todoCheckPrompt(todos: TodoItem[]) {
  return 'Some checklist items are still open. Before finishing, check each item against actual work and verification results. '
    + 'Update finished items with todo_write. Do any remaining work you can and update the list based on the results. '
    + 'If work remains, explain what is unfinished and why in your final reply.\n\n'
    + 'Current task checklist:\n' + JSON.stringify(todos)
}
