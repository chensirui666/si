import { mkdtemp, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { WebServer, type WebServerOptions } from '@agent-learning/server'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'
import { expect, type Page } from './chinese-fixture'
import { addWorkspace, authorize, observe, saveKey } from './test-utils'

export type RequestRow = {
  id: string; purpose: 'main' | 'title' | 'compaction' | 'goal-judge'; run_id: string | null; step_id: string | null
  model: string; provider: string; api: string; stop_reason: string
  started_at: number; first_output_at: number | null; ended_at: number; duration_ms: number
  input_tokens: number | null; output_tokens: number | null; cache_read_tokens: number | null; cache_write_tokens: number | null
}

export async function cacheTestServer(modelOptions: WebServerOptions['modelOptions']) {
  const root = await mkdtemp(join(tmpdir(), 'si-cache-e2e-'))
  const cwd = join(root, 'workspace')
  const dbPath = join(root, 'sessions.sqlite')
  function restartable(port = 0) {
    return new WebServer({
      port, sessionPath: dbPath, directoryPicker: async () => cwd,
      browserSecretPath: join(root, 'browser.json'), modelAuthPath: join(root, 'auth.json'),
      workspacePath: join(root, 'workspaces.json'), webSettingsPath: join(root, 'settings.json'),
      skillHome: join(root, 'skills'), globalContextDirectory: join(root, 'context'),
      mcpConfigDirectory: join(root, 'mcp'), plugins: { refreshOnStart: false },
      compaction: { triggerTokens: 80_000, keepRecentTokens: 4 }, modelOptions,
    })
  }
  let server = restartable()
  try {
    await mkdir(cwd)
    const start = await server.start()
    return { ...start, cwd,
      async restart(whileClosed?: () => void) {
        await server.close()
        whileClosed?.()
        server = restartable(Number(new URL(start.url).port))
        return server.start()
      },
      stop: () => server.close(),
      requests(sessionId: string) {
        const database = new DatabaseSync(dbPath, { readOnly: true, timeout: 1000 })
        try {
          return database.prepare('SELECT * FROM model_requests WHERE session_id = ? ORDER BY rowid').all(sessionId) as unknown as RequestRow[]
        } finally { database.close() }
      },
      async close() {
        try { await server.close() }
        finally { await rm(root, { recursive: true, force: true }) }
      },
    }
  } catch (error) {
    await server.close()
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

export async function setupCacheChat(page: Page, authUrl: string, key: string) {
  const observed = observe(page)
  await authorize(page, authUrl)
  const workspaceId = await addWorkspace(page)
  await saveKey(page, key)
  return { observed, workspaceId }
}

export async function submitCacheChat(page: Page, observed: ReturnType<typeof observe>, text: string) {
  const before = observed.updates.length
  const editor = page.getByRole('textbox', { name: '消息', exact: true })
  await editor.fill(text)
  const receipt = page.waitForResponse(response => new URL(response.url()).pathname === '/api/messages')
  await page.getByRole('button', { name: '发送', exact: true }).click()
  expect((await receipt).status()).toBe(202)
  await expect.poll(() => observed.updates.slice(before).some(({ update: { change } }) =>
    'running' in change && change.running === null), { timeout: 150_000 }).toBe(true)
  return observed.updates.slice(before)
}

export async function readCacheUsage(observed: ReturnType<typeof observe>, sessionId: string): Promise<NonNullable<ConversationSnapshot['modelUsage']>> {
  const snapshot = observed.snapshots.filter(event => event.sessionId === sessionId).at(-1)
  const update = observed.updates.filter(event => event.sessionId === sessionId && event.subscriptionId === snapshot?.subscriptionId
    && event.update.seq > snapshot.snapshot.seq && event.update.modelUsage).at(-1)
  const usage = update?.update.modelUsage ?? snapshot?.snapshot.modelUsage
  if (!usage) throw new Error('Missing session usage in WebSocket state.')
  return usage
}

export const cacheSummary = (page: Page) => page.locator('.session-usage-summary')
export const cachePanel = (page: Page) => page.getByRole('region', { name: '主对话累计用量' })
export const cacheMetric = (page: Page, label: string) =>
  cachePanel(page).locator('dl > div').filter({ has: page.getByText(label, { exact: true }) }).locator('dd')
