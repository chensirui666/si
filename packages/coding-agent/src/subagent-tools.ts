import { Type, type Static } from 'typebox'
import { Check } from 'typebox/value'
import type { ToolResultMessage } from '@agent-learning/model'
import type { DelegationItem } from './subagent-types.js'
import type { CodingTool } from './tools.js'

export const SUBAGENT_TOOL = 'subagent'
export const TEAM_TOOL = 'team'

const name = Type.String({ minLength: 1, maxLength: 128 })
const text = Type.String({ minLength: 1 })
const task = Type.Object({
  task: text,
  agent: Type.Optional(name),
  name: Type.Optional(name),
  cwd: Type.Optional(text),
}, { additionalProperties: false })

const target = { sessionId: Type.Optional(name), name: Type.Optional(name), message: Type.Optional(text), background: Type.Optional(Type.Boolean()) }
const tools = {
  subagent: Type.Object({
    action: Type.Union([Type.Literal('run'), Type.Literal('continue'), Type.Literal('steer'), Type.Literal('stop'), Type.Literal('status')]),
    ...target,
    agent: task.properties.agent,
    cwd: task.properties.cwd,
    task: Type.Optional(text),
    tasks: Type.Optional(Type.Array(task, { minItems: 1, maxItems: 8 })),
    chain: Type.Optional(Type.Array(task, { minItems: 1, maxItems: 8 })),
    agentScope: Type.Optional(Type.Union([Type.Literal('user'), Type.Literal('project'), Type.Literal('both')])),
  }, { additionalProperties: false }),
  team: Type.Object({
    action: Type.Union([Type.Literal('continue'), Type.Literal('steer'), Type.Literal('answer'), Type.Literal('list')]),
    ...target,
  }, { additionalProperties: false }),
}
const descriptions = {
  subagent: 'Delegate to independent subagents. For run, use one task, parallel tasks, or a sequential chain. Each item can specify an agent role, unique name, and local cwd. In a chain, {previous} inserts the preceding reply. For run and continue, set background to false to wait or true to receive a report later. Use sessionId or name to continue an idle subagent with its history, steer a running one after its current step, or stop it. Use status with no target to list your subagents.',
  team: 'Contact your parent or a peer by sessionId or unique name. Use name: parent for your parent. continue starts a turn from the existing history and requires message and background. Use false to wait or true for a later report. steer delivers a message after the current step. answer reads the latest completed reply from a peer. list shows peers and their status. Send messages when they help the task.',
}

export type SubagentTask = Static<typeof task>
export type SubagentArgs = Static<typeof tools.subagent> | Static<typeof tools.team>
export type RunSubagentTool = (args: SubagentArgs, context: Parameters<CodingTool['execute']>[1], display: (text: string) => void) => Promise<unknown>

export function getDelegationDisplay(result: ToolResultMessage, details: readonly unknown[]) {
  const [content] = result.content
  if (result.isError || content?.type !== 'text') return
  // Keep the first block if an extension or retention changed it.
  for (const detail of details) {
    if (detail && typeof detail === 'object' && 'kind' in detail && detail.kind === 'delegation-display'
      && 'text' in detail && detail.text === content.text && 'display' in detail && typeof detail.display === 'string') return detail.display
  }
}

export function createSubagentTool(name: typeof SUBAGENT_TOOL | typeof TEAM_TOOL, run: RunSubagentTool): CodingTool {
  const parameters = tools[name]
  return {
    name, parameters, description: descriptions[name], promptSnippet: name === 'subagent' ? 'Delegate to and manage independent subagents.' : 'Collaborate with your parent and peers.',
    validateArguments: args => Check(parameters, args),
    async execute(args, context) {
      if (!Check(parameters, args)) throw new Error('Invalid subagent arguments.')
      let display: string | undefined
      const result = await run(args, context, text => { display = text })
      if (context.nestedToolCallId && result && typeof result === 'object' && 'items' in result && Array.isArray(result.items)) {
        const tasks = (result.items as DelegationItem[]).map(({ sessionId, status, output, error }) => ({
          sessionId, status, ...(output !== undefined && { reply: output }), ...(error !== undefined && { error }),
        }))
        context.recordDetails({ kind: 'codemode-delegation', tasks })
      }
      const text = JSON.stringify(result)
      if (display && !context.nestedToolCallId) context.recordDetails({ kind: 'delegation-display', text, display })
      return text
    },
  }
}
