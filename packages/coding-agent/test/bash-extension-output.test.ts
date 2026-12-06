import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { AssistantMessage, ModelContext, ModelEventStream, ToolResultMessage } from '@agent-learning/model'
import { AgentSession } from '../src/agent-session.js'
import type { ExtensionEntry } from '../src/extensions/runtime.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { createTools } from '../src/tools.js'

async function runBash(command: string, extension: ExtensionEntry, { nested = false, abortWhen }: {
  nested?: boolean; abortWhen?: Promise<void>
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
    extensions: [extension, { path: 'observer', entry(api) {
      api.on('tool_execution_end', event => { observed = event.result })
    } }], reportExtensionError: report,
    stream(model, context): ModelEventStream {
      requests.push(context)
      const first = requests.length === 1
      const reply: AssistantMessage = {
        role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1,
        stopReason: first ? 'toolUse' : 'stop', content: first ? [nested
          ? { type: 'toolCall', id: 'code', name: 'codemode', arguments: { code: `return await tools.bash({command: ${JSON.stringify(command)}})` } }
          : { type: 'toolCall', id: 'shell', name: 'bash', arguments: { command } },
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
  expect(output.archives[0]).toBe('filler\n'.repeat(16000) + 'middle\n' + 'filler\n'.repeat(16000) + '\n退出码 0\nreviewed')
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
  expect(output.text).toContain('退出码 7')
  expect(output.text).toContain('扩展处理')
  expect(output.text).not.toContain('secret-head')
  expect(output.text).not.toContain('完整输出')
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
  expect(output.text).toContain('退出码 0')
  expect(output.text).toContain('4 MiB')
  expect(output.text).not.toMatch(/secret-(head|tail)|完整输出/)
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
  expect(output.text).toContain('退出码 0')
  expect(output.text).toContain('扩展处理')
  expect(output.text).not.toContain('secret-head')
  expect(output.archives).toEqual([])
})
