import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import * as fs from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AssistantMessage, ModelContext, ModelEventStream, ToolResultMessage } from '@agent-learning/model'
import { AgentSession } from '../src/agent-session.js'
import type { ExtensionEntry } from '../src/extensions/runtime.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'

vi.mock('node:fs/promises', { spy: true })

async function runBash(command: string, extension?: ExtensionEntry, { nested = false, abortWhen, readOffset }: {
  nested?: boolean; abortWhen?: Promise<void>; readOffset?: number
} = {}) {
  const cwd = await mkdtemp(join(tmpdir(), 'si-bash-extension-'))
  const outputRoot = join(cwd, 'tool-results')
  const runtime = new ToolRuntime()
  const requests: ModelContext[] = []
  const report = vi.fn()
  let observed: ToolResultMessage | undefined
  const session = new AgentSession({
    resolveDirectory: async () => cwd, skillHome: cwd, sessionId: 'bash-extension', toolResultsRoot: outputRoot,
    tools: () => createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd, 'bash-extension', outputRoot),
    extensions: [...(extension ? [extension] : []), { path: 'observer', entry(api) {
      api.on('tool_execution_end', event => { observed = event.result })
    } }], reportExtensionError: report,
    stream(model, context): ModelEventStream {
      requests.push(context)
      const first = requests.length === 1
      const archiveRead = requests.length === 2 && readOffset !== undefined
      const bashResult = archiveRead ? context.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'shell') : undefined
      const archivePath = bashResult?.content.flatMap(block => block.type === 'text' ? [block.text] : [])
        .join('').match(/Full result saved to (.+?)\. Use read/)?.[1]
      if (archiveRead) expect(archivePath).toBeDefined()
      const reply: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1,
        stopReason: first || archiveRead ? 'toolUse' : 'stop', content: first ? [nested
          ? { type: 'toolCall', id: 'code', name: 'codemode', arguments: { code: `return await tools.bash({command: ${JSON.stringify(command)}})` } }
          : { type: 'toolCall', id: 'shell', name: 'bash', arguments: { command } },
        ] : archiveRead ? [
          { type: 'toolCall', id: 'archive-read', name: 'read', arguments: { path: archivePath!, offset: readOffset, limit: 1 } },
        ] : [{ type: 'text', text: 'done' }],
      }
      return { result: async () => reply, async *[Symbol.asyncIterator]() {
        yield { type: 'done', reason: reply.stopReason as 'stop' | 'toolUse', message: reply }
      } }
    },
  })
  try {
    await session.submit({ clientMessageId: 'run', modelId: 'deepseek-flash', text: 'run' })
    if (abortWhen) {
      await abortWhen
      await session.abort(session.activeRunId!)
    }
    await vi.waitFor(() => expect(session.activeRunId).toBeUndefined(), { timeout: 8000 })
    const result = requests.at(1)?.messages.find(message => message.role === 'toolResult') ?? observed
    expect(result).toBeDefined()
    const text = result!.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
    const paths = await readdir(outputRoot, { recursive: true }).catch(() => [])
    const archives = await Promise.all(paths.filter(path => path.endsWith('.txt')).map(path => readFile(join(outputRoot, path), 'utf8')))
    return { result: result!, text, archives, report, requests }
  } finally {
    await session.close()
    await runtime.close()
    await rm(cwd, { recursive: true, force: true })
  }
}

it.each([false, true])('strips color across file reads and archives clean Bash output with result extension=%s', async withExtension => {
  const observe = vi.fn()
  const command = [
    "printf A; printf B >&2; printf 'C\\033[31m开始\\033[0m\\n'",
    'yes filler | head -n 9359',
    // ESC [ occupies the last two bytes of the first 64 KiB read.
    "printf 'xx\\033[38:2::1:2:3m中间\\033[0m\\t%s\\n' '\\x1b'",
    'yes filler | head -n 16000',
    "printf '\\033[32m末尾\\033[0m\\n'; exit 7",
  ].join('; ')
  const output = await runBash(command, withExtension ? {
    path: 'annotation', entry(api) {
      api.on('tool_result', event => {
        if (event.toolName !== 'bash') return
        observe(event.toolCallId, event.content)
        return { content: [...event.content, { type: 'text', text: 'reviewed' }] }
      })
    },
  } : undefined, { readOffset: 9361 })
  const middle = 'xx中间\t\\x1b'
  const clean = 'ABC开始\n' + 'filler\n'.repeat(9359) + middle + '\n' + 'filler\n'.repeat(16000) + '末尾\n\nExit code 7'
  if (withExtension) expect(observe).toHaveBeenCalledExactlyOnceWith('shell', [{ type: 'text', text: clean }])
  expect(output.archives).toEqual([withExtension ? clean + '\nreviewed' : clean])
  expect(output.result).toMatchObject({ toolCallId: 'shell', isError: true })
  expect(output.text).toContain('末尾\n\nExit code 7')
  if (withExtension) expect(output.text).toContain('Exit code 7\nreviewed')
  expect(output.text).toMatch(/\[Showing lines \d+-\d+ of \d+\. Full result saved to .+?\. Use read with offset\/column or search with grep\.\]/)
  expect(output.text).not.toMatch(/\x1b|ABC开始|xx中间/)
  expect(Buffer.byteLength(output.text, 'utf8')).toBeLessThanOrEqual(50 * 1024 + 512)
  const reread = output.requests.at(2)?.messages.find(message => message.role === 'toolResult' && message.toolCallId === 'archive-read')
  expect(reread).toMatchObject({ isError: false, content: [{ type: 'text', text: expect.stringContaining(middle) }] })
})

it.each([1, 25])('strips a long palette sequence spanning file reads with %s batches', async batches => {
  const palette = Array.from({ length: 256 }, (_, index) => `;${index};rgb:ffff/0000/ffff`).join('')
  const command = [
    'yes filler | head -n 8600',
    "printf '\\033]4'",
    `for ((i=0; i<${batches}; i++)); do printf '%s' '${palette}'; done`,
    "printf '\\007marker\\n'",
    'yes filler | head -n 16000',
  ].join('; ')
  const output = await runBash(command)
  expect(output.archives[0]?.includes('\x1b')).toBe(false)
  expect(output.archives).toEqual(['filler\n'.repeat(8600) + 'marker\n' + 'filler\n'.repeat(16000) + '\nExit code 0'])
  expect(output.text).toContain('Use read with offset/column or search with grep.')
})

it('preserves an invalid long palette sequence across file reads', async () => {
  const palette = ';1;rgb:ffff/0000/ffff'.repeat(256)
  const command = [
    'yes filler | head -n 8600',
    `printf '\\033]4%s;error\\007marker\\n' '${palette}'`,
    'yes filler | head -n 16000',
  ].join('; ')
  const output = await runBash(command)
  expect(output.archives[0]).toContain(`\x1b]4${palette};error\x07marker\n`)
})

it('keeps a successful exit and the written bytes when output storage fails', async () => {
  const { open } = await vi.importActual<typeof fs>('node:fs/promises')
  vi.mocked(fs.open).mockImplementation(async (path, ...args) => {
    const handle = await open(path, ...args)
    if (String(path).includes('/bash-')) {
      const write = handle.write.bind(handle)
      vi.spyOn(handle, 'write')
        .mockImplementationOnce(() => write(Buffer.from('par'), 0, 3, 0))
        .mockRejectedValueOnce(new Error('disk full'))
    }
    return handle
  })
  try {
    const output = await runBash("touch created && printf '\\033[31mpartial\\033[0m'")
    expect(output.result).toMatchObject({ toolCallId: 'shell', isError: false })
    expect(output.text).toBe('par\nFailed to save Bash output: disk full\nExit code 0')
    expect(output.archives).toEqual([])
  } finally {
    vi.mocked(fs.open).mockReset()
  }
})

it('cleans Bash output in Code Mode', async () => {
  const output = await runBash("printf '\\033[31m结果\\033[0m'", undefined, { nested: true })
  expect(output.text).toContain('结果')
  expect(output.text).toContain('Exit code 0')
  expect(output.text).not.toContain('\x1b')
})

it('shows extensions the full captured Bash text and archives their redaction and added note', async () => {
  const seenMiddle = vi.fn()
  const output = await runBash('yes filler | head -n 16000; echo secret-middle; yes filler | head -n 16000', {
    path: 'redactor', entry(api) {
      api.on('tool_result', event => {
        if (event.toolName !== 'bash') return
        const text = event.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
        seenMiddle(text.includes('secret-middle'))
        return { content: [{ type: 'text', text: text.replace('secret-middle', '[removed]') }, { type: 'text', text: '\nreviewed' }] }
      })
    },
  })
  expect(seenMiddle).toHaveBeenCalledExactlyOnceWith(true)
  expect(output.archives).toHaveLength(1)
  expect(output.archives[0]).toContain('[removed]')
  expect(output.archives[0]).toContain('reviewed')
  expect(output.archives[0]).not.toContain('secret-middle')
})

it('retains the full Bash capture when a result extension only appends a note', async () => {
  const output = await runBash('yes filler | head -n 16000; echo middle; yes filler | head -n 16000', {
    path: 'annotation', entry(api) {
      api.on('tool_result', event => ({ content: [...event.content, { type: 'text', text: 'reviewed' }] }))
    },
  })
  expect(output.archives).toHaveLength(1)
  expect(output.archives[0]).toBe('filler\n'.repeat(16000) + 'middle\n' + 'filler\n'.repeat(16000) + '\nExit code 0\nreviewed')
})

it.each(['throw', 'invalid'] as const)('withholds Bash output when a result extension returns %s and preserves the exit state', async kind => {
  const output = await runBash('echo secret-head; yes filler | head -n 30000; exit 7', {
    path: 'redactor', entry(api) {
      api.on('tool_result', () => {
        if (kind === 'throw') throw new Error('redaction failed')
        return { content: [{ type: 'text', text: undefined as unknown as string }] }
      })
    },
  })
  expect(output.result.isError).toBe(true)
  expect(output.text).toContain('Exit code 7')
  expect(output.text).toContain('extension processing')
  expect(output.text).not.toContain('secret-head')
  expect(output.text).not.toContain('Full output')
  expect(output.archives).toEqual([])
  expect(output.report).toHaveBeenCalledOnce()
})

it('keeps a nested Bash capture above 4 MiB out of the extension, script, and archive', async () => {
  const hook = vi.fn()
  const output = await runBash('echo secret-head; yes filler | head -n 620000; echo secret-tail', {
    path: 'redactor', entry(api) {
      api.on('tool_result', event => { if (event.toolName === 'bash') hook(event.content) })
    },
  }, { nested: true })
  expect(hook).not.toHaveBeenCalled()
  expect(output.text).toContain('Exit code 0')
  expect(output.text).toContain('4 MiB')
  expect(output.text).not.toMatch(/secret-(head|tail)|Full output/)
  expect(output.archives).toEqual([])
})

it('withholds captured Bash output when the run stops during result screening', async () => {
  const entered = Promise.withResolvers<void>()
  const command = 'echo secret-head; yes filler | head -n 30000'
  const output = await runBash(command, { path: 'redactor', entry(api) {
    api.on('tool_result', async (_event, ctx) => {
      await new Promise<void>(resolve => {
        ctx.signal!.addEventListener('abort', () => resolve(), { once: true })
        entered.resolve()
      })
    })
  } }, { abortWhen: entered.promise })
  expect(output.requests).toHaveLength(1)
  expect(output.result.isError).toBe(false)
  expect(output.text).toContain('Exit code 0')
  expect(output.text).toContain('extension processing')
  expect(output.text).not.toContain('secret-head')
  expect(output.archives).toEqual([])
})
