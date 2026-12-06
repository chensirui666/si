import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmod, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { readToolOutputRange } from './tool-result-retention.js'

export const MAX_OUTPUT_BYTES = 50 * 1024
export const MAX_OUTPUT_LINES = 2000
const MAX_FINISHED_JOBS = 100
// UTF-8 needs at most three bytes per UTF-16 code unit. Beyond this size the text
// cannot fit the 12,500-token estimate at four code units per token.
const MAX_INLINE_BASH_BYTES = 150_000
export const MAX_BASH_EXTENSION_BYTES = 4 * 1024 * 1024

export type ToolOutputFile = { path: string; size: number }
export type BashCapture = {
  status: string
  nested?: true
  source?: ToolOutputFile
  overflow?: true
  legacyNestedContent?: string
}
export type BashOutputMode = { nested?: boolean; record(capture: BashCapture): void }
const bashCapture = Symbol('Bash capture')

export function markBashCapture(capture: BashCapture) {
  return { [bashCapture]: capture }
}

export function getBashCapture(details: readonly unknown[]) {
  for (const detail of details) {
    if (detail && typeof detail === 'object' && bashCapture in detail) {
      return (detail as ReturnType<typeof markBashCapture>)[bashCapture]
    }
  }
}

export type RunningBashJob = { jobId: string; command: string; status: 'running' }
export type FinishedBashJob = {
  jobId: string
  command: string
  status: 'exited' | 'stopped' | 'failed'
  exitCode: number | null
  signal: NodeJS.Signals | null
  reason?: string
}
type BashJob = RunningBashJob | FinishedBashJob
type JobRecord<T extends BashJob> = { sessionId: string; view: T; output: Buffer }
type RunningJobRecord = JobRecord<RunningBashJob> & { stop: AbortController; done: Promise<FinishedBashJob> }

type SearchBinary = 'fd' | 'rg'
type ChildResult = { code: number | null; signal: NodeJS.Signals | null; stderr: string; stopped?: string; aborted?: boolean }
type RunOptions = {
  cwd: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  stdout?: (chunk: Buffer) => boolean | void
  outputFd?: number
  processGroup?: boolean
  timeout?: number
  onSpawn?: () => void
  output?: (chunk: Buffer, stream: 'stdout' | 'stderr') => void
  abortMessage?: string
}

// GitHub's official release assets and published SHA-256 digests.
const releases = {
  fd: {
    base: 'https://github.com/sharkdp/fd/releases/download/v10.3.0/',
    prefix: 'fd-v10.3.0',
    assets: {
      'darwin-arm64': ['aarch64-apple-darwin', '0570263812089120bc2a5d84f9e65cd0c25e4a4d724c80075c357239c74ae904'],
      'darwin-x64': ['x86_64-apple-darwin', '50d30f13fe3d5914b14c4fff5abcbd4d0cdab4b855970a6956f4f006c17117a3'],
      'linux-arm64': ['aarch64-unknown-linux-musl', '996b9b1366433b211cb3bbedba91c9dbce2431842144d925428ead0adf32020b'],
      'linux-x64': ['x86_64-unknown-linux-musl', '2b6bfaae8c48f12050813c2ffe1884c61ea26e750d803df9c9114550a314cd14'],
    },
  },
  rg: {
    base: 'https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/',
    prefix: 'ripgrep-15.1.0',
    assets: {
      'darwin-arm64': ['aarch64-apple-darwin', '378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715'],
      'darwin-x64': ['x86_64-apple-darwin', '64811cb24e77cac3057d6c40b63ac9becf9082eedd54ca411b475b755d334882'],
      'linux-arm64': ['aarch64-unknown-linux-gnu', '2b661c6ef508e902f388e9098d9c4c5aca72c87b55922d94abdba830b4dc885e'],
      'linux-x64': ['x86_64-unknown-linux-musl', '1c9297be4a084eea7ecaedf93eb03d058d6faae29bbc57ecdaf5063921491599'],
    },
  },
} as const

async function downloadArchive(url: string, signal: AbortSignal): Promise<Buffer> {
  const response = await fetch(url, { signal })
  if (!response.ok || !response.body) {
    await response.body?.cancel().catch(() => {})
    throw new Error(`下载返回 HTTP ${response.status}`)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, bytes)
      bytes += value.length
      if (bytes > 16 * 1024 * 1024) throw new Error('下载文件超过 16 MiB')
      chunks.push(value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
}

function stopGroup(child: ChildProcess) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    // macOS may report EPERM for a group whose only member has just exited.
    if (code === 'EPERM') child.kill('SIGKILL')
    else if (code !== 'ESRCH') throw error
  }
}

function decodeTail(bytes: Buffer) {
  let start = 0
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++
  return bytes.subarray(start).toString('utf8')
}

export class ToolRuntime {
  private readonly shutdown = new AbortController()
  private readonly tasks = new Set<Promise<unknown>>()
  private readonly binaries = new Map<SearchBinary, string>()
  private readonly startingJobs = new Map<string, RunningJobRecord>()
  private readonly runningJobs = new Map<string, RunningJobRecord>()
  private readonly finishedJobs = new Map<string, JobRecord<FinishedBashJob>>()
  private readonly sessionDirectories = new Map<string, Promise<string>>()
  private directory?: Promise<string>
  private closing?: Promise<void>

  constructor(private readonly onActivityChanged?: (sessionId: string) => void) {}

  close(): Promise<void> {
    return this.closing ??= this.cleanup()
  }

  private async cleanup() {
    this.shutdown.abort(new Error('服务关闭'))
    await Promise.allSettled(this.tasks)
    if (this.directory) {
      const path = await this.directory.catch(() => undefined)
      if (path) await rm(path, { recursive: true, force: true })
    }
  }

  private active<T>(signal: AbortSignal, callback: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = AbortSignal.any([this.shutdown.signal, signal])
    const task = Promise.resolve().then(() => {
      combined.throwIfAborted()
      return callback(combined)
    })
    this.tasks.add(task)
    task.then(() => this.tasks.delete(task), () => this.tasks.delete(task))
    return task
  }

  private temporaryDirectory(sessionId?: string): Promise<string> {
    const shared = this.directory ??= mkdtemp(join(tmpdir(), 'agent-learning-tools-'))
    if (!sessionId) return shared
    const cached = this.sessionDirectories.get(sessionId)
    if (cached) return cached
    const directory = shared.then(path => mkdtemp(join(path, 'session-')))
    this.sessionDirectories.set(sessionId, directory)
    void directory.catch(() => this.sessionDirectories.delete(sessionId))
    return directory
  }

  saveTemporary(content: string, sessionId?: string): Promise<string> {
    return this.active(this.shutdown.signal, async () => {
      const path = join(await this.temporaryDirectory(sessionId), `output-${randomUUID()}.txt`)
      await writeFile(path, content, { mode: 0o600, flag: 'wx' })
      return path
    })
  }

  prepare(binary: SearchBinary, cwd: string, signal: AbortSignal): Promise<string> {
    return this.active(signal, async activeSignal => {
      const cached = this.binaries.get(binary)
      if (cached) return cached

      for (const candidate of binary === 'fd' ? ['fd', 'fdfind'] : ['rg']) {
        try {
          const result = await this.run(candidate, ['--version'], { cwd, signal: activeSignal, timeout: 5 })
          if (result.code === 0 && !result.stopped) return candidate
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
        }
      }

      const downloadSignal = AbortSignal.any([activeSignal, AbortSignal.timeout(120_000)])
      let installation: string | undefined
      try {
        const release = releases[binary]
        const platform = `${process.platform}-${process.arch}` as keyof typeof release.assets
        const asset = release.assets[platform]
        if (!asset) throw new Error(`没有适用于 ${platform} 的自动下载包`)
        const [target, digest] = asset
        const name = `${release.prefix}-${target}`
        const archive = await downloadArchive(`${release.base}${name}.tar.gz`, downloadSignal)
        if (createHash('sha256').update(archive).digest('hex') !== digest) throw new Error('下载校验失败')

        installation = await mkdtemp(join(await this.temporaryDirectory(), `${binary}-`))
        const archivePath = join(installation, 'release.tar.gz')
        const executablePath = join(installation, binary)
        await writeFile(archivePath, archive, { mode: 0o600 })
        const executable = await open(executablePath, 'wx', 0o600)
        try {
          const result = await this.run('/usr/bin/tar', ['-xOf', archivePath, `${name}/${binary}`], {
            cwd, signal: downloadSignal, outputFd: executable.fd,
          })
          if (result.code !== 0 || result.stopped) throw new Error(result.stopped ?? (result.stderr || '解压失败'))
        } finally {
          await executable.close()
        }
        await chmod(executablePath, 0o700)
        const version = await this.run(executablePath, ['--version'], { cwd, signal: downloadSignal })
        if (version.code !== 0 || version.stopped) throw new Error(version.stopped ?? '下载的程序无法运行')
        await rm(archivePath)
        this.binaries.set(binary, executablePath)
        return executablePath
      } catch (error) {
        if (installation) await rm(installation, { recursive: true, force: true })
        activeSignal.throwIfAborted()
        throw new Error(`${binary} 不可用，下载或准备失败：${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  run(command: string, args: string[], options: RunOptions): Promise<ChildResult> {
    return this.active(options.signal, signal => new Promise((resolve, reject) => {
      const { cwd, stdout, outputFd, processGroup = false, timeout, env, onSpawn, output, abortMessage = '任务已取消' } = options
      const child = spawn(command, args, {
        cwd, env, detached: processGroup,
        stdio: ['ignore', outputFd ?? 'pipe', processGroup ? outputFd ?? 'pipe' : 'pipe'],
      })
      const decoder = new StringDecoder('utf8')
      let stderr = ''
      let stopped: string | undefined
      let aborted = false
      let timer: ReturnType<typeof setTimeout> | undefined
      let error: Error | undefined

      const stop = (reason: string, cancelled = false) => {
        if (stopped || error || child.exitCode !== null || child.signalCode !== null) return
        stopped = reason
        aborted = cancelled
        if (processGroup) stopGroup(child)
        else child.kill('SIGKILL')
      }
      const onAbort = () => stop(this.shutdown.signal.aborted ? '服务关闭' : abortMessage, true)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      if (onSpawn) child.once('spawn', () => { if (!signal.aborted) onSpawn() })

      if (timeout !== undefined) {
        const deadline = performance.now() + timeout * 1000
        const checkDeadline = () => {
          const remaining = deadline - performance.now()
          if (remaining > 0) timer = setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647))
          else stop(`执行超时（${timeout} 秒）`)
        }
        checkDeadline()
      }

      child.stdout?.on('data', (chunk: Buffer) => {
        if (output) { output(chunk, 'stdout'); return }
        if (stopped) return
        try {
          if (stdout?.(chunk) === false) stop('达到结果上限')
        } catch (cause) {
          stop('处理工具输出失败')
          error = cause instanceof Error ? cause : new Error(String(cause))
        }
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (output) output(chunk, 'stderr')
        else stderr = (stderr + decoder.write(chunk)).slice(-4096)
      })
      child.once('error', cause => { error = cause })
      // The tool has ended when its foreground command exits. Reap background jobs in its group.
      if (processGroup) child.once('exit', () => stopGroup(child))
      child.once('close', (code, exitSignal) => {
        signal.removeEventListener('abort', onAbort)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve({ code, signal: exitSignal, stderr: (stderr + decoder.end()).trim(), stopped, aborted })
      })
    }))
  }

  bash(command: string, cwd: string, signal: AbortSignal, timeout = 240, sessionId?: string, outputMode?: BashOutputMode): Promise<string> {
    return this.runWithSavedOutput('/bin/bash', ['-c', command], cwd, signal, timeout, undefined, sessionId, outputMode)
  }

  async gitReadOnly([verb, ...options]: string[], cwd: string, signal: AbortSignal, timeout = 30, sessionId?: string, outputMode?: BashOutputMode): Promise<string> {
    const deadline = performance.now() + timeout * 1000
    const env = {
      PATH: '/usr/bin:/bin',
      LANG: process.env.LANG,
      GIT_CONFIG_SYSTEM: '/dev/null',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ALLOW_PROTOCOL: '',
      GIT_NO_LAZY_FETCH: '1',
    }
    const config = ['--no-pager', '--no-optional-locks',
      '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', '-c', 'submodule.recurse=false', '-c', 'diff.autoRefreshIndex=false']
    // A working-tree comparison can otherwise run Git's configured conversion commands.
    const chunks: Buffer[] = []
    let bytes = 0
    const result = await this.run('git', [...config, 'config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|process|required)$'], {
      cwd, env, signal, timeout: Math.min(timeout, 5),
      stdout(chunk) {
        bytes += chunk.length
        if (bytes > MAX_OUTPUT_BYTES) return false
        chunks.push(chunk)
      },
    })
    if (result.stopped || (result.code !== 0 && result.code !== 1)) {
      throw Object.assign(new Error(result.stopped ?? '无法读取 Git 配置'), result.aborted ? { code: 'interrupted' } : {})
    }
    const filters = [...new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean))]
      .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
    const flags = verb === 'diff' ? ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'] : ['--ignore-submodules=all']
    const remaining = (deadline - performance.now()) / 1000
    if (remaining <= 0) throw new Error(`执行超时（${timeout} 秒）`)
    return this.runWithSavedOutput('git', [...config, ...filters, verb!, ...flags, ...options], cwd, signal, remaining, env, sessionId, outputMode)
  }

  private runWithSavedOutput(command: string, args: string[], cwd: string, signal: AbortSignal, timeout?: number,
    env?: NodeJS.ProcessEnv, sessionId?: string, outputMode?: BashOutputMode): Promise<string> {
    return this.active(signal, async activeSignal => {
      const nested = outputMode?.nested
      // Top-level captures are consumed while a session may already be closing.
      const path = join(await this.temporaryDirectory(outputMode && !nested ? undefined : sessionId), `bash-${randomUUID()}.txt`)
      const file = await open(path, 'wx+', 0o600)
      let keep = false
      try {
        const result = await this.run(command, args, {
          cwd, signal: activeSignal, outputFd: file.fd, processGroup: true, timeout, env,
        })
        const size = (await file.stat()).size
        const status = result.stopped ?? (result.code === null ? `进程因 ${result.signal} 结束` : `退出码 ${result.code}`)
        const trailer = [result.stderr, status].filter(Boolean).join('\n')
        const record = (value: Omit<BashCapture, 'status' | 'nested'> = {}) =>
          outputMode?.record({ ...value, status, ...(nested && { nested: true }) })
        const finish = (text: string) => {
          if (result.code !== 0 || result.stopped) throw Object.assign(new Error(text), result.aborted ? { code: 'interrupted' } : {})
          return text
        }
        if (outputMode && size <= (nested ? MAX_BASH_EXTENSION_BYTES : MAX_INLINE_BASH_BYTES)) {
          const bytes = await readToolOutputRange(file, 0, size)
          record()
          return finish([bytes.toString('utf8'), trailer].filter(Boolean).join('\n'))
        }
        if (outputMode && !nested) {
          const head = await readToolOutputRange(file, 0, 1_500 * 4)
          const tail = await readToolOutputRange(file, size - 500 * 4, 500 * 4)
          const prefix = Array.from(head.toString('utf8')).slice(0, 1_500).join('')
          const suffix = Array.from(`${decodeTail(tail)}\n${trailer}`).slice(-500).join('')
          let notice = '[工具结果中间已省略]'
          try {
            const end = Buffer.from('\n' + trailer)
            const { bytesWritten } = await file.write(end, 0, end.length, size)
            if (bytesWritten !== end.length) throw new Error('未完整写入退出状态')
            record({ source: { path, size: size + bytesWritten }, overflow: true })
            keep = true
          } catch {
            record({ overflow: true })
            notice = '[工具结果中间已省略，原文未保存。]'
          }
          return finish([prefix, notice, suffix].join('\n'))
        }
        const length = Math.min(size, MAX_OUTPUT_BYTES)
        const bytes = await readToolOutputRange(file, size - length, length)
        let output = decodeTail(bytes)
        const lines = output.split('\n')
        const trailingNewline = lines.at(-1) === '' ? 1 : 0
        if (size > bytes.length || lines.length - trailingNewline > MAX_OUTPUT_LINES) {
          output = lines.slice(-MAX_OUTPUT_LINES - trailingNewline).join('\n')
          output += `\n[输出已截断] 完整输出已保存到 ${path}`
          keep = true
        }
        const text = [output, trailer].filter(Boolean).join('\n')
        if (outputMode) {
          record({ source: { path, size }, overflow: true, legacyNestedContent: text })
          return finish(status)
        }
        return finish(text)
      } finally {
        await file.close()
        if (!keep) await rm(path, { force: true })
      }
    })
  }

  startBashJob(sessionId: string, command: string, cwd: string, signal: AbortSignal, timeout?: number): Promise<RunningBashJob> {
    return new Promise((resolve, reject) => {
      const jobId = randomUUID()
      const view: RunningBashJob = { jobId, command, status: 'running' }
      const stop = new AbortController()
      const cancelStartup = () => stop.abort(signal.reason)
      if (signal.aborted) cancelStartup()
      else signal.addEventListener('abort', cancelStartup, { once: true })

      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
      const append = (text: string) => {
        if (!text) return
        const chunk = Buffer.from(text)
        const keep = Math.max(0, job.output.length + chunk.length - MAX_OUTPUT_BYTES)
        job.output = Buffer.concat([job.output.subarray(keep), chunk.subarray(-MAX_OUTPUT_BYTES)])
      }
      const finish = (result: FinishedBashJob) => {
        signal.removeEventListener('abort', cancelStartup)
        this.startingJobs.delete(jobId)
        if (this.runningJobs.delete(jobId)) {
          append(decoders.stdout.end())
          append(decoders.stderr.end())
          this.finishedJobs.set(jobId, { sessionId, view: result, output: job.output })
          if (this.finishedJobs.size > MAX_FINISHED_JOBS) this.finishedJobs.delete(this.finishedJobs.keys().next().value!)
        }
        this.onActivityChanged?.(sessionId)
        return result
      }
      const job: RunningJobRecord = {
        sessionId, view, stop, output: Buffer.alloc(0),
        done: this.run('/bin/bash', ['-c', command], {
          cwd, signal: stop.signal, processGroup: true, timeout, abortMessage: '已停止',
          onSpawn: () => {
            signal.removeEventListener('abort', cancelStartup)
            this.startingJobs.delete(jobId)
            this.runningJobs.set(jobId, job)
            resolve(view)
          },
          output: (chunk, stream) => append(decoders[stream].write(chunk)),
        }).then(result => {
          if (!this.runningJobs.has(jobId)) reject(signal.aborted ? signal.reason : new Error(result.stopped ?? '后台任务启动失败'))
          return finish({
            jobId, command, status: result.stopped ? 'stopped' : 'exited',
            exitCode: result.code, signal: result.signal, ...(result.stopped && { reason: result.stopped }),
          })
        }, error => {
          reject(error)
          return finish({ jobId, command, status: stop.signal.aborted ? 'stopped' : 'failed', exitCode: null, signal: null, reason: String(error) })
        }),
      }
      this.startingJobs.set(jobId, job)
      this.onActivityChanged?.(sessionId)
    })
  }

  async stopSessionJobs(sessionIds: ReadonlySet<string>): Promise<FinishedBashJob[]> {
    const jobs = [...this.startingJobs.values(), ...this.runningJobs.values()].filter(job => sessionIds.has(job.sessionId))
    for (const job of jobs) job.stop.abort()
    return Promise.all(jobs.map(job => job.done))
  }

  hasSessionJobs(sessionId: string): boolean {
    for (const job of this.startingJobs.values()) if (job.sessionId === sessionId) return true
    for (const job of this.runningJobs.values()) if (job.sessionId === sessionId) return true
    return false
  }

  async releaseSession(sessionId: string): Promise<void> {
    await this.stopSessionJobs(new Set([sessionId]))
    for (const [id, job] of this.finishedJobs) {
      if (job.sessionId === sessionId) this.finishedJobs.delete(id)
    }
    const directory = await this.sessionDirectories.get(sessionId)?.catch(() => undefined)
    if (directory) await rm(directory, { recursive: true, force: true })
    this.sessionDirectories.delete(sessionId)
  }

  listRunningJobs(sessionId: string): RunningBashJob[] {
    return [...this.runningJobs.values()].filter(job => job.sessionId === sessionId).map(job => job.view)
  }

  listJobs(sessionId: string): BashJob[] {
    return [...this.listRunningJobs(sessionId),
      ...[...this.finishedJobs.values()].filter(job => job.sessionId === sessionId).map(job => job.view),
    ]
  }

  private ownedJob(sessionId: string, jobId: string) {
    const job = this.runningJobs.get(jobId) ?? this.finishedJobs.get(jobId)
    return job?.sessionId === sessionId ? job : undefined
  }

  jobStatus(sessionId: string, jobId: string) {
    return this.ownedJob(sessionId, jobId)?.view
  }

  jobLog(sessionId: string, jobId: string) {
    const job = this.ownedJob(sessionId, jobId)
    return job && decodeTail(job.output)
  }

  async stopJob(sessionId: string, jobId: string): Promise<FinishedBashJob | undefined> {
    const job = this.ownedJob(sessionId, jobId)
    if (!job) return undefined
    if ('stop' in job) {
      job.stop.abort()
      return job.done
    }
    return job.view
  }
}
