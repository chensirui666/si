import { expect, it, onTestFinished, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { cp, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { createServer, type AddressInfo } from 'node:net'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const workspaces = ['credentials', 'model', 'agent', 'mcp', 'scheduler', 'coding-agent', 'server']
const root = fileURLToPath(new URL('../../../', import.meta.url))
const traceFile = 'processes.jsonl'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'agent-dev-'))
  onTestFinished(() => rm(directory, { recursive: true, force: true }))
  const fixtureHome = join(directory, 'home')
  await mkdir(fixtureHome)
  // Keep edits and emitted files away from the developer's checkout.
  for (const path of ['packages', 'web', 'scripts', 'package.json', 'tsconfig.base.json']) {
    await cp(join(root, path), join(directory, path), {
      recursive: true,
      filter: source => !/\/(node_modules|test-results|dist|\.cache|tsconfig\.tsbuildinfo)$/.test(source),
    })
  }
  const modules = join(directory, 'node_modules')
  await mkdir(join(modules, '@agent-learning'), { recursive: true })
  for (const name of await readdir(join(root, 'node_modules'))) {
    if (name !== '@agent-learning' && name !== 'agent-learning-web' && !name.startsWith('.vite')) {
      await symlink(join(root, 'node_modules', name), join(modules, name))
    }
  }
  for (const name of workspaces) {
    await symlink(join(directory, 'packages', name), join(modules, '@agent-learning', name))
  }
  await symlink(join(directory, 'web'), join(modules, 'agent-learning-web'))

  const trace = join(directory, traceFile)
  const preload = join(directory, 'trace.mjs')
  await writeFile(trace, '')
  await writeFile(preload, `import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(trace)}, JSON.stringify({
  pid: process.pid, parent: process.ppid, args: process.argv.slice(1)
}) + '\\n')
`)
  async function processes() {
    const data = await readFile(trace, 'utf8')
    return data.trim().split('\n').filter(Boolean).map(line =>
      JSON.parse(line) as { pid: number; parent: number; args: string[] })
  }

  function run(command: 'start' | 'dev', port?: number) {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: fixtureHome,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
      AGENT_LEARNING_BROWSER_AUTH_FILE: join(directory, 'private/browser-auth.json'),
      AGENT_LEARNING_MODEL_AUTH_FILE: join(directory, 'private/auth.json'),
      AGENT_LEARNING_MODELS_CONFIG_FILE: join(directory, 'private/models.json'),
      AGENT_LEARNING_SESSION_FILE: join(directory, 'private/sessions.sqlite'),
    }
    delete env.AGENT_LEARNING_SERVER_PORT
    delete env.AGENT_LEARNING_DEV_PORT_FALLBACK
    if (port !== undefined) env.AGENT_LEARNING_SERVER_PORT = String(port)
    const child = spawn('npm', command === 'start' ? ['start'] : ['run', 'dev'], {
      cwd: directory, env, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let output = ''
    child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk })
    child.stderr.setEncoding('utf8').on('data', chunk => { output += chunk })
    const closed = once(child, 'close').then(([code, signal]) => code ?? (signal === 'SIGTERM' ? 143 : signal === 'SIGINT' ? 130 : null))
    onTestFinished(async () => {
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 7000)
      try { await closed } finally { clearTimeout(timer) }
    })
    return {
      child, closed,
      log: () => output.replace(/\?token=\S+/g, '?token=[hidden]'),
      links: () => [...output.matchAll(/打开聊天：(http:\/\/[^\s]+)/g)].map(match => new URL(match[1]!)),
    }
  }
  return { directory, processes, run }
}

async function bind(port = 0) {
  const listener = createServer()
  const listening = once(listener, 'listening')
  listener.listen(port, '127.0.0.1')
  await listening
  const close = () => new Promise<void>(resolve => listener.close(() => resolve()))
  onTestFinished(close)
  return { port: (listener.address() as AddressInfo).port, close }
}

async function freePort() {
  const socket = await bind()
  await socket.close()
  return socket.port
}

async function firstAvailablePort(hold: boolean) {
  for (let port = 3000; port <= 3019; port++) {
    try {
      const socket = await bind(port)
      if (!hold) await socket.close()
      return socket
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
    }
  }
  throw new Error('测试需要 3000–3019 范围内有可用端口')
}

type Run = ReturnType<Awaited<ReturnType<typeof fixture>>['run']>
async function waitFor(run: Run, condition: () => boolean, reason: string, timeout = 30000) {
  const deadline = Date.now() + timeout
  while (!condition() && run.child.exitCode === null && run.child.signalCode === null && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 60))
  }
  if (!condition()) {
    const diagnostics = run.log().trim().split('\n').slice(-12)
    throw new Error([reason, ...diagnostics].join('\n'))
  }
}

async function ready(run: Run, count = 1) {
  await waitFor(run, () => run.links().length >= count, '开发或日常入口未打印聊天链接', count === 1 ? 90000 : undefined)
  return run.links()[count - 1]!
}

async function authorize(link: URL) {
  const response = await fetch(link, { redirect: 'manual' })
  expect(response.status).toBe(303)
  const cookie = response.headers.get('set-cookie')!.split(';')[0]!
  expect((await fetch(link.origin, { headers: { Cookie: cookie } })).status).toBe(200)
  return { Cookie: cookie }
}

async function appendSource(directory: string, path: string, source: string) {
  const file = join(directory, path)
  await writeFile(file, await readFile(file, 'utf8') + '\n' + source + '\n')
}

async function expectStopped(pids: number[], port: number) {
  await (await bind(port)).close()
  await vi.waitFor(() => {
    for (const pid of new Set(pids)) expect(() => process.kill(pid, 0)).toThrow(/ESRCH/)
  }, { timeout: 2000 })
}

it('根 dev 首次构建前后端，跟踪七个包与网页改动，顺延后重启不漂移，退出清理全部进程', async () => {
  const { directory, processes, run } = await fixture()
  const occupied = await firstAvailablePort(true)
  const expected = (await firstAvailablePort(false)).port
  const dev = run('dev')
  const link = await ready(dev)
  expect(Number(link.port)).toBe(expected)
  expect(dev.links()).toHaveLength(1)
  expect(dev.log()).not.toMatch(/5173|开发入口：http/)
  expect(dev.log()).toContain(`默认端口 127.0.0.1:3000 已被占用，已顺延至 127.0.0.1:${expected}`)
  expect(dev.log()).toContain('GitHub MCP App')
  const headers = await authorize(link)
  await waitFor(dev, () => dev.log().includes('Watching for file changes') && dev.log().includes('watching for file changes'), '前后端监听未启动')
  await occupied.close()
  for (const name of workspaces) {
    const path = `packages/${name}/src/${name === 'server' ? 'main' : 'index'}.ts`
    const count = dev.links().length
    await appendSource(directory, path, `// Dev watcher check: ${name}`)
    expect((await ready(dev, count + 1)).port).toBe(link.port)
    expect((await fetch(link.origin, { headers })).status).toBe(200)
  }

  const marker = 'single-port-dev-watcher-check'
  const count = dev.links().length
  await appendSource(directory, 'web/src/main.tsx', `document.documentElement.dataset.devWatcherCheck = '${marker}'`)
  await vi.waitFor(async () => {
    const html = await (await fetch(link.origin, { headers })).text()
    const script = /<script[^>]+src="([^"]+)/.exec(html)?.[1]
    expect(Boolean(script)).toBe(true)
    expect((await readFile(join(directory, 'web/dist', script!), 'utf8')).includes(marker)).toBe(true)
    const bundle = await fetch(new URL(script!, link), { headers })
    expect(bundle.status).toBe(200)
    expect((await bundle.text()).includes(marker)).toBe(true)
  }, { timeout: 15000, interval: 100 })
  expect(dev.links()).toHaveLength(count)
  const nodes = await processes()
  dev.child.kill('SIGINT')
  expect(await dev.closed).toBe(130)
  const backend = nodes.filter(node => node.args[0]?.endsWith('/packages/server/dist/main.js'))
  expect(backend.length).toBeGreaterThanOrEqual(8)
  await expectStopped([...nodes.map(node => node.pid), ...backend.map(node => node.parent)], expected)

  const dailyBlocker = await firstAvailablePort(true)
  const dailyPort = (await firstAvailablePort(false)).port
  const conflict = run('start', dailyBlocker.port)
  expect(await conflict.closed).toBe(1)
  expect(conflict.log()).toContain(`127.0.0.1:${dailyBlocker.port} 已被占用`)
  expect(conflict.links()).toHaveLength(0)
  await writeFile(join(directory, traceFile), '')
  const start = run('start')
  const dailyLink = await ready(start)
  expect(Number(dailyLink.port)).toBe(dailyPort)
  expect(start.log()).toContain('GitHub MCP App')
  await authorize(dailyLink)
  const dailyNodes = await processes()
  expect(dailyNodes).toHaveLength(2)
  expect(dailyNodes.some(node => node.args[0]?.endsWith('scripts/start.mjs'))).toBe(true)
  start.child.kill('SIGTERM')
  await start.closed
  await expectStopped(dailyNodes.map(node => node.pid), dailyPort)
}, 180000)

it('根 start 缺少后端或前端产物时提示先构建', async () => {
  const { directory, run } = await fixture()
  await mkdir(join(directory, 'web/dist'))
  await writeFile(join(directory, 'web/dist/index.html'), 'fixture')
  const missingBackend = run('start')
  expect(await missingBackend.closed).toBe(1)
  expect(missingBackend.log()).toMatch(/packages\/server\/dist\/main\.js.*请先运行 npm run build/)
  await rm(join(directory, 'web/dist/index.html'))
  for (const name of workspaces) {
    const dist = join(directory, 'packages', name, 'dist')
    await mkdir(join(dist, name === 'server' ? 'webserver' : '.'), { recursive: true })
    await writeFile(join(dist, name === 'server' ? 'webserver/index.js' : 'index.js'), '')
  }
  await writeFile(join(directory, 'packages/server/dist/main.js'), 'throw new Error("unexpected startup")')
  const missingWeb = run('start')
  expect(await missingWeb.closed).toBe(1)
  expect(missingWeb.log()).toMatch(/web\/dist\/index\.html.*请先运行 npm run build/)
  expect(missingWeb.log()).not.toContain('unexpected startup')
}, 15000)

it.each([
  ['后端', 'packages/server/src/main.ts'],
  ['前端', 'web/src/main.tsx'],
])('首次%s构建失败时停止，旧产物不会启动', async (_label, path) => {
  const { directory, run } = await fixture()
  await mkdir(join(directory, 'packages/server/dist'))
  await writeFile(join(directory, 'packages/server/dist/main.js'), 'console.log("stale server")')
  await appendSource(directory, path, 'const brokenBuild: number = "type error"')
  const dev = run('dev')
  expect(await dev.closed).toBe(2)
  expect(dev.log()).toMatch(/error TS2322/)
  expect(dev.log()).toContain('首次构建失败')
  expect(dev.log()).not.toMatch(/stale server|打开聊天：|build:watch|Watching for file changes/)
}, 60000)

it.each(['后端编译监听', '前端打包监听', '后端重启监听'] as const)('%s 异常退出时结束整个开发入口', async (stage) => {
  const { processes, run } = await fixture()
  const port = await freePort()
  const dev = run('dev', port)
  await ready(dev)
  await waitFor(dev, () => dev.log().includes('Watching for file changes') && dev.log().includes('watching for file changes'), '监听未就绪')
  const nodes = await processes()
  const backend = nodes.filter(node => node.args[0]?.endsWith('/packages/server/dist/main.js'))
  const target = {
    后端编译监听: nodes.find(node => node.args[0]?.endsWith('/tsc') && node.args.includes('--watch'))?.pid,
    前端打包监听: nodes.find(node => /\/vite(?:\.js)?$/.test(node.args[0] ?? '') && node.args.includes('--watch'))?.pid,
    后端重启监听: backend.at(-1)?.parent,
  }[stage]
  expect(target).toBeDefined()
  process.kill(target!, 'SIGKILL')
  expect(await dev.closed).toBe(137)
  expect(dev.log()).toContain(`${stage} 已退出（退出码 137）`)
  await expectStopped([...nodes.map(node => node.pid), ...backend.map(node => node.parent)], port)
}, 120000)
