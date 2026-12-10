import { Type, type Static, type TSchema } from 'typebox'
import { Check } from 'typebox/value'
import type { ExecutableTool } from '@agent-learning/agent'
import type { JsonObject, Tool, ToolResultMessage } from '@agent-learning/model'
import { realpath } from 'node:fs/promises'
import { createLocalTools, pathFrom, type EditPreviewPermission, type FileVersions, type LocalToolContext, type ReadAccessCheck } from './local-tools.js'
import { markBashCapture, type ToolRuntime } from './tool-runtime.js'
import type { MemoryProject, MemoryStore } from './memory-store.js'
import type { McpToolBinding } from './mcp/manager.js'
import type { WebTools } from './web-tools.js'
import { planBashDescription, planGitArgs } from './plan-mode.js'
import { presentDeclaration, presentFiles } from './present-tool.js'

const readParameters = Type.Object({
  path: Type.String({ description: 'Local file path' }),
  offset: Type.Optional(Type.Number({ description: 'Starting line for text, 1-based' })),
  column: Type.Optional(Type.Number({ description: 'Starting UTF-8 byte column, 1-based. Use the returned column to continue a long line.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum text lines' })),
})

const bashParameters = Type.Object({
  command: Type.String({ description: 'Bash command to run' }),
  timeout: Type.Optional(Type.Number({ description: 'Positive timeout in seconds. Defaults to 240 in foreground and unlimited in background.' })),
  background: Type.Optional(Type.Boolean({ description: 'Set true to start a background job and return its ID.' })),
})

const processParameters = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('status'), Type.Literal('log'), Type.Literal('stop')], {
    description: 'List jobs, check status, read recent logs, or stop a job.',
  }),
  jobId: Type.Optional(Type.String({ description: 'Bash job ID. Required except for list.' })),
})

const editParameters = Type.Object({
  path: Type.String({ description: 'Text file to edit' }),
  edits: Type.Array(Type.Object({
    oldText: Type.String({ description: 'Match once in the original file by default. If no exact match exists, retry ignoring trailing spaces and tabs. Ranges must not overlap.' }),
    newText: Type.String({ description: 'Replacement text' }),
    replaceAll: Type.Optional(Type.Boolean({ description: 'Replace all non-overlapping exact matches from left to right, including matches within words.' })),
  }), { description: 'One or more replacements matched against the same original file.' }),
}, { additionalProperties: false })

function prepareEditArguments(args: JsonObject): JsonObject {
  if (Object.hasOwn(args, 'replaceAll')) {
    throw new Error('Put replaceAll on each edit as edits[].replaceAll.')
  }
  const { edits, oldText, newText, ...rest } = args
  const hasOldText = Object.hasOwn(args, 'oldText')
  const hasNewText = Object.hasOwn(args, 'newText')
  if (!Object.hasOwn(args, 'edits')) {
    return hasOldText && hasNewText ? { ...rest, edits: [{ oldText, newText }] } : args
  }
  if (hasOldText || hasNewText) {
    throw new Error('Conflicting edit arguments. Use the edits array and remove top-level oldText and newText.')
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
  path: Type.String({ description: 'Text file to create or overwrite' }),
  content: Type.String({ description: 'Complete replacement text. May be empty.' }),
})

const findParameters = Type.Object({
  pattern: Type.String({ description: "Filename or path glob, e.g. '*.txt' or 'src/**/*.ts'" }),
  path: Type.Optional(Type.String({ description: 'Search directory. Defaults to the workspace.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum results, default 1000' })),
})

const lsParameters = Type.Object({
  path: Type.Optional(Type.String({ description: 'Directory to list. Defaults to the workspace.' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum entries, default 500' })),
})

const grepParameters = Type.Object({
  pattern: Type.String({ description: 'Regular expression or literal text to find' }),
  path: Type.Optional(Type.String({ description: 'File or directory to search. Defaults to the workspace.' })),
  glob: Type.Optional(Type.String({ description: "File glob, e.g. '*.txt'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: 'Ignore case, default false' })),
  literal: Type.Optional(Type.Boolean({ description: 'Match literal text, default false' })),
  context: Type.Optional(Type.Number({ description: 'Lines before and after each match, default 0' })),
  limit: Type.Optional(Type.Number({ description: 'Maximum matching lines, default 100' })),
})

const webSearchParameters = Type.Object({
  query: Type.String({ description: 'Web search keywords or question' }),
  limit: Type.Optional(Type.Number({ description: 'Maximum results, default 5' })),
})

const webFetchParameters = Type.Object({
  urls: Type.Array(Type.String(), { description: 'One to five public HTTP(S) URLs to fetch.' }),
  char_limit: Type.Optional(Type.Number({ description: 'Characters per page, default 15000, range 2000 to 500000' })),
})

const declarations = {
  read: { name: 'read', description: 'Read local UTF-8 text by line or load PNG, JPEG, or WebP images. Downscale oversized images when possible.', parameters: readParameters },
  bash: { name: 'bash', description: 'Run Bash in the working directory. Foreground calls default to 240 seconds. Background calls return a job ID.', parameters: bashParameters },
  process: { name: 'process', description: 'List background Bash jobs in this session, check status, read recent logs, or stop a job by ID.', parameters: processParameters },
  edit: { name: 'edit', description: 'Replace text in one file. Use read first and again if it changes. Each edit must match once unless replaceAll is true, which replaces every non-overlapping exact match.', parameters: editParameters },
  write: { name: 'write', description: 'Create or fully overwrite a text file. Use read before overwriting an existing file and again if it changes.', parameters: writeParameters },
  find: { name: 'find', description: 'Find files or directories by glob. Paths are relative to the search directory.', parameters: findParameters },
  grep: { name: 'grep', description: 'Search file contents. Return paths, line numbers, matching text, and optional context.', parameters: grepParameters },
  ls: { name: 'ls', description: 'List direct directory entries, including hidden ones. Directories end in /.', parameters: lsParameters },
  web_search: { name: 'web_search', description: 'Search the web for titles, links, and relevant snippets.', parameters: webSearchParameters },
  web_fetch: { name: 'web_fetch', description: 'Fetch the text of a web page.', parameters: webFetchParameters },
  present: presentDeclaration,
} satisfies Record<string, Tool>

export type CodingTool = ExecutableTool & {
  promptSnippet?: string
  executeInPlan?: CodingTool['execute']
  preserveFailure?: true
  mcpBinding?: McpToolBinding
  withReadAccess?: (check: ReadAccessCheck) => CodingTool
  withEditPreview?: (canRead: EditPreviewPermission) => CodingTool
  withPresentProtection?: (directory: string) => CodingTool
}

export function protectMemoryRead(tool: CodingTool, cwd: string, store: MemoryStore, access: () => { enabled: boolean; project?: MemoryProject }): CodingTool {
  const check: ReadAccessCheck = async (target, actual, signal) => {
    signal.throwIfAborted()
    if (store.isManagedPath(target) || store.isManagedPath(actual)) {
      const { enabled, project } = access()
      if (!enabled) throw Object.assign(new Error('Long-term memory is off. Memory files are unavailable.'), { code: 'permission_denied' })
      await store.validateRead(project, actual)
      signal.throwIfAborted()
    }
  }
  if (tool.withReadAccess) return tool.withReadAccess(check)
  return { ...tool, async execute(args, context) {
    if (!Check(readParameters, args)) return tool.execute(args, context)
    const target = pathFrom(cwd, args.path)
    const actual = await realpath(target).catch(() => target)
    await check(target, actual, context.signal)
    return tool.execute(actual === target ? args : { ...args, path: actual }, context)
  } }
}

const promptSnippets: Record<string, string> = {
  bash: 'Run Bash in the working directory. Foreground timeout defaults to 240 seconds. Use background: true to run a job.',
  process: 'List, inspect, or stop background Bash jobs in this session.',
  edit: 'Use read first, then make one or more non-overlapping text replacements.',
  grep: 'Search file contents. Long matches include a nearby excerpt and arguments for read.',
  web_search: 'Search the web for titles, links, and relevant snippets.',
  web_fetch: 'Fetch text from a public web page.',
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
  execute: (params: Static<Schema>, context: LocalToolContext & { recordDetails: (details: unknown) => void; nestedToolCallId?: string }) => Promise<string | ToolResultMessage['content']>,
  cwd: string,
  fileKind?: 'read' | 'modified',
  retainOutput = false,
): CodingTool {
  return {
    ...declaration,
    promptSnippet: promptSnippets[declaration.name],
    ...(fileKind && { orderedRegistration: true }),
    async execute(args, { signal, recordDetails, nestedToolCallId, registerExecution, startExecution }) {
      try {
        signal.throwIfAborted()
        if (!Check(declaration.parameters, args)) throw new Error(`${declaration.name} arguments do not match the schema`)
        return await execute(args, { cwd, signal, recordDetails, nestedToolCallId, registerExecution, startExecution,
          ...(fileKind && { recordFileOperation: path => recordDetails({ kind: fileKind, path }) }),
          ...(fileKind === 'modified' && nestedToolCallId === undefined && {
            recordFileChange: (fileChange, actualPath) => recordDetails({ fileChange, actualPath }),
          }),
          ...(retainOutput && { recordOutputFile: {
            nested: nestedToolCallId !== undefined,
            record: capture => recordDetails(markBashCapture(capture)),
          } }),
        })
      } catch (error) {
        if (signal.aborted && (error === signal.reason || (error instanceof Error && error.name === 'AbortError' && error.cause === signal.reason))) {
          throw Object.assign(new Error(error instanceof Error ? error.message : 'Task cancelled', { cause: error }), { code: 'interrupted' })
        }
        throw error
      }
    },
  }
}

export function createTools(runtime: ToolRuntime, web: WebTools, cwd: string, sessionId?: string, toolResultsRoot?: string,
  fileVersions?: FileVersions, protectedPaths: readonly string[] = []): CodingTool[] {
  const local = createLocalTools(runtime, sessionId, toolResultsRoot, fileVersions)
  const bindRead = (checkReadAccess?: ReadAccessCheck) =>
    executable(declarations.read, (args, context) => local.read(args, { ...context, checkReadAccess }), cwd, 'read')
  const bindEdit = (canReadEditPreview?: EditPreviewPermission): CodingTool => ({
    ...executable(declarations.edit, (args, context) => local.edit(args, { ...context, canReadEditPreview }), cwd, 'modified'),
    prepareArguments: prepareEditArguments,
  })
  const bindPresent = (paths: readonly string[]): CodingTool => ({
    ...executable(declarations.present, (args, context) => presentFiles(args, context, paths), cwd),
    withPresentProtection: directory => bindPresent([...paths, directory]),
  })
  const retainOutput = toolResultsRoot !== undefined
  const planBash = executable(declarations.bash, async ({ command, timeout }, { cwd, signal, recordOutputFile }) => {
    const args = planGitArgs(command)
    if (!args) throw new Error(planBashDescription)
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout must be positive')
    return runtime.gitReadOnly(args, cwd, signal, timeout, sessionId, recordOutputFile)
  }, cwd, undefined, retainOutput)
  return [
    { ...bindRead(), withReadAccess: bindRead },
    { ...executable(declarations.bash, local.bash, cwd, undefined, retainOutput), executeInPlan: planBash.execute },
    executable(declarations.process, local.process, cwd),
    { ...bindEdit(), withEditPreview: bindEdit },
    executable(declarations.write, local.write, cwd, 'modified'),
    executable(declarations.find, local.find, cwd),
    executable(declarations.grep, local.grep, cwd),
    executable(declarations.ls, local.ls, cwd),
    executable(declarations.web_search, web.web_search, cwd),
    executable(declarations.web_fetch, web.web_fetch, cwd),
    bindPresent(protectedPaths),
  ]
}
