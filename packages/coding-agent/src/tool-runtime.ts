import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { fstatSync } from 'node:fs'
import { chmod, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { BashOutputFilter, cleanBashCapture, type BashStream } from './bash-output.js'
import { describeBashExit, identifyBashCommand } from './bash-status.js'
import { bashTailFromFile, countBufferNewlines, formatBashTailRange, readToolOutputRange } from './tool-result-retention.js'

export const MAX_OUTPUT_BYTES = 50 * 1024
export const MAX_OUTPUT_LINES = 2000
const MAX_FINISHED_JOBS = 100
const EXIT_STDIO_GRACE_MS = 100
export const MAX_BASH_EXTENSION_BYTES = 4 * 1024 * 1024

export type ToolOutputFile = { path: string; size: number; bodySize?: number; newlines?: number }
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
type OutputSnapshot = { size: number } | { error: unknown }
type ChildResult = {
  code: number | null
  signal: NodeJS.Signals | null
  stderr: string
  stopped?: string
  aborted?: boolean
  outputSnapshot?: OutputSnapshot
}
type RunOptions = {
  cwd: string
  signal: AbortSignal
  env?: NodeJS.ProcessEnv
  stdout?: (chunk: Buffer) => boolean | void
  outputFd?: number
  processGroup?: boolean
  timeout?: number
  onSpawn?: () => void
  output?: (chunk: Buffer, stream: BashStream) => void
  bash?: boolean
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
    throw new Error(`Download returned HTTP ${response.status}`)
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return Buffer.concat(chunks, bytes)
      bytes += value.length
      if (bytes > 16 * 1024 * 1024) throw new Error('Download exceeds 16 MiB')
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

function bashEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: '1' }
  delete env.FORCE_COLOR
  return env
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
    this.shutdown.abort(new Error('Server shutting down'))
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
        if (!asset) throw new Error(`No download available for ${platform}`)
        const [target, digest] = asset
        const name = `${release.prefix}-${target}`
        const archive = await downloadArchive(`${release.base}${name}.tar.gz`, downloadSignal)
        if (createHash('sha256').update(archive).digest('hex') !== digest) throw new Error('Download checksum mismatch')

        installation = await mkdtemp(join(await this.temporaryDirectory(), `${binary}-`))
        const archivePath = join(installation, 'release.tar.gz')
        const executablePath = join(installation, binary)
        await writeFile(archivePath, archive, { mode: 0o600 })
        const executable = await open(executablePath, 'wx', 0o600)
        try {
          const result = await this.run('/usr/bin/tar', ['-xOf', archivePath, `${name}/${binary}`], {
            cwd, signal: downloadSignal, outputFd: executable.fd,
          })
          if (result.code !== 0 || result.stopped) throw new Error(result.stopped ?? (result.stderr || 'Archive extraction failed'))
        } finally {
          await executable.close()
        }
        await chmod(executablePath, 0o700)
        const version = await this.run(executablePath, ['--version'], { cwd, signal: downloadSignal })
        if (version.code !== 0 || version.stopped) throw new Error(version.stopped ?? 'Downloaded program could not run')
        await rm(archivePath)
        this.binaries.set(binary, executablePath)
        return executablePath
      } catch (error) {
        if (installation) await rm(installation, { recursive: true, force: true })
        activeSignal.throwIfAborted()
        throw new Error(`Could not download or set up ${binary}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  run(command: string, args: string[], options: RunOptions): Promise<ChildResult> {
    return this.active(options.signal, signal => new Promise((resolve, reject) => {
      const { cwd, stdout, outputFd, processGroup = false, timeout, env, onSpawn, output, bash = false,
        abortMessage = 'Task cancelled' } = options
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
      let waitingForOutput = false
      let drainTimer: ReturnType<typeof setTimeout> | undefined
      let outputSnapshot: OutputSnapshot | undefined
      const deadline = timeout === undefined ? undefined : performance.now() + timeout * 1000

      const snapshotOutput = () => {
        if (!bash || outputFd === undefined || outputSnapshot) return
        // Only scan bytes that were present when Bash stopped or we observed its exit.
        try { outputSnapshot = { size: fstatSync(outputFd).size } }
        catch (error) { outputSnapshot = { error } }
      }
      const closePipes = () => {
        child.stdout?.destroy()
        child.stderr?.destroy()
      }
      const stop = (reason: string, cancelled = false) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          if (waitingForOutput) closePipes()
          return
        }
        if (stopped || error) return
        stopped = reason
        aborted = cancelled
        snapshotOutput()
        if (processGroup) stopGroup(child)
        else child.kill('SIGKILL')
        // At a stop, keep the chunks already received and stop reading inherited pipes.
        if (output) closePipes()
      }
      const onAbort = () => stop(this.shutdown.signal.aborted ? 'Server shutting down' : abortMessage, true)
      const onTimeout = () => stop(`Timed out after ${timeout} seconds`)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      if (onSpawn) child.once('spawn', () => { if (!signal.aborted) onSpawn() })

      if (deadline !== undefined) {
        const checkDeadline = () => {
          const remaining = deadline - performance.now()
          if (remaining > 0) timer = setTimeout(checkDeadline, Math.min(remaining, 2_147_483_647))
          else onTimeout()
        }
        checkDeadline()
      }

      const failOutput = (cause: unknown) => {
        stop('Could not process tool output')
        error = cause instanceof Error ? cause : new Error(String(cause))
      }
      for (const stream of ['stdout', 'stderr'] as const) {
        const pipe = child[stream]
        pipe?.on('data', (chunk: Buffer) => {
          try {
            if (output) {
              if (deadline !== undefined && performance.now() >= deadline) {
                onTimeout()
                return
              }
              output(chunk, stream)
            } else if (stream === 'stderr') {
              stderr = (stderr + decoder.write(chunk)).slice(-4096)
            } else if (!stopped && stdout?.(chunk) === false) {
              stop('Result limit reached')
            }
          } catch (cause) {
            failOutput(cause)
          }
        })
      }
      child.once('error', cause => { error = cause })
      // The tool has ended when its foreground command exits. Reap background jobs in its group.
      if (processGroup) child.once('exit', () => {
        snapshotOutput()
        stopGroup(child)
        if (output) {
          // Drain buffered output without letting a detached descendant extend the job.
          waitingForOutput = true
          drainTimer = setTimeout(closePipes, EXIT_STDIO_GRACE_MS)
        }
      })
      child.once('close', (code, exitSignal) => {
        waitingForOutput = false
        clearTimeout(drainTimer)
        signal.removeEventListener('abort', onAbort)
        clearTimeout(timer)
        if (error) reject(error)
        else resolve({ code, signal: exitSignal, stderr: (stderr + decoder.end()).trim(), stopped, aborted, outputSnapshot })
      })
    }))
  }

  bash(command: string, cwd: string, signal: AbortSignal, timeout = 240, sessionId?: string, outputMode?: BashOutputMode): Promise<string> {
    return this.runWithSavedOutput('/bin/bash', ['-c', command], {
      cwd, signal, timeout, env: bashEnv(), sessionId, outputMode, bashCommand: command,
    })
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
      throw Object.assign(new Error(result.stopped ?? 'Could not read Git configuration'), result.aborted ? { code: 'interrupted' } : {})
    }
    const filters = [...new Set(Buffer.concat(chunks).toString('utf8').split('\0').filter(Boolean))]
      .flatMap(key => ['-c', key + (key.endsWith('.required') ? '=false' : '=')])
    const flags = verb === 'diff' ? ['--no-ext-diff', '--no-textconv', '--ignore-submodules=all'] : ['--ignore-submodules=all']
    const remaining = (deadline - performance.now()) / 1000
    if (remaining <= 0) throw new Error(`Timed out after ${timeout} seconds`)
    return this.runWithSavedOutput('git', [...config, ...filters, verb!, ...flags, ...options], {
      cwd, signal, timeout: remaining, env, sessionId, outputMode,
    })
  }

  private runWithSavedOutput(command: string, args: string[], { cwd, signal, timeout, env, sessionId, outputMode, bashCommand }:
    Pick<RunOptions, 'cwd' | 'signal' | 'timeout' | 'env'> & { sessionId?: string; outputMode?: BashOutputMode; bashCommand?: string }): Promise<string> {
    return this.active(signal, async activeSignal => {
      const nested = outputMode?.nested
      const bash = bashCommand !== undefined
      // Top-level captures are consumed while a session may already be closing.
      const path = join(await this.temporaryDirectory(outputMode && !nested ? undefined : sessionId), `bash-${randomUUID()}.txt`)
      const rawPath = bash ? path + '.raw' : path
      const raw = await open(rawPath, 'wx+', 0o600)
      let file = raw
      let keep = false
      try {
        const knownCommand = bashCommand === undefined ? undefined : await identifyBashCommand(bashCommand, cwd, env ?? process.env)
        const result = await this.run(command, args, {
          cwd, signal: activeSignal, outputFd: raw.fd, processGroup: true, timeout, env, bash,
        })
        const status = result.stopped
          ?? (bash ? describeBashExit(knownCommand, result.code, result.signal) ?? `Exit code ${result.code}`
            : result.code === null ? `Process ended with signal ${result.signal}` : `Exit code ${result.code}`)
        const trailer = [result.stderr, status].filter(Boolean).join('\n')
        const record = (value: Omit<BashCapture, 'status' | 'nested'> = {}) =>
          outputMode?.record({ ...value, status, ...(nested && { nested: true }) })
        const formatOutput = async () => {
          const snapshot = result.outputSnapshot
          if (snapshot && 'error' in snapshot) throw snapshot.error
          const sourceSize = snapshot?.size ?? (await raw.stat()).size
          let size = sourceSize
          let cleanedNewlines: number | undefined
          if (bash) {
            if (!sourceSize) {
              record()
              return trailer
            }
            // Only the cleaned copy can be read by extensions or retained as an archive.
            try {
              file = await open(path, 'wx+', 0o600)
            } catch (cause) {
              record()
              const message = cause instanceof Error ? cause.message : String(cause)
              return [`Failed to save Bash output: ${message}`, trailer].join('\n')
            }
            const saved = await cleanBashCapture(raw, file, sourceSize)
            size = saved.size
            cleanedNewlines = saved.newlines
            if (saved.error) {
              const length = Math.min(size, MAX_OUTPUT_BYTES)
              const bytes = await readToolOutputRange(file, size - length, length).catch(() => Buffer.alloc(0))
              record()
              return [decodeTail(bytes), saved.error, trailer].filter(Boolean).join('\n')
            }
          }
          if (outputMode && size <= (nested ? MAX_BASH_EXTENSION_BYTES : MAX_OUTPUT_BYTES)) {
            const bytes = await readToolOutputRange(file, 0, size)
            record()
            return [bytes.toString('utf8'), trailer].filter(Boolean).join('\n')
          }
          if (outputMode && !nested) {
            const end = Buffer.from('\n' + trailer)
            let totalSize: number | undefined
            let totalNewlines: number | undefined
            try {
              const { bytesWritten } = await file.write(end, 0, end.length, size)
              if (bytesWritten !== end.length) throw new Error('Could not write the full exit status')
              totalSize = size + bytesWritten
              totalNewlines = cleanedNewlines !== undefined ? cleanedNewlines + countBufferNewlines(end) : undefined
            } catch {
              totalSize = undefined
            }
            if (totalSize !== undefined) {
              const tail = await bashTailFromFile(file, totalSize, { bodySize: size, newlines: totalNewlines })
              record({ source: { path, size: totalSize, bodySize: size, ...(totalNewlines !== undefined && { newlines: totalNewlines }) }, overflow: true })
              keep = true
              return tail.content
            }
            record({ overflow: true })
            const reservedNoticeBytes = 128
            const fallback = await bashTailFromFile(file, size, {
              bodySize: size,
              newlines: cleanedNewlines,
              suffix: '\n' + trailer,
              maxBytes: MAX_OUTPUT_BYTES - reservedNoticeBytes,
              maxLines: MAX_OUTPUT_LINES - 2,
            })
            return `${fallback.content}\n\n[${formatBashTailRange(fallback, MAX_OUTPUT_BYTES)}. Full result was not saved.]`
          }
          const length = Math.min(size, MAX_OUTPUT_BYTES)
          const bytes = await readToolOutputRange(file, size - length, length)
          let output = decodeTail(bytes)
          const lines = output.split('\n')
          const trailingNewline = lines.at(-1) === '' ? 1 : 0
          if (size > bytes.length || lines.length - trailingNewline > MAX_OUTPUT_LINES) {
            output = lines.slice(-MAX_OUTPUT_LINES - trailingNewline).join('\n')
            output += `\n[Output truncated] Full output saved to ${path}`
            keep = true
          }
          const text = [output, trailer].filter(Boolean).join('\n')
          if (outputMode) {
            record({ source: { path, size }, overflow: true, legacyNestedContent: text })
            return status
          }
          return text
        }
        // The child outcome is known before reading back the capture.
        const text = await formatOutput().catch(cause => {
          if (!bash) throw cause
          record()
          const message = cause instanceof Error ? cause.message : String(cause)
          return [`Failed to read Bash output: ${message}`, trailer].join('\n')
        })
        if (result.code !== 0 || result.stopped) {
          throw Object.assign(new Error(text), result.aborted ? { code: 'interrupted' } : {})
        }
        return text
      } finally {
        // Cleanup also runs after a canceled command and must preserve that result.
        if (file !== raw) await file.close().catch(() => undefined)
        await raw.close().catch(() => undefined)
        if (rawPath !== path) await rm(rawPath, { force: true }).catch(() => undefined)
        if (!keep) await rm(path, { force: true }).catch(() => undefined)
      }
    })
  }

  async startBashJob(sessionId: string, command: string, cwd: string, signal: AbortSignal, timeout?: number): Promise<RunningBashJob> {
    const env = bashEnv()
    const knownCommand = await identifyBashCommand(command, cwd, env)
    return new Promise((resolve, reject) => {
      const jobId = randomUUID()
      const view: RunningBashJob = { jobId, command, status: 'running' }
      const stop = new AbortController()
      const cancelStartup = () => stop.abort(signal.reason)
      if (signal.aborted) cancelStartup()
      else signal.addEventListener('abort', cancelStartup, { once: true })

      const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') }
      const filters = { stdout: new BashOutputFilter(), stderr: new BashOutputFilter() }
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
          append(decoders.stdout.end(filters.stdout.end()))
          append(decoders.stderr.end(filters.stderr.end()))
          this.finishedJobs.set(jobId, { sessionId, view: result, output: job.output })
          if (this.finishedJobs.size > MAX_FINISHED_JOBS) this.finishedJobs.delete(this.finishedJobs.keys().next().value!)
        }
        this.onActivityChanged?.(sessionId)
        return result
      }
      const job: RunningJobRecord = {
        sessionId, view, stop, output: Buffer.alloc(0),
        done: this.run('/bin/bash', ['-c', command], {
          cwd, signal: stop.signal, processGroup: true, timeout, abortMessage: 'Stopped', env, bash: true,
          onSpawn: () => {
            signal.removeEventListener('abort', cancelStartup)
            this.startingJobs.delete(jobId)
            this.runningJobs.set(jobId, job)
            resolve(view)
          },
          output: (chunk, stream) => append(decoders[stream].write(filters[stream].write(chunk))),
        }).then(result => {
          if (!this.runningJobs.has(jobId)) reject(signal.aborted ? signal.reason : new Error(result.stopped ?? 'Could not start background job'))
          const reason = result.stopped ?? describeBashExit(knownCommand, result.code, result.signal)
          return finish({
            jobId, command, status: result.stopped ? 'stopped' : 'exited',
            exitCode: result.code, signal: result.signal, ...(reason && { reason }),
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
