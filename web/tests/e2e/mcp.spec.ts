import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import { expect, test } from './chinese-fixture'
import { authorize } from './test-utils'
import { declaredToolNames, expectMcpDiscovery, mcpTestServer, mcpService, mcpTools, observeMcpModelRequests, openMcpSettings, openPluginCatalog, registerMcpServer, returnToChat, runMcpTask, setupMcpChat, type McpModelRequest } from './mcp-test-utils'

for (const scenario of ['首次找到移除结果', '回读先失败', '服务仍在列表'] as const) test(`MCP 删除回执丢失后通过列表核对：${scenario}`, async ({ page }) => {
  const backend = await mcpTestServer()
  try {
    await authorize(page, backend.authUrl)
    const settings = await openMcpSettings(page)
    const name = 'remove-fixture'
    const row = await registerMcpServer(settings, { name, url: 'https://example.test/mcp', token: 'fixture-token' })
    const dialog = page.getByRole('dialog', { name: `删除 ${name}？`, exact: true })
    let unavailable = false
    let deletions = 0
    await page.route('**/api/mcp/servers', route => unavailable && route.request().method() === 'GET' ? route.abort('failed') : route.continue())
    await page.route('**/api/mcp/servers/*', async route => {
      if (route.request().method() !== 'DELETE') return route.continue()
      deletions++
      if (scenario === '服务仍在列表') return deletions === 1 ? route.abort('failed') : route.continue()
      unavailable = scenario === '回读先失败'
      const result = await route.fetch()
      expect(result.ok()).toBe(true)
      await route.abort('failed')
    })
    await row.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    const remove = dialog.getByRole('button', { name: '删除', exact: true })
    await remove.click()
    if (scenario === '服务仍在列表') {
      await expect(dialog.getByRole('alert')).toContainText('网络请求失败')
      expect(deletions).toBe(1)
      await remove.click()
      await expect(dialog).toHaveCount(0)
      await expect(row).toHaveCount(0)
      expect(deletions).toBe(2)
      return
    }
    if (scenario === '回读先失败') {
      await expect(dialog.getByRole('status')).toContainText('暂时无法确认服务是否已移除。')
      await expect(remove).toBeDisabled()
      unavailable = false
      await dialog.getByRole('button', { name: '重新核对', exact: true }).click()
    }
    await expect(dialog.getByRole('status')).toContainText('已确认服务登记移除，本机凭据是否清理仍未确认。')
    await expect(remove).toHaveCount(0)
    await dialog.getByRole('button', { name: '完成', exact: true }).click()
    await expect(dialog).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await expect(settings.getByRole('list', { name: '自定义 MCP', exact: true }).getByRole('button', { name, exact: true })).toHaveCount(0)
    await expect(settings.getByRole('button', { name: '添加自定义 MCP 服务器', exact: true })).toBeFocused()
    expect(deletions).toBe(1)
  } finally { await backend.close() }
})

test('MCP 删除核对以先到的新版列表为准，迟到的旧列表不会恢复删除按钮', async ({ page }) => {
  const backend = await mcpTestServer()
  let releaseOldRead = () => {}
  const holdOldRead = new Promise<void>(resolve => { releaseOldRead = resolve })
  try {
    await authorize(page, backend.authUrl)
    const settings = await openMcpSettings(page)
    const name = 'mcp-delete-order'
    const row = await registerMcpServer(settings, { name, url: 'https://example.test/mcp', token: 'fixture-token' })
    await expect(settings.getByText('服务已保存到本机')).toBeVisible()
    const listRow = page.locator(`article[aria-label="${name}"]`)
    const dialog = page.getByRole('dialog', { name: `删除 ${name}？`, exact: true })
    let deletionUrl: string | undefined
    let holding = false
    let oldListHasTarget = false
    await page.route('**/api/mcp/servers/*', route => {
      if (route.request().method() !== 'DELETE') return route.continue()
      deletionUrl = route.request().url()
      return route.abort('failed')
    })
    await page.route('**/api/mcp/servers', async route => {
      if (route.request().method() !== 'GET' || !deletionUrl || holding) return route.continue()
      holding = true
      const oldList = await route.fetch()
      const { servers } = await oldList.json()
      oldListHasTarget = servers.some((server: { name: string }) => server.name === name)
      await holdOldRead
      await route.fulfill({ response: oldList })
    })

    await row.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    const remove = dialog.getByRole('button', { name: '删除', exact: true })
    await remove.click()
    await expect.poll(() => oldListHasTarget).toBe(true)
    await expect(dialog.getByRole('status')).toContainText('正在核对')
    // Finish the delayed server mutation while the first list response is held.
    const receipt = await page.request.delete(deletionUrl!, { headers: { origin: new URL(deletionUrl!).origin } })
    expect(await receipt.json()).toMatchObject({ removed: true })
    await expect(listRow).toHaveCount(0)
    releaseOldRead()

    await expect(dialog.getByRole('status')).toContainText('已确认服务登记移除')
    await expect(remove).toHaveCount(0)
    await expect(dialog.getByRole('alert')).toHaveCount(0)
  } finally {
    releaseOldRead()
    await backend.close()
  }
})

test('MCP 收到成功删除回执后，列表回读失败也会移除对应服务行', async ({ page }) => {
  const backend = await mcpTestServer()
  try {
    await authorize(page, backend.authUrl)
    const settings = await openMcpSettings(page)
    const name = 'mcp-delete-acknowledged'
    const row = await registerMcpServer(settings, { name, url: 'https://example.test/mcp', token: 'fixture-token' })
    await expect(settings.getByText('服务已保存到本机')).toBeVisible()
    await page.route('**/api/mcp/servers', route => route.request().method() === 'GET' ? route.abort('failed') : route.continue())
    await row.getByRole('button', { name: '更多操作', exact: true }).click()
    await page.getByRole('menuitem', { name: '删除', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: `删除 ${name}？`, exact: true })
    const receipt = page.waitForResponse(response => response.request().method() === 'DELETE'
      && new URL(response.url()).pathname.startsWith('/api/mcp/servers/'))
    await dialog.getByRole('button', { name: '删除', exact: true }).click()
    expect(await (await receipt).json()).toMatchObject({ removed: true })
    await expect(dialog).toHaveCount(0)
    await expect(row).toHaveCount(0)
    await expect(settings.getByRole('list', { name: '自定义 MCP', exact: true }).getByRole('button', { name, exact: true })).toHaveCount(0)
    await expect(settings.getByRole('button', { name: '添加自定义 MCP 服务器', exact: true })).toBeFocused()
  } finally { await backend.close() }
})

test('MCP 网页按需披露、目录刷新和掉线恢复，依照调用编号回填结果', async ({ page, context }) => {
  const methods: string[] = []
  const toolArguments: unknown[] = []
  const explicitToggles: unknown[] = []
  context.on('request', request => {
    if (request.method() === 'PUT' && /^\/api\/mcp\/servers\/[^/]+\/enabled$/.test(new URL(request.url()).pathname)) {
      explicitToggles.push(request.postDataJSON())
    }
  })
  let releaseToolList = () => {}
  const toolList = new Promise<void>(resolve => { releaseToolList = resolve })
  let releaseRecovery = () => {}
  const recovery = new Promise<void>(resolve => { releaseRecovery = resolve })
  let connection: 'accept' | 'hold' | 'refuse' = 'accept'
  let eventStream: ServerResponse | undefined
  const toolName = 'mcp__github__issue_read'
  const repoName = 'mcp__github__repo_list'
  const originalSchema = { type: 'object', properties: { issue_number: { type: 'number' } }, required: ['issue_number'] }
  const updatedSchema = { type: 'object', properties: { issue_number: { type: 'number' }, format: { type: 'string' } },
    required: ['issue_number', 'format'] }
  const repo = { name: 'repo_list', description: 'List repositories', inputSchema: { type: 'object' } }
  const initialIssue = { name: 'issue_read', description: 'Read issue', inputSchema: originalSchema }
  const updatedIssue = { name: 'issue_read', description: 'Read issue in the selected format', inputSchema: updatedSchema }
  let tools = [initialIssue, repo]
  const remoteResult = (issueNumber: number) => `实际 MCP 端点返回的 Issue ${issueNumber}`
  const remote = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer fake-mcp-token') { res.writeHead(401).end(); return }
    if (req.method === 'GET') {
      eventStream = res
      res.on('close', () => { if (eventStream === res) eventStream = undefined })
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n')
      return
    }
    if (req.method !== 'POST') { res.writeHead(405).end(); return }
    let body = ''
    for await (const chunk of req) body += chunk
    const { id, method, params } = JSON.parse(body)
    methods.push(method)
    if (method === 'notifications/initialized') { res.writeHead(202).end(); return }
    let result: unknown
    if (method === 'initialize') {
      if (connection === 'refuse') { res.writeHead(503).end(); return }
      if (connection === 'hold') await recovery
      result = {
        protocolVersion: params.protocolVersion, serverInfo: { name: 'github-fixture', version: '1' },
        capabilities: { tools: { listChanged: true } }, instructions: 'Work with GitHub issues.\nOnly the first line should appear.',
      }
    }
    if (method === 'tools/list') {
      await toolList
      result = { tools }
    }
    if (method === 'tools/call') {
      toolArguments.push(params)
      const issueNumber = params.arguments.issue_number
      if ([8, 10].includes(issueNumber)) { req.socket.destroy(); return }
      result = { content: [{ type: 'text', text: remoteResult(issueNumber) }] }
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }))
  })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
  try {
    const model = observeMcpModelRequests(async (_url, options) => {
      if (String(options?.body).includes('你是会话标题生成器。')) return new Response('', { status: 400 })
      const body = JSON.parse(String(options?.body)) as McpModelRequest
      const lastMessage = body.messages.at(-1)
      const issueNumber = Number(body.messages.slice().reverse().find(message => message.role === 'user')?.content?.match(/Issue (\d+)/)?.[1])
      const selected = body.tools?.find(tool => tool.function.name === toolName)
      const afterSearch = lastMessage?.tool_call_id === `search-${issueNumber}`
      let delta: { content: string } | { tool_calls: { index: number; id: string; type: 'function'; function: { name: string; arguments: string } }[] }
      if (lastMessage?.role === 'user' && !selected) {
        delta = { tool_calls: [{ index: 0, id: `search-${issueNumber}`, type: 'function',
          function: { name: 'tool_search', arguments: JSON.stringify({ query: 'issue_read', limit: 1 }) } }] }
      } else if (lastMessage?.role === 'user' || afterSearch) {
        const format = (selected?.function.parameters.required as string[] | undefined)?.includes('format') ? { format: 'short' } : {}
        delta = { tool_calls: [{ index: 0, id: `issue-${issueNumber}`, type: 'function',
          function: { name: toolName, arguments: JSON.stringify({ issue_number: issueNumber, ...format }) } }] }
      } else {
        delta = { content: `模型读取到：${lastMessage?.content}` }
      }
      const chunk = { id: 'test', model: 'deepseek-flash', created: 1, choices: [{ index: 0, delta, finish_reason: 'tool_calls' in delta ? 'tool_calls' : 'stop' }] }
      return new Response('data: ' + JSON.stringify(chunk) + '\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    })
    const requests = model.requests
    backend = await mcpTestServer({ modelOptions: { fetch: model.fetch } })
    const observed = await setupMcpChat(page, backend.authUrl, 'fixture-model-key')
    const peer = await context.newPage()
    await peer.goto(backend.url)
    await expect(peer.locator('.chat-page')).toHaveAttribute('data-connection', 'ready')
    await openMcpSettings(peer)
    const settings = await openMcpSettings(page)
    const { port } = remote.address() as { port: number }
    const row = await registerMcpServer(settings, { name: 'github', url: `http://127.0.0.1:${port}/mcp`, token: 'fake-mcp-token' })
    const peerRow = await openMcpSettings(peer, 'github')
    const toggle = row.getByRole('switch', { name: '启用 github', exact: true })
    const peerToggle = peerRow.getByRole('switch', { name: '启用 github', exact: true })
    await expect.poll(() => methods.includes('tools/list')).toBe(true)
    await expect.poll(() => mcpService(page, 'github')).toMatchObject({ enabled: true })
    expect(await mcpTools(page, 'github')).toEqual([])

    await row.getByRole('button', { name: '更多操作', exact: true }).click()
    await expect(page.getByRole('menuitem', { name: '编辑', exact: true })).toBeVisible()
    await expect(page.getByRole('menuitem', { name: '删除', exact: true })).toBeVisible()
    await page.keyboard.press('Escape')
    releaseToolList()
    await expect.poll(() => mcpTools(page, 'github')).toEqual([toolName, repoName])
    await row.getByRole('button', { name: /^工具（/ }).click()
    await expect(row.getByText(toolName, { exact: true })).toBeVisible()
    await expect(row.getByText(initialIssue.description, { exact: true })).toBeVisible()
    await returnToChat(page)
    const task = await runMcpTask(page, observed, '读取 Issue 7', toolName)
    expect(toolArguments).toEqual([{ name: 'issue_read', arguments: { issue_number: 7 } }])
    expect(task.resultText).toContain(remoteResult(7))
    expect(task.answerText).toContain(remoteResult(7))
    expect(requests).toHaveLength(3)
    const discovery = expectMcpDiscovery(requests, task, toolName)
    const searchText = requests[1].messages.find(message => message.tool_call_id === discovery.searchCallId)?.content
    expect(searchText).toContain(`- ${toolName}: ${initialIssue.description}`)
    expect(searchText).not.toContain('issue_number')
    const system = requests[0].messages.find(message => message.role === 'system')?.content
    expect(system).toContain('Work with GitHub issues.')
    expect(system).not.toContain('Only the first line')
    expect(system).not.toContain(toolName)
    expect(declaredToolNames(requests[1]).filter(name => name.startsWith('mcp__'))).toEqual([toolName])
    expect(requests[1].tools?.find(tool => tool.function.name === toolName)).toEqual({
      type: 'function', function: { name: toolName, description: initialIssue.description, parameters: originalSchema },
    })
    expect(requests[2]).toMatchObject({ messages: expect.arrayContaining([expect.objectContaining({ role: 'tool', tool_call_id: task.call.id, content: expect.stringContaining(remoteResult(7)) })]) })

    const announceToolsChanged = () => {
      eventStream!.write('data: ' + JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }) + '\n\n')
    }
    await expect.poll(() => !!eventStream).toBe(true)
    tools = [updatedIssue, repo, { ...repo, name: 'label_list', description: 'List labels' }]
    announceToolsChanged()
    await expect.poll(() => mcpTools(page, 'github')).toEqual([toolName, repoName, 'mcp__github__label_list'])
    const beforeHotUpdate = requests.length
    const updated = await runMcpTask(page, observed, '读取 Issue 11', toolName)
    expect(updated.calls.map(call => call.name)).toEqual([toolName])
    expect(requests[beforeHotUpdate].tools?.find(tool => tool.function.name === toolName)).toEqual({
      type: 'function', function: { name: toolName, description: updatedIssue.description, parameters: updatedSchema },
    })
    expect(updated.call.arguments).toEqual({ issue_number: 11, format: 'short' })

    tools = [repo]
    announceToolsChanged()
    await expect.poll(() => mcpTools(page, 'github')).toEqual([repoName])
    tools = [updatedIssue, repo]
    announceToolsChanged()
    await expect.poll(() => mcpTools(page, 'github')).toEqual([toolName, repoName])
    const beforeReappearing = requests.length
    const rediscovered = await runMcpTask(page, observed, '读取 Issue 12', toolName)
    expectMcpDiscovery(requests.slice(beforeReappearing), rediscovered, toolName)
    expect(methods.filter(method => method === 'initialize')).toHaveLength(1)

    const priorDiscoveries = methods.filter(method => method === 'tools/list').length
    connection = 'hold'
    const interrupted = await runMcpTask(page, observed, '读取 Issue 8', toolName, 'error')
    expect(interrupted.resultText).toContain('The remote MCP tool result is unknown')
    await openMcpSettings(page, 'github')
    await expect.poll(() => mcpService(page, 'github')).toMatchObject({ status: 'disconnected', enabled: true })
    await expect(toggle).not.toBeChecked()
    await expect(peerToggle).not.toBeChecked()
    expect(methods.filter(method => method === 'initialize')).toHaveLength(1)
    await returnToChat(page)
    const recovering = runMcpTask(page, observed, '读取 Issue 9', toolName)
    await expect.poll(() => methods.filter(method => method === 'initialize').length).toBe(2)
    await expect.poll(() => mcpService(peer, 'github')).toMatchObject({ status: 'recovering', enabled: true })
    connection = 'accept'
    releaseRecovery()
    const recovered = await recovering
    await expect.poll(() => methods.filter(method => method === 'tools/list').length).toBe(priorDiscoveries + 1)
    expect(recovered.resultText).toContain(remoteResult(9))
    expect(recovered.calls.map(call => call.name)).toEqual(['tool_search', toolName])
    const callArguments = (issue_number: number) => ({ name: 'issue_read', arguments: {
      issue_number, ...(issue_number === 7 ? {} : { format: 'short' }),
    } })
    expect(toolArguments).toEqual([7, 11, 12, 8, 9].map(callArguments))

    await peerToggle.click()
    await expect(peerToggle).not.toBeChecked()
    await openMcpSettings(page, 'github')
    await expect(toggle).not.toBeChecked()
    expect(await mcpTools(page, 'github')).toEqual([])
    await peerToggle.click()
    const connectionCard = peer.getByRole('dialog', { name: '连接 github', exact: true })
    await expect.poll(() => mcpService(peer, 'github')).toMatchObject({ status: 'connected', enabled: true })
    await expect(connectionCard).toHaveCount(0)
    await expect(toggle).toBeChecked()
    await expect(peerToggle).toBeChecked()
    expect(explicitToggles).toEqual([{ enabled: false }, { enabled: true }])

    connection = 'refuse'
    await returnToChat(page)
    const beforeReenabling = requests.length
    const finalAttempt = await runMcpTask(page, observed, '读取 Issue 10', toolName, 'error')
    expect(finalAttempt.calls.map(call => call.name)).toEqual([toolName])
    expect(declaredToolNames(requests[beforeReenabling])).toContain(toolName)
    await expect.poll(() => mcpService(peer, 'github')).toMatchObject({ status: 'disconnected', enabled: true })
    await expect(peerToggle).not.toBeChecked()
    await openMcpSettings(page, 'github')
    await expect(toggle).not.toBeChecked()
    expect(await mcpTools(page, 'github')).toEqual([])
    expect(toolArguments).toEqual([7, 11, 12, 8, 9, 10].map(callArguments))
  } finally {
    releaseToolList()
    releaseRecovery()
    eventStream?.destroy()
    try { await backend?.close() }
    finally { await new Promise<void>(resolve => remote.close(() => resolve())) }
  }
})

for (const registration of ['DCR', 'CIMD'] as const) test(`MCP 保存后自动开始 ${registration} 授权，经真实 Chromium 完成回调并同步两个标签页`, async ({ page, context }) => {
  const mcpClientMetadataBaseUrl = registration === 'CIMD' ? 'https://si.example.test/oauth' : undefined
  const clientId = mcpClientMetadataBaseUrl ? `${mcpClientMetadataBaseUrl}/client.json` : 'fixture-client'
  let origin: string
  let callback: string
  let challenge: string | null
  let registrations = 0
  let exchanges = 0
  let discoveries = 0
  let eventStream: ServerResponse | undefined
  let revoked = false
  const remote = createServer(async (req, res) => {
    const url = new URL(req.url!, origin)
    const json = (value: unknown) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    let body = ''
    for await (const chunk of req) body += chunk
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return json({ resource: `${origin}/mcp`, authorization_servers: [origin] })
    }
    if (url.pathname === '/.well-known/oauth-authorization-server') {
      return json({
        issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`,
        registration_endpoint: `${origin}/register`, response_types_supported: ['code'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'],
        authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
      })
    }
    if (url.pathname === '/register') {
      registrations++
      return json({ ...JSON.parse(body), client_id: 'fixture-client' })
    }
    if (url.pathname === '/authorize') {
      const params = url.searchParams
      const destination = new URL(params.get('redirect_uri')!)
      destination.search = new URLSearchParams({ state: params.get('state')!, code: 'fixture-code', iss: origin }).toString()
      challenge = params.get('code_challenge')
      callback = destination.href
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      return res.end(`<!doctype html><a href="${callback.replaceAll('&', '&amp;')}">同意授权</a>`)
    }
    if (url.pathname === '/token') {
      exchanges++
      const params = new URLSearchParams(body)
      const actualChallenge = createHash('sha256').update(params.get('code_verifier') ?? '').digest('base64url')
      if (params.get('code') !== 'fixture-code' || params.get('client_id') !== clientId || actualChallenge !== challenge
        || params.get('redirect_uri') !== callback.split('?')[0]) return res.writeHead(400).end()
      return json({ access_token: 'fixture-authorized', token_type: 'Bearer' })
    }
    if (url.pathname !== '/mcp' || (req.method !== 'POST' && !(registration === 'DCR' && req.method === 'GET'))) {
      return res.writeHead(405).end()
    }
    if (revoked || req.headers.authorization !== 'Bearer fixture-authorized') {
      return res.writeHead(401, { 'www-authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` }).end()
    }
    if (req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream' }).write(': connected\n\n')
      eventStream = res
      return
    }
    const { id, method, params } = JSON.parse(body)
    const reply = (result: unknown) => json({ jsonrpc: '2.0', id, result })
    if (method === 'initialize') return reply({
      protocolVersion: params.protocolVersion, serverInfo: { name: 'notion-fixture', version: '1' }, capabilities: { tools: {} },
    })
    if (method === 'tools/list') {
      discoveries++
      return reply({ tools: [{ name: 'notion-fetch', inputSchema: { type: 'object' } }] })
    }
    return res.writeHead(202).end()
  })
  await new Promise<void>(resolve => remote.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${(remote.address() as { port: number }).port}`
  let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
  try {
    backend = await mcpTestServer({ mcpClientMetadataBaseUrl })
    await authorize(page, backend.authUrl)
    const peer = await context.newPage()
    await peer.goto(backend.url)
    await expect(peer.locator('.chat-page')).toHaveAttribute('data-connection', 'ready')
    const settings = await openMcpSettings(page)
    await openMcpSettings(peer)
    const popupBlocked = registration === 'CIMD'
    if (popupBlocked) await page.evaluate(() => { window.open = () => null })
    let opened = popupBlocked ? undefined : context.waitForEvent('page')
    const row = await registerMcpServer(settings, { name: 'notion', url: `${origin}/mcp` })
    const peerRow = await openMcpSettings(peer, 'notion')
    const toggle = row.getByRole('switch', { name: '启用 notion', exact: true })
    const peerToggle = peerRow.getByRole('switch', { name: '启用 notion', exact: true })
    const connection = page.getByRole('dialog', { name: '连接 notion', exact: true })
    const fallback = connection.getByRole('link', { name: '打开授权页', exact: true })
    await expect(peerToggle).not.toBeChecked()
    await expect.poll(() => mcpService(page, 'notion')).toMatchObject({ enabled: true })
    await expect(peerRow.getByRole('link', { name: '打开授权页', exact: true })).toHaveCount(0)
    if (popupBlocked) {
      await expect(fallback).toBeVisible()
      await expect(connection.getByRole('button', { name: '取消授权', exact: true })).toBeVisible()
      expect(context.pages()).toHaveLength(2)
      opened = context.waitForEvent('page')
      await fallback.click()
    }
    const popup = await opened!
    await expect(popup.getByRole('link', { name: '同意授权' })).toBeVisible()
    await expect(fallback).toHaveAttribute('href', popup.url())
    await expect(connection.getByRole('button', { name: '取消授权', exact: true })).toBeVisible()
    expect(new URL(popup.url()).searchParams.get('client_id')).toBe(clientId)
    expect(await popup.evaluate(() => window.opener === null)).toBe(true)
    await popup.getByRole('link', { name: '同意授权' }).click()
    await expect(popup).toHaveURL(url => url.origin === new URL(backend!.url).origin && (mcpClientMetadataBaseUrl
      ? url.pathname === '/api/mcp/oauth/callback' : url.pathname.startsWith('/api/mcp/oauth/callback/')))
    await expect.poll(() => mcpTools(page, 'notion')).toEqual(['mcp__notion__notion_fetch'])
    await expect(connection).toHaveCount(0)
    await expect(toggle).toBeChecked()
    await expect(peerToggle).toBeChecked()
    await expect(fallback).toHaveCount(0)
    expect([registrations, exchanges, discoveries]).toEqual([mcpClientMetadataBaseUrl ? 0 : 1, 1, 1])
    expect(context.pages()).toHaveLength(3)
    if (registration === 'DCR') {
      await expect.poll(() => !!eventStream).toBe(true)
      revoked = true
      eventStream!.destroy()
      await expect.poll(() => mcpService(page, 'notion')).toMatchObject({ status: 'disconnected', enabled: true })
      await expect(toggle).not.toBeChecked()
      await expect(peerToggle).not.toBeChecked()
      await expect(connection).toHaveCount(0)
      await expect(fallback).toHaveCount(0)
      expect(await mcpTools(page, 'notion')).toEqual([])
      expect(context.pages()).toHaveLength(3)
      expect([registrations, exchanges, discoveries]).toEqual([1, 1, 1])
    }
  } finally {
    eventStream?.destroy()
    try { await backend?.close() }
    finally { await new Promise<void>(resolve => remote.close(() => resolve())) }
  }
})

async function oauthPluginPackages(vendor: string, ...plugins: string[]) {
  const applicationRoot = await mkdtemp(join(tmpdir(), 'si-oauth-packages-'))
  await writeFile(join(applicationRoot, 'marketplace.json'), JSON.stringify({
    name: 'si', plugins: plugins.map(name => ({ name, source: { source: 'local', path: './' + name } })),
  }))
  for (const name of plugins) {
    const directory = join(applicationRoot, name)
    await mkdir(directory, { recursive: true })
    await writeFile(join(directory, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name, version: '1.0.0',
    }))
    await writeFile(join(directory, 'mcp.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
      mcpServers: { [name]: { type: 'streamable-http', url: vendor + '/mcp' } },
    }))
  }
  return applicationRoot
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve
    reject = onReject
  })
  return { promise, resolve, reject }
}

test('Vercel 授权完成后关闭卡片，工具加载失败在 MCP 行内提示并可直接恢复', async ({ page, context }) => {
  const vendor = 'https://mcp.vercel.com'
  const oauth = 'https://oauth.vercel-fixture.test'
  const applicationRoot = await oauthPluginPackages(vendor, 'vercel')
  const skillDirectory = join(applicationRoot, 'vercel', 'skills', 'vercel-cli')
  await mkdir(skillDirectory, { recursive: true })
  await writeFile(join(skillDirectory, 'SKILL.md'), '---\nname: vercel-cli\ndescription: Vercel fixture skill\n---\nRead deployment status.\n')
  const network = globalThis.fetch
  let exchanges = 0
  let isolated = false
  let attempts = 0
  let discoveries = 0
  let failDiscovery = false
  let rejectCredential = false
  let rejectedCredentials = 0
  let holdDiscovery: Promise<void> | undefined
  let releaseDiscovery = () => {}
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.href === vendor + '/mcp') {
      const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      const hasCredential = headers.get('authorization') === 'Bearer fixture-authorized'
      if (hasCredential && rejectCredential) rejectedCredentials++
      if (!hasCredential || rejectCredential) return new Response(null, { status: 401, headers: {
        'www-authenticate': `Bearer resource_metadata="${vendor}/.well-known/oauth-protected-resource"`,
      } })
      if ((init?.method ?? (input instanceof Request ? input.method : undefined)) !== 'POST') return new Response(null, { status: 405 })
      const { id, method, params } = JSON.parse(String(init?.body ?? (input instanceof Request ? await input.text() : '')))
      const reply = (result: unknown) => Response.json({ jsonrpc: '2.0', id, result })
      if (method === 'initialize') return reply({
        protocolVersion: params.protocolVersion, serverInfo: { name: 'vercel-fixture', version: '1' }, capabilities: { tools: {} },
      })
      if (method === 'tools/list') {
        discoveries++
        await holdDiscovery
        if (failDiscovery) return Response.json({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Tool listing unavailable' } })
        return reply({ tools: [{ name: 'deployment-status', inputSchema: { type: 'object' } }] })
      }
      return new Response(null, { status: 202 })
    }
    if (url.href === vendor + '/.well-known/oauth-protected-resource') {
      return Response.json({ resource: vendor + '/mcp', authorization_servers: [oauth] })
    }
    if (url.href === oauth + '/.well-known/oauth-authorization-server') return Response.json({
      issuer: oauth, authorization_endpoint: oauth + '/authorize', token_endpoint: oauth + '/token',
      registration_endpoint: oauth + '/register', response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'], authorization_response_iss_parameter_supported: true,
    })
    if (url.href === oauth + '/register') return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'test-client' })
    if (url.href === oauth + '/token') {
      exchanges++
      return Response.json({ access_token: 'fixture-authorized', token_type: 'Bearer' })
    }
    return network(input, init)
  }
  let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
  try {
    backend = await mcpTestServer({ plugins: { applicationRoot } })
    const appOrigin = new URL(backend.url).origin
    await context.route(url => url.pathname === '/authorize' && [oauth, appOrigin].includes(url.origin), route => route.fulfill({
      contentType: 'text/html; charset=utf-8', body: '<!doctype html><h1>测试授权</h1>',
      ...(isolated && { headers: { 'Cross-Origin-Opener-Policy': 'same-origin' } }),
    }))
    await context.route(/\/api\/mcp\/servers\/[^/]+\/oauth$/, async route => {
      attempts++
      if (isolated) { await route.continue(); return }
      const response = await route.fetch()
      const attempt = await response.json()
      // Use a same-origin fixture so Chromium can tell a real close from a detached cross-origin window.
      const authorization = new URL(attempt.authorizationUrl)
      await route.fulfill({ response, json: {
        ...attempt, authorizationUrl: appOrigin + authorization.pathname + authorization.search,
      } })
    })
    await authorize(page, backend.authUrl)
    const plugins = await openPluginCatalog(page)
    await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
    const detail = plugins.getByRole('article', { name: 'Vercel', exact: true })
    const installed = page.getByRole('navigation', { name: '已安装', exact: true }).getByRole('button', { name: 'Vercel', exact: true })
    await detail.getByRole('button', { name: '安装', exact: true }).click()
    const service = page.getByRole('dialog', { name: /^连接 vercel$/i })
    await expect(service).toBeVisible()
    const login = service.getByRole('button', { name: '使用 Vercel 登录', exact: true })
    const authorizationLink = service.getByRole('link', { name: '打开授权页', exact: true })
    const cancel = service.getByRole('button', { name: '取消授权', exact: true })
    await expect(login).toBeEnabled()
    expect(context.pages()).toHaveLength(1)
    expect(attempts).toBe(0)
    const openAuthorization = async () => {
      const opened = context.waitForEvent('page')
      await login.click()
      const popup = await opened
      await expect(popup).toHaveURL(url => url.origin === (isolated ? oauth : appOrigin) && url.pathname === '/authorize')
      await expect(popup.getByRole('heading', { name: '测试授权' })).toBeVisible()
      await expect(authorizationLink).toHaveAttribute('href', popup.url())
      const authorization = new URL(popup.url())
      const callback = new URL(authorization.searchParams.get('redirect_uri')!)
      callback.search = new URLSearchParams({
        state: authorization.searchParams.get('state')!, code: 'late-test-code', iss: oauth,
      }).toString()
      return { popup, callback }
    }

    const first = await openAuthorization()
    const rejected = new URL(first.callback)
    rejected.searchParams.delete('code')
    rejected.searchParams.set('error', 'access_denied')
    expect((await context.request.get(rejected.href)).status()).toBe(400)
    await expect(service.getByRole('alert')).toHaveText('授权已被拒绝，请重新登录。')
    await expect(authorizationLink).toHaveCount(0)
    await expect(service.getByRole('button', { name: /重试/ })).toHaveCount(0)
    await expect(login).toBeEnabled()
    if (!first.popup.isClosed()) await first.popup.close()

    isolated = true
    const second = await openAuthorization()
    expect(second.callback.searchParams.get('state')).not.toEqual(first.callback.searchParams.get('state'))
    await expect(cancel).toBeVisible()
    expect(second.popup.isClosed()).toBe(false)
    await cancel.click()
    await expect(cancel).toHaveCount(0)
    if (!second.popup.isClosed()) await second.popup.close()
    await expect(login).toBeEnabled()
    await page.keyboard.press('Escape')
    await expect(service).toHaveCount(0)
    await expect(detail.getByRole('switch', { name: '启用 Vercel', exact: true })).toBeFocused()
    await expect(installed).toBeVisible()
    await installed.click()
    await expect(detail.getByRole('button', { name: 'vercel-cli', exact: true })).toBeVisible()
    const mcpSection = detail.getByRole('region', { name: 'MCP', exact: true })
    const detailToggle = mcpSection.getByRole('switch')
    await expect(detailToggle).not.toBeChecked()
    await detailToggle.click()
    await expect(service).toBeVisible()
    expect(attempts).toBe(2)
    const third = await openAuthorization()
    expect(third.callback.searchParams.get('state')).not.toEqual(second.callback.searchParams.get('state'))
    expect((await context.request.get(first.callback.href)).status()).toBe(400)
    expect((await context.request.get(second.callback.href)).status()).toBe(400)
    expect(exchanges).toBe(0)
    holdDiscovery = new Promise<void>(resolve => { releaseDiscovery = resolve })
    failDiscovery = true
    expect((await context.request.get(third.callback.href)).status()).toBe(200)
    await expect.poll(() => discoveries).toBe(1)
    await expect(service).toHaveCount(0)
    await expect(detailToggle).toHaveAttribute('aria-busy', 'true')
    await expect(detailToggle).not.toBeChecked()
    expect(await mcpTools(page, 'vercel')).toEqual([])
    await third.popup.close()

    releaseDiscovery()
    await expect.poll(() => mcpService(page, 'vercel')).toMatchObject({ status: 'connection_failed', hasCredential: true })
    const issue = mcpSection.getByRole('alert')
    await expect(issue).toContainText('暂时无法连接')
    await expect(service).toHaveCount(0)
    await expect(detailToggle).toBeEnabled()
    expect(await mcpTools(page, 'vercel')).toEqual([])

    failDiscovery = false
    await detailToggle.click()
    await expect(detailToggle).toBeChecked()
    await expect.poll(() => mcpTools(page, 'vercel')).toEqual(['mcp__vercel__deployment_status'])
    await expect(issue).toHaveCount(0)
    await expect(service).toHaveCount(0)
    expect(context.pages()).toHaveLength(1)
    expect([attempts, exchanges]).toEqual([3, 1])

    await detailToggle.click()
    await expect.poll(() => mcpService(page, 'vercel')).toMatchObject({ status: 'disabled', hasCredential: true })
    await expect(detailToggle).not.toBeChecked()
    rejectCredential = true
    await detailToggle.click()
    await expect.poll(() => rejectedCredentials).toBeGreaterThan(0)
    await expect(login).toBeEnabled()
    await expect(authorizationLink).toHaveCount(0)
    expect(context.pages()).toHaveLength(1)
    expect([attempts, exchanges]).toEqual([3, 1])
  } finally {
    releaseDiscovery()
    globalThis.fetch = network
    try { await backend?.close() }
    finally { await rm(applicationRoot, { recursive: true, force: true }) }
  }
})

test('跨标签页卸载关闭原连接卡，迟到的授权回执不影响下一次安装', async ({ page, context }) => {
  const vendor = 'https://mcp.vercel.com'
  const oauth = 'https://oauth.vercel-fixture.test'
  const applicationRoot = await oauthPluginPackages(vendor, 'vercel', 'notion')
  const network = globalThis.fetch
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (url.href === vendor + '/mcp') return new Response(null, { status: 401, headers: {
      'www-authenticate': `Bearer resource_metadata="${vendor}/.well-known/oauth-protected-resource"`,
    } })
    if (url.href === vendor + '/.well-known/oauth-protected-resource') {
      return Response.json({ resource: vendor + '/mcp', authorization_servers: [oauth] })
    }
    if (url.href === oauth + '/.well-known/oauth-authorization-server') return Response.json({
      issuer: oauth, authorization_endpoint: oauth + '/authorize', token_endpoint: oauth + '/token',
      registration_endpoint: oauth + '/register', response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'],
    })
    if (url.href === oauth + '/register') return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'test-client' })
    return network(input, init)
  }
  const oldAuthorization = deferred<URL>()
  const allowOldResponse = deferred<void>()
  const oldResponseDelivered = deferred<void>()
  const allowCatalogRefresh = deferred<void>()
  let backend: Awaited<ReturnType<typeof mcpTestServer>> | undefined
  try {
    backend = await mcpTestServer({ plugins: { applicationRoot } })
    const { origin } = new URL(backend.url)
    await authorize(page, backend.authUrl)
    const plugins = await openPluginCatalog(page)
    await plugins.getByRole('button', { name: 'Vercel', exact: true }).click()
    const vercel = plugins.getByRole('article', { name: 'Vercel', exact: true })
    await vercel.getByRole('button', { name: '安装', exact: true }).click()
    const oldCard = page.getByRole('dialog', { name: /^连接 vercel$/i })
    await expect(oldCard).toBeVisible()
    const registered = (await mcpService(page, 'vercel'))!
    expect(registered.status).toBe('authorization_required')
    let oldDeletes = 0
    await page.route(url => url.pathname.startsWith(`/api/mcp/servers/${registered.id}/oauth/`), route => {
      if (route.request().method() === 'DELETE') oldDeletes++
      return route.continue()
    })
    await page.route(`**/api/mcp/servers/${registered.id}/oauth`, async route => {
      try {
        const response = await route.fetch()
        const attempt = await response.json()
        oldAuthorization.resolve(new URL(attempt.authorizationUrl))
        await allowOldResponse.promise
        await route.fulfill({ response })
      } catch (error) {
        oldAuthorization.reject(error)
        throw error
      } finally { oldResponseDelivered.resolve() }
    }, { times: 1 })
    await context.route(url => url.origin === oauth && url.pathname === '/authorize', route =>
      route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>测试授权</h1>' }))
    const opened = context.waitForEvent('page')
    await oldCard.getByRole('button', { name: '使用 Vercel 登录', exact: true }).click()
    const placeholder = await opened
    const authorization = await oldAuthorization.promise
    expect(placeholder.url()).toBe('about:blank')

    const peer = await context.newPage()
    await peer.goto(backend.url)
    const peerPlugins = await openPluginCatalog(peer)
    await peerPlugins.getByRole('button', { name: 'Vercel', exact: true }).click()
    await peerPlugins.getByRole('article', { name: 'Vercel', exact: true }).getByRole('button', { name: '更多操作', exact: true }).click()
    await peer.getByRole('menuitem', { name: '卸载', exact: true }).click()
    await page.route('**/api/plugins', async route => {
      if (route.request().method() === 'GET') await allowCatalogRefresh.promise
      await route.continue()
    })
    await peer.getByRole('dialog', { name: '卸载 Vercel？', exact: true }).getByRole('button', { name: '卸载', exact: true }).click()
    await expect.poll(() => mcpService(page, 'vercel')).toBeUndefined()
    await expect(oldCard).toBeVisible()
    allowCatalogRefresh.resolve()
    await expect(oldCard).toHaveCount(0)
    await expect(vercel.getByRole('button', { name: '安装', exact: true })).toBeEnabled()

    await openPluginCatalog(page)
    await plugins.getByRole('button', { name: 'Notion', exact: true }).click()
    await plugins.getByRole('article', { name: 'Notion', exact: true }).getByRole('button', { name: '安装', exact: true }).click()
    const newCard = page.getByRole('dialog', { name: /^连接 notion$/i })
    await expect(newCard.getByRole('button', { name: '使用 Notion 登录', exact: true })).toBeEnabled()
    await expect.poll(() => placeholder.isClosed()).toBe(true)
    const newPopup = context.waitForEvent('page')
    await newCard.getByRole('button', { name: '使用 Notion 登录', exact: true }).click()
    const browser = await newPopup
    await expect(browser.getByRole('heading', { name: '测试授权' })).toBeVisible()

    allowOldResponse.resolve()
    await oldResponseDelivered.promise
    const oldCallback = new URL(authorization.searchParams.get('redirect_uri')!, origin)
    oldCallback.search = new URLSearchParams({ state: authorization.searchParams.get('state')!, code: 'old-code', iss: oauth }).toString()
    expect((await context.request.get(oldCallback.href)).status()).toBe(400)
    await expect(newCard.getByRole('link', { name: '打开授权页', exact: true })).toHaveAttribute('href', browser.url())
    expect(context.pages()).toHaveLength(3)
    expect(oldDeletes).toBe(0)
  } finally {
    allowCatalogRefresh.resolve()
    allowOldResponse.resolve()
    globalThis.fetch = network
    try { await backend?.close() }
    finally { await rm(applicationRoot, { recursive: true, force: true }) }
  }
})
