import { CodemodeSandbox, type CodemodeJsonSchema, type CodemodeOutputItem } from '@earendil-works/pi-codemode'
import type { ExecutableTool } from '@agent-learning/agent'
import { IMAGE_BUDGET_BYTES, type ToolResultMessage } from '@agent-learning/model'
import { Type } from 'typebox'
import { Check } from 'typebox/value'
import { imageMimeType } from './read-image.js'
import { rankCandidates, type McpToolSearchCandidate } from './mcp/tool-search.js'
import type { CodingTool } from './tools.js'

export const CODEMODE_TOOL = 'codemode'
const DEFAULT_TIMEOUT = 300_000
const MAX_TIMEOUT = 600_000
const MAX_WORKER_WAIT = 60_000
const MAX_WORKERS = 2
const MAX_MEMORY = 256 * 1024 * 1024

const parameters = Type.Object({
  code: Type.String({ minLength: 1, description: 'JavaScript async function body. Top-level await and return are supported.' }),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_TIMEOUT, description: 'Total time in milliseconds, defaults to 300000.' })),
}, { additionalProperties: false })

// Hold each reservation until the SDK confirms worker exit, including during cancellation.
let reservedWorkers = 0
const waiting = new Set<() => void>()
async function reserve(signal: AbortSignal): Promise<() => void> {
  while (reservedWorkers >= MAX_WORKERS) {
    signal.throwIfAborted()
    await new Promise<void>(resolve => {
      const wake = () => {
        waiting.delete(wake)
        signal.removeEventListener('abort', wake)
        resolve()
      }
      waiting.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
  signal.throwIfAborted()
  reservedWorkers++
  return () => {
    reservedWorkers--
    waiting.values().next().value?.()
  }
}

function resultContent(items: CodemodeOutputItem[]): ToolResultMessage['content'] {
  const output: ToolResultMessage['content'] = []
  let imageBudget = IMAGE_BUDGET_BYTES
  let omittedImage = false
  for (const item of items) {
    if (item.type === 'text') {
      output.push(item)
      continue
    }
    const mimeType = imageMimeType(Buffer.from(item.data.slice(0, 16), 'base64'))
    if (mimeType && mimeType === item.mimeType && item.data.length <= imageBudget) {
      output.push({ type: 'image', mimeType, data: item.data })
      imageBudget -= item.data.length
    } else omittedImage = true
  }
  if (omittedImage) output.push({ type: 'text', text: '\n[Code Mode image omitted due to format or size.]' })
  return output
}

export function createCodeModeTool(discover?: (tools: readonly ExecutableTool[]) => McpToolSearchCandidate[]): CodingTool {
  return {
    name: CODEMODE_TOOL,
    parameters,
    description: 'Run JavaScript in an isolated environment to combine tool calls and select what comes back. '
      + 'Use await tools.read({path}), tools.find({pattern}), or other tools listed in ALL_TOOLS as {name, description}. '
      + 'Text tools return strings. Calls reject on failure. Return a value or use text(value) and image(block) to emit output. '
      + 'For delegation, use tools.subagent({action:"run", background:false, tasks:[...]}). The returned tasks are in request order. Each item has sessionId (when created), status, and reply or error.'
      + (discover ? ' Use await searchTools(query, {limit:8}) to find MCP tools, await describeTool(name) for the input schema, then await callTool(name, args).' : ''),
    promptSnippet: 'Compose tools and filter results in JavaScript. Await dependent calls.',
    nestedExecution: true,
    executionMode: 'sequential',
    validateArguments: args => Check(parameters, args) && Boolean(args.code.trim()),
    async execute(args, execution) {
      if (!Check(parameters, args) || !args.code.trim()) throw new Error('Code Mode requires nonempty code and an integer timeoutMs from 1 to 600000.')
      const { signal, executeTool, nestedTools, discoverNestedTools } = execution
      if (!executeTool || !nestedTools) throw new Error('Code Mode has no session tool runner.')
      const timeout = args.timeoutMs ?? DEFAULT_TIMEOUT
      const start = performance.now()
      const waitingFor = Math.min(MAX_WORKER_WAIT, timeout)
      const admission = AbortSignal.any([signal, AbortSignal.timeout(waitingFor)])
      let release: (() => void) | undefined
      try { release = await reserve(admission) }
      catch {
        signal.throwIfAborted()
        throw new Error(waitingFor === timeout ? `Code Mode timed out after ${timeout} ms.` : 'No Code Mode worker became available within 60 seconds.')
      }
      let sandbox: CodemodeSandbox | undefined
      try {
        const bindings = nestedTools()
        const remaining = Math.ceil(timeout - (performance.now() - start))
        if (remaining <= 0) throw new Error(`Code Mode timed out after ${timeout} ms.`)
        const currentMcp = async (query: string, exact: boolean, signal: AbortSignal) => {
          if (!discover) return []
          return discover(discoverNestedTools ? await discoverNestedTools(query, exact, signal) : bindings)
        }
        const execute = async (name: string, input: unknown, toolSignal: AbortSignal) => {
          const outcome = await executeTool(name, input === undefined ? {} : input, toolSignal)
          const blocks = outcome.result.content
          const text = blocks.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
          if (outcome.result.isError) throw new Error(text || `${name} failed.`)
          const structured = name === 'subagent' && outcome.details.find(isScriptDelegation)
          if (structured && !outcome.rewritten) return { tasks: structured.tasks }
          if (blocks.every(block => block.type === 'text')) return text
          return blocks.length === 1 ? blocks[0] : blocks
        }
        sandbox = new CodemodeSandbox({
          timeoutMs: remaining,
          memoryLimitBytes: MAX_MEMORY,
          acquireWorker() {
            if (!release) throw new Error('Code Mode has ended.')
            const acquired = release
            release = undefined
            return acquired
          },
          tools: bindings.map(tool => ({
            name: tool.name, description: tool.description, inputSchema: tool.parameters as CodemodeJsonSchema,
            execute: (input, { signal }) => execute(tool.name, input, signal),
          })),
          globals: [{
            name: 'searchTools', spread: true,
            async execute(args, { signal }) {
              const [query, options] = args as [unknown, { limit?: unknown }?]
              if (typeof query !== 'string') throw new Error('searchTools requires a string query.')
              const limit = options?.limit ?? 8
              if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0) throw new Error('limit must be a positive integer.')
              return rankCandidates(query, await currentMcp(query, false, signal), limit).map(({ binding, description }) =>
                ({ name: binding.name, description: description.split('\n', 1)[0] }))
            },
          }, {
            name: 'describeTool',
            async execute(name, { signal }) {
              if (typeof name !== 'string') throw new Error('describeTool requires a tool name.')
              const candidate = (await currentMcp(name, true, signal)).find(item => item.binding.name === name)
              if (!candidate) return undefined
              const { binding } = candidate
              return { name, description: binding.tool.description ?? '', inputSchema: binding.tool.inputSchema }
            },
          }, {
            name: 'callTool', spread: true,
            async execute(args, { signal }) {
              const [name, input] = args as [unknown, unknown]
              if (typeof name !== 'string') throw new Error('callTool requires a tool name.')
              if (!nestedTools().some(tool => tool.name === name)) await currentMcp(name, true, signal)
              return execute(name, input, signal)
            },
          }],
        })
        const result = await sandbox.execute(args.code, { signal })
        const selected = [...result.output]
        if (result.ok && result.value !== undefined) {
          selected.push({ type: 'text', text: typeof result.value === 'string' ? result.value : JSON.stringify(result.value) })
        }
        const content = resultContent(selected)
        if (!result.ok) content.push({
          type: 'text', text: `Code Mode ${result.error.kind === 'timeout' ? 'timed out' : result.error.kind === 'aborted' ? 'stopped' : 'failed'}: ${result.error.message}`,
        })
        return { content, isError: !result.ok, ...(!result.ok && result.error.kind === 'aborted' && { errorCode: 'interrupted' }) }
      } finally {
        try { await sandbox?.close() }
        finally {
          const unused = release
          release = undefined
          unused?.()
        }
      }
    },
  }
}

type ScriptDelegation = { kind: 'codemode-delegation'; tasks: unknown[] }
function isScriptDelegation(value: unknown): value is ScriptDelegation {
  return !!value && typeof value === 'object' && 'kind' in value && value.kind === 'codemode-delegation'
    && 'tasks' in value && Array.isArray(value.tasks)
}
