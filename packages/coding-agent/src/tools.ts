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

const readParameters = Type.Object({
  path: Type.String({ description: '要读取的本地文件路径' }),
  offset: Type.Optional(Type.Number({ description: '读取文本时的起始行号，从 1 开始' })),
  column: Type.Optional(Type.Number({ description: '读取文本时起始行内的 UTF-8 字节列，从 1 开始；续读长行时用返回的值' })),
  limit: Type.Optional(Type.Number({ description: '读取文本时的最大行数' })),
})

const bashParameters = Type.Object({
  command: Type.String({ description: '要运行的 Bash 命令' }),
  timeout: Type.Optional(Type.Number({ description: '正数秒数。省略时前台默认 240 秒，后台无时限' })),
  background: Type.Optional(Type.Boolean({ description: '设为 true 时启动后台任务，返回任务编号' })),
})

const processParameters = Type.Object({
  action: Type.Union([Type.Literal('list'), Type.Literal('status'), Type.Literal('log'), Type.Literal('stop')], {
    description: '列出任务、查询状态、读取最近日志或停止任务',
  }),
  jobId: Type.Optional(Type.String({ description: 'Bash 启动时返回的任务编号。除 list 外必填' })),
})

const editParameters = Type.Object({
  path: Type.String({ description: 'Path to the text file to edit.' }),
  edits: Type.Array(Type.Object({
    oldText: Type.String({ description: 'Match exact text in the original file. If no match is found, ignore trailing spaces and tabs. Matches must not overlap.' }),
    newText: Type.String({ description: 'Replacement text.' }),
    replaceAll: Type.Optional(Type.Boolean({ description: 'Replace all non-overlapping exact matches from left to right, including matches within words.' })),
  }), { description: 'One or more replacements, all matched against the original file.' }),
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
  path: Type.String({ description: 'Path to the text file to create or overwrite.' }),
  content: Type.String({ description: 'Complete replacement text. An empty string is allowed.' }),
})

const findParameters = Type.Object({
  pattern: Type.String({ description: "文件名或路径通配规则，例如 '*.txt' 或 'src/**/*.ts'" }),
  path: Type.Optional(Type.String({ description: '搜索目录，默认当前工作区目录' })),
  limit: Type.Optional(Type.Number({ description: '结果条数上限，默认 1000' })),
})

const lsParameters = Type.Object({
  path: Type.Optional(Type.String({ description: '要列出的目录，默认当前工作区目录' })),
  limit: Type.Optional(Type.Number({ description: '条目上限，默认 500' })),
})

const grepParameters = Type.Object({
  pattern: Type.String({ description: '要查找的正则表达式或字面文本' }),
  path: Type.Optional(Type.String({ description: '搜索文件或目录，默认当前工作区目录' })),
  glob: Type.Optional(Type.String({ description: "文件筛选规则，例如 '*.txt'" })),
  ignoreCase: Type.Optional(Type.Boolean({ description: '忽略大小写，默认 false' })),
  literal: Type.Optional(Type.Boolean({ description: '按字面文本匹配，默认 false' })),
  context: Type.Optional(Type.Number({ description: '每条命中前后各显示的行数，默认 0' })),
  limit: Type.Optional(Type.Number({ description: '命中行数上限，默认 100' })),
})

const webSearchParameters = Type.Object({
  query: Type.String({ description: '要搜索的网页关键词或问题' }),
  limit: Type.Optional(Type.Number({ description: '结果条数上限，默认 5' })),
})

const webFetchParameters = Type.Object({
  urls: Type.Array(Type.String(), { description: '要获取正文的公网 HTTP(S) 网址，一次可提供 1 到 5 个' }),
  char_limit: Type.Optional(Type.Number({ description: '每页正文字符预算，默认 15000，允许 2000 到 500000' })),
})

const declarations = {
  read: { name: 'read', description: '读取本地 UTF-8 文本或 PNG、JPEG、WebP 图片。文本可按行读取，图片超出发送大小时尝试等比缩小。', parameters: readParameters },
  bash: { name: 'bash', description: '在工作目录运行 Bash 命令。前台默认限时 240 秒，显式后台运行时返回任务编号。', parameters: bashParameters },
  process: { name: 'process', description: '列出当前会话的后台 Bash 任务，按编号查状态、读最近日志或停止任务。', parameters: processParameters },
  edit: { name: 'edit', description: 'Replace matching text in a file. Use read first and again if the file changes. Each edit must match once unless replaceAll is true.', parameters: editParameters },
  write: { name: 'write', description: 'Create or fully overwrite a text file. Use read before overwriting an existing file and again if it changes.', parameters: writeParameters },
  find: { name: 'find', description: '按通配规则查找文件或目录，返回相对于搜索目录的路径。', parameters: findParameters },
  grep: { name: 'grep', description: '在文件中搜索文本，返回文件路径、行号、命中文本及可选的上下文。', parameters: grepParameters },
  ls: { name: 'ls', description: '列出目录的直接子项，包括隐藏项。目录名以 / 结尾。', parameters: lsParameters },
  web_search: { name: 'web_search', description: '搜索网页并返回标题、链接和相关片段。', parameters: webSearchParameters },
  web_fetch: { name: 'web_fetch', description: '获取指定网页的正文。', parameters: webFetchParameters },
} satisfies Record<string, Tool>

export type CodingTool = ExecutableTool & {
  promptSnippet?: string
  planVersion?: CodingTool
  preserveFailure?: true
  mcpBinding?: McpToolBinding
  withReadAccess?: (check: ReadAccessCheck) => CodingTool
  withEditPreview?: (canRead: EditPreviewPermission) => CodingTool
}

export function protectMemoryRead(tool: CodingTool, cwd: string, store: MemoryStore, access: () => { enabled: boolean; project?: MemoryProject }): CodingTool {
  const check: ReadAccessCheck = async (target, actual, signal) => {
    signal.throwIfAborted()
    if (store.isManagedPath(target) || store.isManagedPath(actual)) {
      const { enabled, project } = access()
      if (!enabled) throw Object.assign(new Error('已关闭长期记忆，无法读取记忆文件。'), { code: 'permission_denied' })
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
  bash: '在当前工作目录执行 Bash 命令，默认前台限时 240 秒。传入 background: true 可在后台运行。',
  process: '列出当前会话的后台 Bash 任务，按编号查状态、读日志或停止。',
  edit: 'Use read first, then make one or more non-overlapping text replacements.',
  grep: '搜索文件内容，返回文件路径、行号、命中文本及可选的上下文。长行返回命中附近的片段和可直接交给 read 的参数。',
  web_search: '搜索网页，返回标题、链接和相关片段。',
  web_fetch: '获取指定公网网页的正文。',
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
    ...(fileKind && { orderedRegistration: true }),
    async execute(args, { signal, recordDetails, nestedToolCallId, registerExecution, startExecution }) {
      try {
        signal.throwIfAborted()
        if (!Check(declaration.parameters, args)) throw new Error(`${declaration.name} 工具参数不符合声明`)
        return await execute(args, { cwd, signal, recordDetails, registerExecution, startExecution,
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

export function createTools(runtime: ToolRuntime, web: WebTools, cwd: string, sessionId?: string, toolResultsRoot?: string, fileVersions?: FileVersions): CodingTool[] {
  const local = createLocalTools(runtime, sessionId, toolResultsRoot, fileVersions)
  const bindRead = (checkReadAccess?: ReadAccessCheck) =>
    executable(declarations.read, (args, context) => local.read(args, { ...context, checkReadAccess }), cwd, 'read')
  const bindEdit = (canReadEditPreview?: EditPreviewPermission): CodingTool => ({
    ...executable(declarations.edit, (args, context) => local.edit(args, { ...context, canReadEditPreview }), cwd, 'modified'),
    prepareArguments: prepareEditArguments,
  })
  const retainOutput = toolResultsRoot !== undefined
  const planBash = executable({ ...declarations.bash, description: planBashDescription }, async ({ command, timeout }, { cwd, signal, recordOutputFile }) => {
    const args = planGitArgs(command)
    if (!args) throw new Error(planBashDescription)
    if (timeout !== undefined && (!Number.isFinite(timeout) || timeout <= 0)) throw new Error('timeout 必须是正数')
    return runtime.gitReadOnly(args, cwd, signal, timeout, sessionId, recordOutputFile)
  }, cwd, undefined, retainOutput)
  planBash.promptSnippet = planBashDescription
  return [
    { ...bindRead(), withReadAccess: bindRead },
    { ...executable(declarations.bash, local.bash, cwd, undefined, retainOutput), planVersion: planBash },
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
