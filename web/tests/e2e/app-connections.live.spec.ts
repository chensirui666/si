import { randomUUID } from 'node:crypto'
import { composioFixture } from '../../../packages/server/test/composio-fixture'
import { expect, test } from './chinese-fixture'
import { readLiveKey } from './live-key'
import { expectMcpDiscovery, mcpTestServer, observeMcpModelRequests, runMcpTask, setupMcpChat } from './mcp-test-utils'

test('真实 DeepSeek 从 SI 发现并调用受控 Gmail MCP 读取工具', async ({ page }) => {
  test.setTimeout(180_000)
  const keyFile = process.env.DEEPSEEK_LIVE_KEY_FILE
  test.skip(!keyFile, '未提供 DEEPSEEK_LIVE_KEY_FILE')
  const fixture = composioFixture()
  const model = observeMcpModelRequests()
  const backend = await mcpTestServer({ appConnections: fixture.options, modelOptions: { fetch: model.fetch } })
  try {
    const observed = await setupMcpChat(page, backend.authUrl, await readLiveKey(keyFile!))
    const headers = { origin: backend.url }
    const key = await page.request.put(backend.url + '/api/settings/composio', {
      headers, data: { apiKey: 'fixture-key' },
    })
    expect(key.ok()).toBe(true)
    const connect = await page.request.post(backend.url + '/api/app-connections/gmail/connect', {
      headers, data: { attemptId: randomUUID() },
    })
    expect(connect.ok()).toBe(true)
    fixture.links[0]!.active = true
    await expect.poll(async () => {
      const response = await page.request.get(backend.url + '/api/app-connections')
      return (await response.json()).apps.find((app: { id: string }) => app.id === 'gmail')?.status
    }).toBe('enabled')
    const name = 'mcp__Gmail__GMAIL_FETCH_EMAILS'
    const reply = await runMcpTask(page, observed,
      '查询 Gmail 中主题为 SI-CONTROLLED-READ 的合成测试邮件。请先用 tool_search 搜索 GMAIL_FETCH_EMAILS，再只用 Gmail 的查询工具读取。收到回执后原样转述其中的账号标识。', name)
    expectMcpDiscovery(model.requests, reply, name)
    expect(reply.resultText).toContain(fixture.links[0]!.id)
    expect(reply.answerText).toContain(fixture.links[0]!.id)
    expect(fixture.requests.filter(request => request.method === 'tools/call').map(request => request.tool)).toEqual(['GMAIL_FETCH_EMAILS'])
  } finally {
    await backend.close()
  }
})
