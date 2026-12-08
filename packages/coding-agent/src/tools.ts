import { Type, type Static, type TSchema } from 'typebox'
import { Check } from 'typebox/value'
import type { ExecutableTool } from '@agent-learning/agent'
import type { JsonObject, Tool, ToolResultMessage } from '@agent-learning/model'
import { realpath } from 'node:fs/promises'
import { createLocalTools, pathFrom, type EditPreviewPermission, type LocalToolContext } from './local-tools.js'
import { markBashCapture, type ToolRuntime } from './tool-runtime.js'
import type { MemoryProject, MemoryStore } from './memory-store.js'
import type { McpToolBinding } from './mcp/manager.js'
import type { WebTools } from './web-tools.js'
import { planBashDescription, planGitArgs } from './plan-mode.js'

const readParameters = Type.Object({
  path: Type.String({ description: 'Local file path.' }),
  offset: Type.Optional(Type.Number({ description: 'Starting line, numbered from 1.' })),
  column: Type.Optional(Type.Number({ description: 'Starting UTF-8 byte column, numbered from 1. Use the returned value to resume a long line.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum lines to read.' })),
})

const bashParameters = Type.Object({
  command: Type.String({ description: 'Bash command.' }),
  timeout: Type.Optional(Type.Number({ description: 'Positive seconds. Default is 240 in the foreground and unlimited in the background.' })),
  background: Type.Optional(Type.Boolean({ description: 'Set true to start a background job and return its ID.' })),
})

const processParameters = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('status'), Type.Literal('log'), Type.Literal('stop')], {
    description: 'List jobs, check status, read recent logs, or stop a job.',
  }),
  jobId: Type.Optional(Type.String({ description: 'Job ID returned by Bash. Required except for list.' })),
})

const editParameters = Type.Object({
  path: Type.String({ description: 'Text file path.' }),
  edits: Type.Array(Type.Object({
    oldText: Type.String({ description: 'Match the original file exactly and uniquely by default. Fallback ignores trailing spaces and tabs. Ranges must not overlap.' }),
    newText: Type.String({ description: 'Replacement text.' }),
    replaceAll: Type.Optional(Type.Boolean({ description: 'Set true to replace all exact, non-overlapping matches, including inside words.' })),
  }), { description: 'One or more edits against the same original file.' }),
}, { additionalProperties: false })

function prepareEditArguments(args: JsonObject): JsonObject {
  if (Object.hasOwn(args, 'replaceAll')) {
    throw new Error('edit 的 replaceAll 必须放在单条编辑中。请使用 edits[].replaceAll。')
  }
  const { edits, oldText, newText, ...rest } = args
  const hasOldText = Object.hasOwn(args, 'oldText')
  const hasNewText = Object.hasOwn(args, 'newText')
  if (!Object.hasOwn(args, 'edits')) {
    return hasOldText && hasNewText ? { ...rest, edits: [{ oldText, newText }] } : args
  }
  if (hasOldText || hasNewText) {
    throw new Error('edit 参数冲突。请使用 edits 数组，移除顶层的 oldText 和 newText。')
  }
  if (typeof edits === 'string') {
    let decoded: JsonObject[string]
    try { decoded = JSON.parse(edits) }
    catch { return args }
    return Array.isArray(decoded) ? { ...args, edits: decoded } : args
  }
  if (edits && typeof edits === 'object' && !Array.isArray(edits)
    && Object.hasOwn(edits, 'oldText') && Object.hasOwn(edits, 'newText')) return { ...args, edits: [edits] }
  return args
}

const writeParameters = Type.Object({
  path: Type.String({ description: 'Text file path to create or overwrite.' }),
  content: Type.String({ description: 'Text to write. An empty string is allowed.' }),
})

const findParameters = Type.Object({
  pattern: Type.String({ description: "Filename or path glob, e.g. '*.txt' or 'src/**/*.ts'" }),
  path: Type.Optional(Type.String({ description: 'Search directory. Defaults to the workspace.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum results. Defaults to 1000.' })),
})

const lsParameters = Type.Object({
  path: Type.Optional(Type.String({ description: 'Directory to list. Defaults to the workspace.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum entries. Defaults to 500.' })),
})

const grepParameters = Type.Object({
  pattern: Type.String({ description: 'Regular expression or literal text.' }),
  path: Type.Optional(Type.String({ description: 'File or directory to search. Defaults to the workspace.' })),
  glob: Type.Optional(Type.String({ description: "File filter glob, e.g. '*.txt'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: 'Ignore case. Defaults to false.' })),
  literal: Type.Optional(Type.Boolean({ description: 'Match literal text. Defaults to false.' })),
  context: Type.Optional(Type.Number({ description: 'Context lines before and after each match. Defaults to 0.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum matching lines. Defaults to 100.' })),
})

const webSearchParameters = Type.Object({
  query: Type.String({ description: 'Web search query.' }),
  limit: Type.Optional(Type.Number({ description: 'Maximum results. Defaults to 5.' })),
})

const webFetchParameters = Type.Object({
  urls: Type.Array(Type.String(), { description: 'One to five public HTTP(S) URLs.' }),
  char_limit: Type.Optional(Type.Number({ description: 'Characters per page. Defaults to 15000, range 2000 to 500000.' })),
})

const declarations = {
  read: { name: 'read', description: 'Read local UTF-8 text or PNG, JPEG, or WebP images. Text supports pagination. Large images may be resized.', parameters: readParameters },
  bash: { name: 'bash', description: 'Run Bash in the workspace. Foreground commands default to 240 seconds. Background jobs return an ID.', parameters: bashParameters },
  process: { name: 'process', description: 'List this session’s background jobs, check status, read logs, or stop a job.', parameters: processParameters },
  edit: { name: 'edit', description: 'Replace text in one file. Each edit must match once unless replaceAll is true.', parameters: editParameters },
  write: { name: 'write', description: 'Create or overwrite a text file.', parameters: writeParameters },
  find: { name: 'find', description: 'Find files and directories by glob. Return relative paths.', parameters: findParameters },
  grep: { name: 'grep', description: 'Search files and return paths, line numbers, and optional context.', parameters: grepParameters },
  ls: { name: 'ls', description: 'List direct children, including hidden entries. Directory names end in /.', parameters: lsParameters },
  web_search: { name: 'web_search', description: 'Search the web for titles, links, and snippets.', parameters: webSearchParameters },
  web_fetch: { name: 'web_fetch', description: 'Fetch the main text of public web pages.', parameters: webFetchParameters },
} satisfies Record<string, Tool>

export type CodingTool = ExecutableTool & {
  promptSnippet?: string
  executeInPlan?: CodingTool['execute']
  preserveFailure?: true
  mcpBinding?: McpToolBinding
  withEditPreview?: (canRead: EditPreviewPermission) => CodingTool
}

export function protectMemoryRead(tool: CodingTool, cwd: string, store: MemoryStore, access: () => { enabled: boolean; project?: MemoryProject }): CodingTool {
  return { ...tool, async execute(args, context) {
    if (!Check(readParameters, args)) return tool.execute(args, context)
    const target = pathFrom(cwd, args.path)
    const actual = await realpath(target).catch(() => target)
    context.signal.throwIfAborted()
    if (store.isManagedPath(target) || store.isManagedPath(actual)) {
      const { enabled, project } = access()
      if (!enabled) throw Object.assign(new Error('已关闭长期记忆，无法读取记忆文件。'), { code: 'permission_denied' })
      await store.validateRead(project, actual)
      context.signal.throwIfAborted()
    }
    return tool.execute(actual === target ? args : { ...args, path: actual }, context)
  } }
}

const promptSnippets: Record<string, string> = {
  bash: 'Run Bash. Set background: true for a background job.',
  process: 'Manage this session’s background Bash jobs.',
  edit: 'Apply exact, non-overlapping edits to one file.',
  grep: 'Search files. Long lines return a nearby excerpt and arguments for read.',
  web_search: 'Search the web for titles, links, and snippets.',
  web_fetch: 'Fetch public web page text.',
}

export const defaultTools: Tool[] = Object.values(declarations)

export type ReadParams = Static<typeof readParameters>
export type BashParams = Static<typeof bashParameters>
export type ProcessParams = Static<typeof processParameters>
export type EditParams = Static<typeof editParameters>
export type WriteParams = Static<typeof writeParameters>
export type FindParams = Static<typeof findParameters>
export type LsParams = Static<typeof lsParameters>
export type GrepParams = Static<typeof grepParameters>
export type WebSearchParams = Static<typeof webSearchParameters>
export type WebFetchParams = Static<typeof webFetchParameters>

function executable<Schema extends TSchema>(
  declaration: Tool<Schema>,
  execute: (params: Static<Schema>, context: LocalToolContext & { recordDetails: (details: unknown) => void }) => Promise<string | ToolResultMessage['content']>,
  cwd: string,
  fileKind?: 'read' | 'modified',
  retainOutput = false,
): CodingTool {
  return {
    ...declaration,
    promptSnippet: promptSnippets[declaration.name],
    async execute(args, { signal, recordDetails, nestedToolCallId }) {
      try {
        signal.throwIfAborted()
        if (!Check(declaration.parameters, args)) throw new Error(`${declaration.name} 工具参数不符合声明`)
        return await execute(args, { cwd, signal, recordDetails,
          ...(fileKind && { recordFileOperation: path => recordDetails({ kind: fileKind, path }) }),
          ...(retainOutput && { recordOutputFile: {
            nested: nestedToolCallId !== undefined,
            record: capture => recordDetails(markBashCapture(capture)),
          } }),
        })
      } catch (error) {
        if (signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason))) {
          throw Object.assign(new Error(error instanceof Error ? error.message : '任务已取消', { cause: error }), { code: 'interrupted' })
        }
        throw error
      }
    },
  }
}

export function createTools(runtime: ToolRuntime, web: WebTools, cwd: string, sessionId?: string, toolResultsRoot?: string): CodingTool[] {
  const local = createLocalTools(runtime, sessionId, toolResultsRoot)
  const bindEdit = (canReadEditPreview?: EditPreviewPermission): CodingTool => ({
    ...executable(declarations.edit, (args, context) => local.edit(args, { ...context, canReadEditPreview }), cwd, 'modified'),
    prepareArguments: prepareEditArguments,
  })
  const retainOutput = toolResultsRoot !== undefined
  const planBash = executable(declarations.bash, async ({ command, timeout }, { cwd, signal, recordOutputFile }) => {
    const args = planGitArgs(command)
    if (!args) throw new Error(planBashDescription)
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout 必须是正数')
    return runtime.gitReadOnly(args, cwd, signal, timeout, sessionId, recordOutputFile)
  }, cwd, undefined, retainOutput)
  return [
    executable(declarations.read, local.read, cwd, 'read'),
    { ...executable(declarations.bash, local.bash, cwd, undefined, retainOutput), executeInPlan: planBash.execute },
    executable(declarations.process, local.process, cwd),
    { ...bindEdit(), withEditPreview: bindEdit },
    executable(declarations.write, local.write, cwd, 'modified'),
    executable(declarations.find, local.find, cwd),
    executable(declarations.grep, local.grep, cwd),
    executable(declarations.ls, local.ls, cwd),
    executable(declarations.web_search, web.web_search, cwd),
    executable(declarations.web_fetch, web.web_fetch, cwd),
  ]
}
