import type { WebServerOptions } from '../src/webserver/index.js'

type Account = { toolkit: string; id: string; userId: string; active: boolean }
type CloudSession = { id: string; toolkit: string; account: string; userId: string; authConfigId: string }
type Gate<T> = { promise: Promise<T>; release: (value: T) => void }

export function gate<T = void>(): Gate<T> {
  let release!: Gate<T>['release']
  const promise = new Promise<T>(resolve => { release = resolve })
  return { promise, release }
}

export function composioFixture() {
  const accounts = new Map<string, Account>()
  const sessions = new Map<string, CloudSession>()
  const configs = new Map<string, string>()
  const links: Account[] = []
  const restored: string[] = []
  const deleted: string[] = []
  const revoked: string[] = []
  const keys: string[] = []
  const requests: { id: string; method: string; key: string | null; tool?: string; arguments?: unknown }[] = []
  const created: CloudSession[] = []
  const toolLists = new Map<string, Gate<void>>()
  const sessionTools = new Map<string, string[]>()
  const activeChecks: string[] = []
  const heldChecks = new Map<string, Gate<void>>()
  const creationGates = new Map<string, Gate<void>>()
  const deletionGates = new Map<string, Gate<void>>()
  const replies = new Map<string, Gate<object | 'lost'>>()
  let rejectDeletes = false
  let rejectRevokes = false
  const acceptedKeys = new Set(['fixture-key', 'rotated-fixture-key'])
  const tools: Record<string, string[]> = {
    gmail: ['GMAIL_FETCH_EMAILS', 'GMAIL_SEND_EMAIL', 'GMAIL_ARCHIVE_EMAIL', 'GMAIL_NEW_ACTION'],
    slack: ['SLACK_FETCH_HISTORY'], googlecalendar: ['GOOGLECALENDAR_EVENTS_LIST'],
  }
  const options: NonNullable<WebServerOptions['appConnections']> = {
    pollMs: 15,
    provider(apiKey) {
      keys.push(apiKey)
      if (!acceptedKeys.has(apiKey)) throw new Error('upstream credential rejected')
      const connection = (id: string) => ({
        id, url: 'https://backend.composio.dev/mcp/' + id, headers: { 'x-api-key': apiKey },
      })
      return {
        async authConfig(app) {
          const id = 'ac_' + app.toolkit
          configs.set(id, app.toolkit)
          return id
        },
        async ownsAuthConfig(toolkit, authConfigId) { return configs.get(authConfigId) === toolkit },
        async link(userId, authConfigId) {
          const toolkit = configs.get(authConfigId)!
          const id = 'ca_' + toolkit + '_' + (links.length + 1)
          const account = { id, toolkit, userId, active: false }
          accounts.set(id, account)
          links.push(account)
          return { accountId: id, url: 'https://connect.composio.dev/fixture-' + id }
        },
        async activeAccounts(userId, toolkit) {
          return [...accounts.values()].filter(item => item.userId === userId && item.toolkit === toolkit && item.active).map(item => item.id)
        },
        async accountActive(userId, toolkit, authConfigId, accountId) {
          activeChecks.push(accountId)
          await heldChecks.get(accountId)?.promise
          const account = accounts.get(accountId)
          return account?.userId === userId && account.toolkit === toolkit && configs.get(authConfigId) === toolkit && account.active
        },
        async createSession(userId, toolkit, authConfigId, accountId) {
          if (accounts.get(accountId)?.active !== true) throw new Error('account is inactive')
          const id = 'trs_fixture_' + (created.length + 1)
          const session = { id, toolkit, account: accountId, userId, authConfigId }
          created.push(session)
          sessions.set(id, session)
          await creationGates.get(id)?.promise
          return connection(id)
        },
        async restoreSession(id) {
          restored.push(id)
          if (sessions.has(id)) return connection(id)
        },
        async deleteSession(id) {
          deleted.push(id)
          await deletionGates.get(id)?.promise
          if (rejectDeletes) throw new Error('unconfirmed delete')
          sessions.delete(id)
        },
        async disconnect(id) {
          revoked.push(id)
          if (rejectRevokes) throw new Error('unconfirmed revoke')
          if (accounts.has(id)) accounts.get(id)!.active = false
        },
      }
    },
    async fetch(input, init) {
      const url = new URL(String(input))
      const id = url.pathname.split('/').at(-1)!
      const session = sessions.get(id)
      const key = new Headers(init?.headers).get('x-api-key')
      if (init?.method !== 'POST') return new Response(null, { status: 405 })
      if (!key || !acceptedKeys.has(key)) return new Response(null, { status: 401 })
      const body = JSON.parse(String(init?.body))
      requests.push({ id, method: body.method, key, tool: body.params?.name, arguments: body.params?.arguments })
      if (!session) return new Response(null, { status: 404 })
      if (body.id === undefined) return new Response(null, { status: 202 })
      let result: object
      if (body.method === 'initialize') {
        result = { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: session.toolkit, version: '1' } }
      } else if (body.method === 'tools/list') {
        await toolLists.get(session.toolkit)?.promise
        result = { tools: (sessionTools.get(id) ?? tools[session.toolkit] ?? [session.toolkit.toUpperCase() + '_READ']).map(name => ({
          name, description: name, inputSchema: { type: 'object', properties: { subject: { type: 'string' } } },
        })) }
      } else {
        const held = await replies.get(body.params.name)?.promise
        if (held === 'lost') throw new TypeError('socket closed after provider accepted request')
        result = held ?? { content: [{ type: 'text', text: 'fixture result for ' + session.account }] }
      }
      return Response.json({ jsonrpc: '2.0', id: body.id, result })
    },
  }
  return {
    options, accounts, sessions, links, restored, deleted, revoked, keys, requests, created, acceptedKeys,
    toolLists, sessionTools, creationGates, deletionGates, replies, activeChecks, heldChecks,
    failDelete: (value: boolean) => { rejectDeletes = value },
    failRevoke: (value: boolean) => { rejectRevokes = value },
  }
}
