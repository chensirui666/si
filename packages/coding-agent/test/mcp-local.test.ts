import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { McpManager } from '../src/mcp/manager.js'
import { LocalMcpCatalog, LocalMcpRuntime, localTools } from '../src/mcp/local.js'
import { stdioConfig, type StoredStdioMcpServer } from '../src/mcp/settings.js'

const fixture = String.raw`
const fs = require('node:fs')
const log = process.argv[1]
const control = log + '.mode'
const launch = process.pid
const logEvent = value => fs.appendFileSync(log, JSON.stringify({ launch, ...value }) + '\n')
const send = packet => console.log(JSON.stringify({ jsonrpc: '2.0', ...packet }))
const mode = () => fs.readFileSync(control, 'utf8')
const lines = require('node:readline').createInterface({ input: process.stdin })
let received = 0, shape = 'old'
logEvent({ method: 'start' })
process.on('exit', () => logEvent({ method: 'exit' }))
lines.on('line', async line => {
  const { method, id, params } = JSON.parse(line)
  if (id === undefined) return
  logEvent({ method, id, params })
  if (method === 'initialize') {
    while (mode() === 'wait') await new Promise(r => setTimeout(r, 10))
    if (mode() === 'fail') process.exit(2)
    shape = mode()
    send({ id, result: { protocolVersion: params.protocolVersion, capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'fixture', version: '1' } } })
  } else if (method === 'tools/list') {
    const tool = name => ({ name, description: name, inputSchema: { type: 'object' } })
    const echo = tool('echo')
    if (shape === 'new') echo.inputSchema.required = ['extra']
    send({ id, result: params?.cursor ? { tools: [tool('exit')] } : { tools: [echo, tool('change')], nextCursor: 'more' } })
  } else if (method === 'tools/call') {
    if (params.name === 'exit') process.exit(0)
    if (params.name === 'change') {
      shape = 'new'
      send({ method: 'notifications/tools/list_changed' })
    }
    send({ id, result: { content: [{ type: 'text', text: JSON.stringify({ count: ++received, launch }) }] } })
  }
})
`
let directory: string
let log: string
let manager: McpManager
const active = new AbortController().signal
const config = () => ({ transport: 'stdio', name: 'Local', command: process.execPath, args: ['-e', fixture, log] })
const events = async () => (await readFile(log, 'utf8').catch(() => '')).trim().split('\n').filter(Boolean)
  .map(line => JSON.parse(line) as { method: string; id?: number; launch: number; params?: { name?: string } })
const launches = async () => (await events()).filter(event => event.method === 'start').map(event => event.launch)
const tools = (session?: object) => manager.listToolsForAgent(session).map(item => item.tool.name)
const binding = (session: object, name = 'echo') => manager.listToolsForAgent(session).find(item => item.tool.name === name)!
const ready = async (id: string) => {
  await manager.setEnabled(id, true)
  await expect.poll(() => manager.listServers().find(item => item.id === id)?.status).toBe('connected')
}
const invoke = async (session: object, name = 'echo') => {
  const result = await manager.callTool(binding(session, name), {}, active, () => {})
  const block = result.content[0]
  if (block.type !== 'text') throw new Error('Expected tool output')
  return JSON.parse(block.text) as { count: number; launch: number }
}

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'si-local-mcp-'))
  log = join(directory, 'starts.jsonl')
  await writeFile(log + '.mode', 'old')
  manager = new McpManager(directory)
  await manager.start()
})
afterEach(async () => {
  await manager.close()
  await rm(directory, { recursive: true, force: true })
})

it('validates before execution, probes all pages once, and runs independent session processes', async () => {
  await expect(manager.saveServer({ ...config(), args: 'not an array' })).rejects.toThrow('Invalid MCP arguments')
  expect(await launches()).toEqual([])
  const registered = await manager.saveServer(config())
  await ready(registered.id)
  const a = {}, b = {}
  expect(tools(a)).toEqual(['echo', 'change', 'exit'])
  expect(await launches()).toHaveLength(1)
  const [first, second, third] = await Promise.all([invoke(a), invoke(a), invoke(b)])
  expect(first.launch).toBe(second.launch)
  expect([first.count, second.count].sort()).toEqual([1, 2])
  expect(third.launch).not.toBe(first.launch)
  expect(await launches()).toHaveLength(3)
  await manager.releaseSession(a)
  expect((await events()).some(event => event.launch === first.launch && event.method === 'exit')).toBe(true)
  expect(await invoke(b)).toEqual({ count: 2, launch: third.launch })
  await manager.setEnabled(registered.id, false)
  expect(tools(b)).toEqual([])
  await expect.poll(async () => (await events()).some(event => event.launch === third.launch && event.method === 'exit')).toBe(true)
  await ready(registered.id)
  expect((await invoke({})).launch).not.toBe(third.launch)
  await manager.removeServer(registered.id)
  expect(manager.listServers()).toEqual([])
  await expect.poll(async () => JSON.parse(await readFile(join(directory, 'cache', 'mcp-tools.json'), 'utf8')).entries).toEqual([])
})

it('loads a shared cache without starting a process and rebuilds a damaged cache before disabling on repeated failure', async () => {
  const { id } = await manager.saveServer(config())
  await ready(id)
  await manager.close()
  manager = new McpManager(directory)
  await manager.start()
  expect(tools({})).toEqual(['echo', 'change', 'exit'])
  expect(await launches()).toHaveLength(1)
  await manager.close()
  const cache = join(directory, 'cache', 'mcp-tools.json')
  await writeFile(cache, 'malformed')
  manager = new McpManager(directory)
  await manager.start()
  await expect.poll(() => tools({})).toEqual(['echo', 'change', 'exit'])
  expect(await launches()).toHaveLength(2)
  await manager.close()
  await writeFile(cache, 'malformed')
  await writeFile(log + '.mode', 'fail')
  manager = new McpManager(directory)
  await manager.start()
  await expect.poll(() => manager.listServers()[0]?.status).toBe('connection_failed')
  expect(manager.listServers()[0]?.enabled).toBe(false)
  expect(await launches()).toHaveLength(4)
  await writeFile(log + '.mode', 'old')
  await ready(id)
})

it('uses live definitions only in the owning session, rejects changed schemas, and reports lost results', async () => {
  const { id } = await manager.saveServer(config())
  await ready(id)
  const a = {}, b = {}
  await invoke(a)
  await invoke(b)
  await invoke(a, 'change')
  await expect.poll(() => binding(a).tool.inputSchema.required).toEqual(['extra'])
  expect(binding(b).tool.inputSchema.required).toBeUndefined()
  await expect(manager.callTool(binding(a), {}, active, () => {})).rejects.toThrow('MCP arguments do not match')
  await expect(invoke(b, 'exit')).rejects.toMatchObject({ name: 'McpOutcomeUnknownError' })
  expect((await events()).filter(event => event.method === 'tools/call' && event.params?.name === 'exit')).toHaveLength(1)
  await writeFile(log + '.mode', 'new')
  await expect(invoke(b)).rejects.toThrow('MCP arguments do not match')
})

it('cancels waiters individually, rechecks permissions before sending, and closes a startup with no waiters', async () => {
  const { id } = await manager.saveServer(config())
  await ready(id)
  const a = {}, b = {}
  await writeFile(log + '.mode', 'wait')
  const one = new AbortController()
  const two = new AbortController()
  const first = manager.callTool(binding(a), {}, one.signal, () => {})
  const rejectedFirst = expect(first).rejects.toMatchObject({ code: 'interrupted' })
  let allowed = true
  const second = manager.callTool(binding(a), {}, two.signal, () => { if (!allowed) throw new Error('revoked') })
  const rejectedSecond = expect(second).rejects.toThrow('revoked')
  await expect.poll(async () => (await launches()).length).toBe(2)
  one.abort()
  await rejectedFirst
  allowed = false
  await writeFile(log + '.mode', 'old')
  await rejectedSecond
  expect((await events()).filter(event => event.method === 'tools/call')).toHaveLength(0)
  expect((await invoke(a)).count).toBe(1)
  await writeFile(log + '.mode', 'wait')
  const last = new AbortController()
  const pending = expect(manager.callTool(binding(b), {}, last.signal, () => {})).rejects.toMatchObject({ code: 'interrupted' })
  await expect.poll(async () => (await launches()).length).toBe(3)
  last.abort()
  await pending
  const stopped = (await launches()).at(-1)!
  await expect.poll(() => {
    try { process.kill(stopped, 0); return false } catch { return true }
  }).toBe(true)
})

it('retains the running service for a name change and replaces all old bindings for launch changes', async () => {
  const { id } = await manager.saveServer(config())
  await ready(id)
  const a = {}, b = {}
  const original = await invoke(a)
  const before = binding(a)
  await manager.saveServer({ ...config(), name: 'Renamed' }, id)
  expect(await invoke(a)).toEqual({ launch: original.launch, count: 2 })
  expect(await launches()).toHaveLength(2)
  expect(manager.isCurrentTool(before)).toBe(true)

  const updated = await manager.saveServer({ ...config(), name: 'Renamed', args: [...config().args, 'new-launch-config'] }, id)
  expect(updated.id).toBe(id)
  expect(manager.isCurrentTool(before)).toBe(false)
  await ready(id)
  expect(await launches()).toHaveLength(3)
  expect(tools(a)).toEqual(tools(b))
  const current = binding(a)
  expect(current.credentialRef).not.toBe(before.credentialRef)
  expect((await invoke(a)).launch).not.toBe(original.launch)
  expect((await invoke(b)).count).toBe(1)
})


it('keeps the new cache when retirement of the prior configuration arrives late', async () => {
  const catalog = new LocalMcpCatalog(directory)
  const base = { ...config(), transport: 'stdio' as const, cwd: directory, id: 'local', enabled: true }
  const next = { ...base, args: [...base.args, 'next'] }
  const old = { ...base, credentialRef: stdioConfig(base) }
  const current = { ...next, credentialRef: stdioConfig(next) }
  await catalog.set(old, [])
  await catalog.set(current, [])
  await catalog.remove(old.id, old.credentialRef)
  expect(catalog.get(current)?.configFingerprint).toBe(current.credentialRef)
})

it('retries retirement without making a closing connection available again', async () => {
  const catalog = new LocalMcpCatalog(directory)
  const base = { ...config(), cwd: directory }
  const server: StoredStdioMcpServer = {
    ...base, transport: 'stdio', id: 'local', enabled: true, credentialRef: stdioConfig(base),
  }
  const client = catalog.client(server)
  vi.spyOn(catalog, 'client').mockReturnValue(client)
  const runtime = new LocalMcpRuntime(catalog)
  const session = {}
  const cached = localTools([{ name: 'echo', inputSchema: { type: 'object' } }])
  const use = () => runtime.call(session, server, 'echo', {}, active, () => {}, cached)
  try {
    await use()
    const [pid] = await launches()
    vi.spyOn(client, 'close').mockRejectedValueOnce(new Error('transient cleanup failure'))
    await expect(runtime.closeOwner(session)).rejects.toThrow('transient cleanup failure')
    await expect(use()).rejects.toThrow('session has released')
    await expect(runtime.closeOwner(session)).resolves.toBeUndefined()
    expect((await events()).some(event => event.launch === pid && event.method === 'exit')).toBe(true)
  } finally { await runtime.close() }
})
