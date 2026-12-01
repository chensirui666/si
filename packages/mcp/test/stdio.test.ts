import { describe, expect, it } from 'vitest'
import { StdioMcpClient } from '../src/index.js'

const script = `
const { createInterface } = require('node:readline')
const lines = createInterface({ input: process.stdin })
lines.on('line', line => {
  const { id, method, params } = JSON.parse(line)
  if (id === undefined) return
  const tool = name => ({ name, inputSchema: { type: 'object' } })
  if (method === 'tools/call' && params.name === 'exit') process.exit()
  const result = method === 'initialize'
    ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }
    : method === 'tools/list' ? params?.cursor ? { tools: [tool('exit')] } : { tools: [tool('echo')], nextCursor: 'next' }
    : { content: [{ type: 'text', text: params.arguments.text }] }
  console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
})
`

describe('local MCP client', () => {
  it('follows all tool pages, checks before sending, and does not replay a lost call', async () => {
    const client = new StdioMcpClient({ command: process.execPath, args: ['-e', script] })
    try {
      await client.connect()
      expect((await client.listTools()).map(tool => tool.name)).toEqual(['echo', 'exit'])
      await expect(client.callTool('exit', {}, { beforeSend: () => { throw new Error('permission changed') } }))
        .rejects.toThrow('permission changed')
      await expect(client.callTool('echo', { text: 'ok' })).resolves.toMatchObject({ content: [{ text: 'ok' }] })
      await expect(client.callTool('exit', {})).rejects.toMatchObject({ name: 'McpOutcomeUnknownError' })
    } finally {
      await client.close()
    }
  })
})
