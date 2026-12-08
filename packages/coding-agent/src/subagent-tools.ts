import { Type, type Static } from 'typebox'
import { Check } from 'typebox/value'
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
  subagent: 'Delegate one task, parallel tasks, or a sequential chain. Set agent, unique name, or cwd as needed. In chains, {previous} expands to the prior reply. For run and continue, set background explicitly. False waits for the result. True reports later. Use sessionId or name to continue an idle agent, steer a running one, stop it, or check status. Omit the target to list your agents.',
  team: 'Coordinate with the parent or siblings by sessionId or name. Use parent for your parent. Continue an idle agent with message and background. False waits. True reports later. Steer queues a message after the current step. Answer reads the last completed sibling reply. List shows siblings and status.',
}

export type SubagentTask = Static<typeof task>
export type SubagentArgs = Static<typeof tools.subagent> | Static<typeof tools.team>
export type RunSubagentTool = (args: SubagentArgs, context: Parameters<CodingTool['execute']>[1]) => Promise<unknown>

export function createSubagentTool(name: typeof SUBAGENT_TOOL | typeof TEAM_TOOL, run: RunSubagentTool): CodingTool {
  const parameters = tools[name]
  return {
    name, parameters, description: descriptions[name], promptSnippet: name === 'subagent' ? 'Delegate to and manage subagents.' : 'Coordinate with the parent and sibling agents.',
    validateArguments: args => Check(parameters, args),
    async execute(args, context) {
      if (!Check(parameters, args)) throw new Error('子 Agent 参数无效。')
      const result = await run(args, context)
      if (context.nestedToolCallId && result && typeof result === 'object' && 'items' in result && Array.isArray(result.items)) {
        const tasks = (result.items as DelegationItem[]).map(({ sessionId, status, output, error }) => ({
          sessionId, status, ...(output !== undefined && { reply: output }), ...(error !== undefined && { error }),
        }))
        context.recordDetails({ kind: 'codemode-delegation', tasks })
      }
      return JSON.stringify(result)
    },
  }
}
