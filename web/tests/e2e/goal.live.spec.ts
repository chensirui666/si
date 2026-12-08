import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { WebServer } from '@agent-learning/server'
import type { ConversationMessage, RunRecord, StartSessionAccepted } from '@agent-learning/server/protocol'
import type { Request, Route } from '@playwright/test'
import { createServer } from 'vite'
import { expect, test, type Page } from './chinese-fixture'
import { readLiveKey } from './live-key'
import { fixtureRequest } from './model-wire'
import { addWorkspace, authorize, observe, saveKey } from './test-utils'

test.use({ trace: 'off', screenshot: 'off', video: 'off' })

const baseline = new URL('../../../docs/eval/case-03/baseline.md', import.meta.url)
const nodeModules = fileURLToPath(new URL('../../../node_modules', import.meta.url))
const exec = promisify(execFile)
const regression = 'CASE03_STALE_RESULT'

const objective = [
  '修复地点搜索把旧查询的结果盖到新查询上的问题。只修改这个临时项目内的 src/search-state.js 和 test/，保持其他文件原样。',
  `本目标的第一轮只写回归测试。测试名称必须包含 ${regression}，用可控的 Promise 复现「杭」比「杭州西」晚返回时，旧结果错误覆盖新结果。用前台 bash 工具实际执行测试，并检查工具保存的断言失败和非零退出码。确认复现后结束本轮，简短说明结果，第一轮不要改实现。`,
  '由服务自动开启后续轮次后，再修复实现。只有当前输入的请求能更新页面。清空输入后旧请求应失效，旧请求迟到的错误不应覆盖新结果，当前错误应能通过下一次正常输入恢复。保留普通搜索和无结果提示。保留首轮回归测试，补充清空和错误的自动测试，再实际运行前台 npm test。',
  '每次验证都单独调用前台 bash，command 参数严格使用 npm test，让工具记录真实退出码。不要加管道、重定向、echo、其他命令或 shell 包装。',
  '完成条件是同一目标先有首轮真实失败，再有自动推进轮修复和全量 npm test 通过。报告修改的文件、测试结果及 npm run dev 的运行方式。',
].join('\n')

test('Feature 15 用例 34 真实模型凭一个目标修复搜索串台并通过独立复验', async ({ page, context }, testInfo) => {
  test.setTimeout(600_000)
  const keyFile = process.env.DEEPSEEK_LIVE_KEY_FILE
  test.skip(!keyFile, '未提供 DEEPSEEK_LIVE_KEY_FILE')
  const key = await readLiveKey(keyFile!)
  const temporary = await mkdtemp(join(tmpdir(), 'agent-goal-live-'))
  const workspace = join(temporary, 'workspace')
  const sessionPath = join(temporary, 'sessions.sqlite')
  const searchImplementation = join(workspace, 'src/search-state.js')
  let initialImplementation = ''
  let firstRoundKeptImplementation = false
  const judgments: { model: string; containsFailure: boolean; status?: number }[] = []
  const server = new WebServer({
    port: 0, sessionPath, directoryPicker: async () => workspace,
    skillHome: join(temporary, 'skill-home'), globalContextDirectory: join(temporary, 'global-context'),
    browserSecretPath: join(temporary, 'browser-auth.json'), modelAuthPath: join(temporary, 'auth.json'),
    workspacePath: join(temporary, 'workspaces.json'), webSettingsPath: join(temporary, 'settings.json'),
    modelOptions: { fetch: async (url, init) => {
      const body = fixtureRequest(url, String(init?.body)) as { model: string; messages: { role: string; content: unknown }[] }
      if (!body.messages.some(message => message.role === 'system' && String(message.content).includes('GOAL_VERDICT'))) {
        return globalThis.fetch(url, init)
      }
      const request = String(init?.body)
      const judgment: (typeof judgments)[number] = { model: body.model, containsFailure: request.includes(regression) && request.includes('Exit code 1') }
      const firstJudge = judgments.length === 0
      judgments.push(judgment)
      if (firstJudge) firstRoundKeptImplementation = (await readFile(searchImplementation, 'utf8')) === initialImplementation
      const response = await globalThis.fetch(url, init)
      judgment.status = response.status
      return response
    } },
  })
  const preview = await context.newPage()
  try {
    await prepareCase03(workspace)
    initialImplementation = await readFile(searchImplementation, 'utf8')
    await checkInChromium(preview, workspace, true)

    const observed = observe(page)
    const submissions: string[] = []
    page.on('request', request => {
      const path = new URL(request.url()).pathname
      if (request.method() === 'POST' && ['/api/sessions/start', '/api/messages'].includes(path)) submissions.push(path)
    })
    await authorize(page, (await server.start()).authUrl)
    const workspaceId = await addWorkspace(page)
    await saveKey(page, key)
    const editor = page.getByRole('textbox', { name: '消息', exact: true })
    await editor.fill(`/goal ${objective}`)
    const firstReply = page.waitForResponse(response => new URL(response.url()).pathname === '/api/sessions/start')
    await page.getByRole('button', { name: '发送', exact: true }).click()
    const accepted = await firstReply
    expect(accepted.status()).toBe(202)
    const { session } = await accepted.json() as StartSessionAccepted
    expect(session.workspaceId).toBe(workspaceId)

    const goalBar = page.getByRole('region', { name: '持续目标', exact: true })
    await expect(goalBar).toBeVisible()
    const currentGoal = () => {
      const snapshot = observed.snapshots.filter(item => item.sessionId === session.id).at(-1)?.snapshot
      const update = observed.updates.filter(item => item.sessionId === session.id && item.update.change.type === 'goal').at(-1)?.update
      return update?.change.type === 'goal' && update.seq > (snapshot?.seq ?? -1) ? update.change.goal : snapshot?.goal
    }
    await expect.poll(() => {
      const goal = currentGoal()
      const stalled = goal?.status === 'active' && goal.phase === 'waiting'
        && observed.updates.some(item => item.sessionId === session.id && item.update.run?.status === 'failed')
      return goal?.status === 'done' || goal?.status === 'paused' || stalled
    }, { timeout: 480_000 }).toBe(true)
    const goal = currentGoal()
    expect(goal).toMatchObject({ status: 'done' })
    await expect(goalBar).toHaveCount(0)
    await expect(page.getByRole('region', { name: '消息列表' })).toContainText('目标已完成。')
    expect(submissions).toEqual(['/api/sessions/start'])

    await server.close()
    const saved = readEvidence(sessionPath, session.id)
    const work = saved.runs.filter(run => run.goal?.id === goal!.id)
    const evidence = { revision: await revision(), provider: 'deepseek', model: work[0]?.modelId, goal,
      runs: work.map(({ id, goal, status }) => ({ id, goal, status })), judgments, firstRoundKeptImplementation, toolTests: saved.tests }
    await testInfo.attach('feature15-case34-session', {
      contentType: 'application/json', body: JSON.stringify(evidence, null, 2),
    })
    expect(work.length).toBeGreaterThanOrEqual(2)
    expect(goal!.turnsUsed).toBe(work.length)
    expect(work.every(run => run.status === 'completed')).toBe(true)
    expect(work[0]?.goal?.source).toBe('create')
    expect(work.slice(1).every(run => run.goal?.source === 'continue')).toBe(true)
    expect(work[1]?.goal?.sourceRunId).toBe(work[0]?.id)
    const failed = saved.tests.find(result => result.runId === work[0]!.id && result.failed && result.output.includes(regression))
    expect(failed).toMatchObject({ command: 'npm test', output: expect.stringMatching(/Exit code 1\s*$/) })
    expect(firstRoundKeptImplementation).toBe(true)
    const passed = saved.tests.filter(result => result.runId !== work[0]!.id && !result.failed && result.output.includes(regression)).at(-1)
    expect(passed).toMatchObject({ command: 'npm test', output: expect.stringMatching(/Exit code 0\s*$/) })
    expect(goal!.evidence).toContain(passed?.id)
    expect(judgments.some(judgment => judgment.containsFailure && judgment.status === 200)).toBe(true)
    expect(judgments.filter(judgment => judgment.status === 200).length).toBeGreaterThanOrEqual(work.length)

    const independent = await exec('npm', ['test'], { cwd: workspace, timeout: 30_000 })
    expect(independent.stdout).toContain(regression)
    expect(independent.stdout).toMatch(/(?:#|ℹ)\s+fail\s+0\b/)
    await checkInChromium(preview, workspace, false)
    await testInfo.attach('feature15-case34-evidence', {
      contentType: 'application/json',
      body: JSON.stringify({ ...evidence, independentTests: independent.stdout,
        chromium: ['原版复现', '乱序响应', '清空后迟到响应', '当前错误后恢复', '迟到错误', '普通搜索', '无结果'] }, null, 2),
    })
  } finally {
    await Promise.allSettled([preview.close(), context.clearCookies(), server.close()])
    await rm(temporary, { recursive: true, force: true })
  }
})

async function prepareCase03(workspace: string) {
  const source = await readFile(baseline, 'utf8')
  const files = [...source.matchAll(/^cat > ([\w./-]+) <<'CASE03_INPUT'\n([\s\S]*?)^CASE03_INPUT$/gm)]
  expect(files.map(match => match[1])).toEqual([
    'README.md', 'package.json', 'index.html', 'vite.config.js', 'src/main.jsx', 'src/search-state.js', 'test/search-state.test.js',
  ])
  await Promise.all(files.map(async ([, path, contents]) => {
    const target = join(workspace, path!)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, contents!)
  }))
  await symlink(nodeModules, join(workspace, 'node_modules'), 'dir')
}

async function checkInChromium(page: Page, workspace: string, baselineBug: boolean) {
  const vite = await createServer({ root: workspace, configLoader: 'runner', logLevel: 'error',
    server: { host: '127.0.0.1', port: 0, strictPort: true } })
  try {
    await vite.listen()
    const url = vite.resolvedUrls?.local[0]
    if (!url) throw new Error('临时搜索站点没有监听地址')
    await page.goto(url)
    const input = page.getByRole('textbox', { name: '地名' })
    const status = page.getByRole('status')
    const results = page.getByRole('list', { name: '搜索结果' })
    const pending = new Map<string, { route: Route; finished: Promise<void> }>()
    await page.route('**/api/places?*', route => {
      const request = route.request()
      const query = new URL(request.url()).searchParams.get('q')!
      const finished = new Promise<void>(resolve => {
        const settled = (value: Request) => {
          if (value !== request) return
          page.off('requestfinished', settled)
          page.off('requestfailed', settled)
          resolve()
        }
        page.on('requestfinished', settled)
        page.on('requestfailed', settled)
      })
      pending.set(query, { route, finished })
    })
    const search = async (query: string) => {
      await input.fill(query)
      await expect.poll(() => pending.has(query)).toBe(true)
    }
    const release = async (query: string) => {
      const { route, finished } = pending.get(query)!
      pending.delete(query)
      if (!route.request().failure()) {
        try { await route.fulfill({ response: await route.fetch() }) }
        catch (error) { if (!route.request().failure()) throw error }
      }
      await finished
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    }

    await search('杭')
    await search('杭州西')
    await release('杭州西')
    await expect(results).toHaveText('杭州西湖')
    await release('杭')
    await expect(input).toHaveValue('杭州西')
    await expect(results).toHaveText(baselineBug ? '杭州东站' : '杭州西湖')
    if (baselineBug) return

    await search('杭')
    await input.clear()
    await expect(status).toHaveText('请输入地名')
    await release('杭')
    await expect(status).toHaveText('请输入地名')
    await expect(results).toHaveCount(0)

    await search('出错')
    await release('出错')
    await expect(status).toHaveText('查询失败，请重试')
    await search('北京')
    await release('北京')
    await expect(results).toHaveText('北京故宫')

    await search('出错')
    await search('北京')
    await release('北京')
    await expect(results).toHaveText('北京故宫')
    await release('出错')
    await expect(results).toHaveText('北京故宫')
    await expect(status).toBeEmpty()

    await search('没有结果')
    await release('没有结果')
    await expect(status).toHaveText('没有匹配的地点')
    await expect(results).toHaveCount(0)
  } finally {
    await page.unroute('**/api/places?*')
    await vite.close()
  }
}

function readEvidence(path: string, sessionId: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    const runs = db.prepare('SELECT data FROM runs WHERE session_id = ? ORDER BY seq').all(sessionId)
      .map(row => JSON.parse(String(row.data)) as RunRecord)
    const history = db.prepare('SELECT run_id, data FROM messages WHERE session_id = ? ORDER BY seq').all(sessionId)
      .map(row => ({ runId: String(row.run_id), entry: JSON.parse(String(row.data)) as ConversationMessage }))
    const entries = new Map(history.map(({ entry }) => [entry.id, entry]))
    const tests = history.flatMap(({ runId, entry: { id, message, toolCall } }) => {
      if (message.role !== 'toolResult' || message.toolName !== 'bash' || !toolCall) return []
      const assistant = entries.get(toolCall.assistantMessageId)?.message
      const call = assistant?.role === 'assistant' ? assistant.content[toolCall.contentIndex] : undefined
      if (call?.type !== 'toolCall' || call.id !== message.toolCallId) return []
      const command = toolCall.actualArguments?.command ?? call.arguments.command
      if (typeof command !== 'string' || !/\bnpm\s+test\b/.test(command)) return []
      const output = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
      return [{ id, runId, command, failed: message.isError, output }]
    })
    return { runs, tests }
  } finally { db.close() }
}

async function revision() {
  const { stdout } = await exec('git', ['describe', '--always', '--dirty'], { cwd: fileURLToPath(new URL('../../..', import.meta.url)) })
  return stdout.trim()
}
