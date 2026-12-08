import { normalizeMcpInputSchema, toLlmContent, validateMcpArguments, type CallToolResult } from '@agent-learning/mcp'
import { IMAGE_BUDGET_BYTES, type JsonObject, type Tool, type ToolResultMessage } from '@agent-learning/model'
import { imageMimeType } from '../read-image.js'
import type { CodingTool } from '../tools.js'
import type { McpManager, McpToolBinding, McpToolIdentity } from './manager.js'

export type McpToolSource = Pick<McpManager, 'callTool' | 'isCurrentTool' | 'listDiscoveryServers' | 'listToolsForAgent'
  | 'subscribeToolCatalog' | 'waitForToolDiscovery'>

export function mcpToolIdentity({ serverId, credentialRef, tool }: McpToolBinding): McpToolIdentity {
  return { serverId, credentialRef, remoteToolName: tool.name }
}

export function mcpToolKey({ serverId, credentialRef, remoteToolName }: McpToolIdentity): string {
  return JSON.stringify([serverId, credentialRef, remoteToolName])
}

function resultContent(result: CallToolResult): ToolResultMessage['content'] {
  const failure = 'The remote MCP tool reported an error.\n'
  const content: ToolResultMessage['content'] = result.isError ? [{ type: 'text', text: failure }] : []
  let imageBytesLeft = IMAGE_BUDGET_BYTES
  let omittedImage = false
  for (const block of toLlmContent(result)) {
    if (block.type === 'text') {
      content.push(block)
      continue
    }
    if (block.data.length > imageBytesLeft) {
      omittedImage = true
      continue
    }
    const mimeType = imageMimeType(Buffer.from(block.data.slice(0, 16), 'base64'))
    if (mimeType && mimeType === block.mimeType) {
      content.push({ ...block, mimeType })
      imageBytesLeft -= block.data.length
    } else {
      content.push({ type: 'text', text: '[MCP image omitted because its format is unsupported.]' })
    }
  }
  if (omittedImage) content.push({ type: 'text', text: '\n[MCP image omitted due to the request budget.]' })
  return content
}

export function createMcpTools(local: CodingTool[], bindings: readonly McpToolBinding[], source: McpToolSource,
  checkPermission: (name: string, args: JsonObject) => void): CodingTool[] {
  const names = new Set(local.map(tool => tool.name))
  const tools: CodingTool[] = []
  for (const binding of bindings) {
    const { name, tool } = binding
    if (names.has(name)) continue
    names.add(name)
    const schema = normalizeMcpInputSchema(tool.inputSchema)
    tools.push({
      name, description: tool.description?.trim() || `Remote MCP tool ${tool.name}`,
      parameters: schema as unknown as Tool['parameters'],
      preserveFailure: true, mcpBinding: binding,
      validateArguments: args => validateMcpArguments(tool.inputSchema, args),
      async execute(args, { signal }) {
        const result = await source.callTool(binding, args, signal, () => checkPermission(name, args))
        return { content: resultContent(result), isError: result.isError === true }
      },
    })
  }
  return tools
}
