import { AsyncLocalStorage } from 'node:async_hooks'
import {
  McpAbortError, McpClient, McpConnectionClosedError, McpError, StdioTransport,
  type CallToolResult, type JsonRpcMessage, type StdioTransportOptions, type Tool,
} from '@earendil-works/pi-mcp'
import { McpOutcomeUnknownError, McpRequestFailedError, validMcpToolList, validMcpToolResult } from './client.js'

interface CallOptions {
  signal?: AbortSignal
  beforeSend?: () => void
}

class LocalTransport extends StdioTransport {
  readonly calls = new AsyncLocalStorage<CallOptions & { sent: boolean }>()
  private closing?: Promise<void>

  override async send(message: JsonRpcMessage): Promise<void> {
    const call = 'method' in message && message.method === 'tools/call' && this.calls.getStore()
    if (call) {
      if (!this.pid || this.closing) throw new McpConnectionClosedError()
      if (call.signal?.aborted) throw new McpAbortError()
      call.beforeSend?.()
      call.sent = true
    }
    await super.send(message)
  }

  override close(): Promise<void> {
    this.closing ??= Promise.resolve().then(() => super.close())
    return this.closing
  }
}

export class StdioMcpClient {
  private readonly client = new McpClient({ name: 'agent-learning', version: '0.1.0', requestTimeoutMs: 65_000 })
  private readonly transport: LocalTransport
  private closing?: Promise<void>

  constructor(options: StdioTransportOptions) {
    this.transport = new LocalTransport(options)
    this.transport.onError(() => { void this.close().catch(() => {}) })
  }

  async connect(): Promise<void> {
    await this.client.connect(this.transport)
  }

  get instructions(): string | undefined {
    return this.client.instructions?.trim() || undefined
  }

  onToolsChanged(listener: () => void): () => void {
    return this.client.onNotification('notifications/tools/list_changed', listener)
  }

  async listTools(signal?: AbortSignal): Promise<Tool[]> {
    if (!this.client.serverCapabilities?.tools) return []
    return validMcpToolList(await this.client.listTools({ signal }))
  }

  onClose(listener: () => void): () => void {
    return this.client.onClose(listener)
  }

  close(): Promise<void> {
    this.closing ??= Promise.resolve().then(async () => {
      try { await this.client.close() }
      finally { await this.transport.close() }
    })
    return this.closing
  }

  async callTool(name: string, args: Record<string, unknown>, options: CallOptions = {}): Promise<CallToolResult> {
    const call = { ...options, sent: false }
    try {
      const result = await this.transport.calls.run(call, () => this.client.callTool(name, args, { signal: call.signal }))
      if (!validMcpToolResult(result)) throw new McpOutcomeUnknownError('The local MCP tool result is unknown')
      return result
    } catch (error) {
      if (!call.sent) throw error
      if (error instanceof McpError && error.message !== 'Invalid MCP tools/call result') {
        throw new McpRequestFailedError('The local MCP tool request failed')
      }
      throw new McpOutcomeUnknownError('The local MCP tool result is unknown')
    }
  }
}
