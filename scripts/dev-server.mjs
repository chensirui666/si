import { spawn } from 'node:child_process'
import { createRequire } from 'node:module'
import { createServer } from 'node:net'
import { constants } from 'node:os'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters } from 'node:util'
import { backendPackages, serverEntry } from './backend-packages.mjs'

const cwd = fileURLToPath(new URL('..', import.meta.url))
const require = createRequire(import.meta.url)
const npm = process.env.npm_execpath
const stages = new Set()
const shutdown = Promise.withResolvers()
let stopping = false

function stop(code) {
  if (stopping) return
  stopping = true
  process.exitCode = code
  shutdown.resolve()
}

function exitCode(code, signal) {
  return code ?? (signal ? 128 + constants.signals[signal] : 1)
}

function start(name, command, args, { env = process.env, build = false, watchServer = false } = {}) {
  const child = spawn(command, args, {
    cwd, env, detached: true, stdio: ['ignore', watchServer ? 'pipe' : 'inherit', 'inherit'],
  })
  const closed = new Promise(resolve => child.once('close', (code, signal) => {
    if (build && code === 0 && !stopping) stages.delete(stage)
    resolve(exitCode(code, signal))
  }))
  const stage = { child, closed }
  stages.add(stage)
  child.once('error', error => {
    console.error(`开发入口：无法启动 ${name}（${error.message}）。`)
    stop(1)
  })
  if (!build) child.once('exit', (code, signal) => {
    if (stopping) return
    const status = exitCode(code, signal)
    console.error(`开发入口：${name} 已退出（退出码 ${status}），正在停止其他进程。`)
    stop(status || 1)
  })
  if (watchServer) {
    // Node watch waits for edits even after the server process exits unexpectedly.
    child.stdout.pipe(process.stdout, { end: false })
    const lines = createInterface({ input: child.stdout })
    lines.on('line', line => {
      if (/^(Failed|Completed) running /.test(stripVTControlCharacters(line)) && line.includes(serverEntry)) {
        if (stopping) return
        console.error('开发入口：后端服务已退出，正在停止其他进程。')
        stop(1)
      }
    })
  }
  return closed
}

function runNpm(name, args, options) {
  return start(name, npm ? process.execPath : 'npm', npm ? [npm, ...args] : args, options)
}

function signalStages(signal) {
  for (const { child } of stages) {
    if (child.pid === undefined) continue
    try { process.kill(-child.pid, signal) }
    catch (error) { if (error.code !== 'ESRCH') throw error }
  }
}

process.on('SIGINT', () => stop(130))
process.on('SIGTERM', () => stop(143))

try {
  const build = runNpm('首次构建', ['run', 'build'], { build: true })
  const buildCode = await Promise.race([build, shutdown.promise])
  if (!stopping) {
    if (buildCode !== 0) {
      console.error(`开发入口：首次构建失败（退出码 ${buildCode}）。`)
      stop(buildCode)
    } else {
      const { listenOnLoopback, parseServerPort } = await import('../packages/server/dist/webserver/listen.js')
      const requestedPort = parseServerPort(process.env.AGENT_LEARNING_SERVER_PORT)
      const probe = createServer()
      const port = await listenOnLoopback(probe, requestedPort)
      await new Promise(resolve => probe.close(resolve))
      if (!stopping) {
        const env = {
          ...process.env,
          AGENT_LEARNING_SERVER_PORT: String(port),
          AGENT_LEARNING_DEV_PORT_FALLBACK: requestedPort === undefined ? String(port) : '',
        }
        // A completed TypeScript build updates this file, including when the module graph changes.
        const watchPaths = process.platform === 'darwin' ? backendPackages.map(path => `--watch-path=${path}/tsconfig.tsbuildinfo`) : []
        start('后端编译监听', process.execPath,
          [require.resolve('typescript/bin/tsc'), '-b', '--watch', '--preserveWatchOutput', ...backendPackages])
        runNpm('前端打包监听', ['--prefix', 'web', 'run', 'build:watch'])
        start('后端重启监听', process.execPath,
          ['--watch', '--watch-preserve-output', ...watchPaths, serverEntry], { env, watchServer: true })
      }
    }
  }
  await shutdown.promise
} catch (error) {
  console.error(`开发入口启动失败：${error.message}`)
  stop(1)
} finally {
  signalStages('SIGTERM')
  const deadline = setTimeout(() => signalStages('SIGKILL'), 5000)
  try { await Promise.all([...stages].map(stage => stage.closed)) }
  finally {
    clearTimeout(deadline)
    signalStages('SIGKILL')
  }
}
