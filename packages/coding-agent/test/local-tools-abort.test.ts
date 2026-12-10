import * as fs from 'node:fs/promises'
import { getEventListeners } from 'node:events'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import sharp from 'sharp'
import { Agent } from '@agent-learning/agent'
import { findModel, type AssistantMessage } from '@agent-learning/model'
import { createTools } from '../src/tools.js'
import { createLocalTools } from '../src/local-tools.js'
import { ToolRuntime } from '../src/tool-runtime.js'

vi.mock('node:fs/promises', async original => {
  const fs = await original<typeof import('node:fs/promises')>()
  return { ...fs, stat: vi.fn(fs.stat), readFile: vi.fn(fs.readFile), mkdir: vi.fn(fs.mkdir), writeFile: vi.fn(fs.writeFile) }
})
const real = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
let cwd: string
let runtime: ToolRuntime
beforeEach(async () => {
  for (const fn of [fs.stat, fs.readFile, fs.mkdir, fs.writeFile]) vi.mocked(fn).mockReset()
  cwd = await real.mkdtemp(join(tmpdir(), 'local-abort-'))
  await real.writeFile(join(cwd, 'note.txt'), 'before')
  runtime = new ToolRuntime()
})
afterEach(async () => { await runtime.close(); await real.rm(cwd, { recursive: true, force: true }) })

it.each(['stat', 'readFile'] as const)('read stops waiting during %s and discards late results', async stage => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const controller = new AbortController()
  const paths: string[] = []
  if (stage === 'stat') vi.mocked(fs.stat).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return real.stat(join(cwd, 'note.txt')) })
  else vi.mocked(fs.readFile).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return Buffer.from('late text') })
  const output = createLocalTools(runtime, 'test-session').read({ path: 'note.txt' }, { cwd, signal: controller.signal, recordFileOperation: path => paths.push(path) })
  let settled = false
  void output.then(() => { settled = true }, () => { settled = true })
  const rejected = expect(output).rejects.toThrow()
  await entered.promise
  controller.abort()
  try {
    await vi.waitFor(() => expect(settled).toBe(true))
    await rejected
    expect(paths).toEqual([])
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
    if (stage === 'stat') expect(fs.readFile).not.toHaveBeenCalled()
  } finally { release.resolve() }
})

it('read discards a late image resize after cancellation', async () => {
  const png = await sharp({ create: { width: 2400, height: 1200, channels: 3, background: 'white' } }).png().toBuffer()
  await real.writeFile(join(cwd, 'large.png'), png)
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const resize = vi.spyOn(sharp.prototype, 'toBuffer').mockImplementationOnce(async () => {
    entered.resolve()
    await release.promise
    return { data: Buffer.alloc(3), info: { width: 1, height: 1, channels: 3 } }
  })
  const controller = new AbortController()
  const recordDetails = vi.fn()
  const read = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd).find(tool => tool.name === 'read')!
  const output = read.execute({ path: 'large.png' }, { signal: controller.signal, recordDetails })
  try {
    await Promise.race([entered.promise, output])
    controller.abort()
    await expect(output).rejects.toMatchObject({ code: 'interrupted' })
    release.resolve()
    await resize.mock.results[0].value
    expect(recordDetails).not.toHaveBeenCalled()
    expect(getEventListeners(controller.signal, 'abort')).toHaveLength(0)
  } finally {
    release.resolve()
    resize.mockRestore()
  }
})

it.each(['mkdir', 'writeFile'] as const)('write waits for %s to settle and then reports cancellation', async stage => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const controller = new AbortController()
  const paths: string[] = []
  const local = createLocalTools(runtime, 'test-session')
  const context = { cwd, signal: new AbortController().signal }
  const name = stage === 'mkdir' ? 'new.txt' : 'note.txt'
  if (stage === 'writeFile') await local.read({ path: name }, context)
  if (stage === 'mkdir') vi.mocked(fs.mkdir).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return undefined })
  else vi.mocked(fs.writeFile).mockImplementationOnce(async () => { entered.resolve(); await release.promise; await real.writeFile(join(cwd, 'note.txt'), 'after') })
  let settled = false
  const output = local.write({ path: name, content: 'after' }, { cwd, signal: controller.signal, recordFileOperation: path => paths.push(path) })
  void output.then(() => { settled = true }, () => { settled = true })
  const rejected = expect(output).rejects.toThrow()
  await entered.promise
  controller.abort()
  await Promise.resolve()
  expect(settled).toBe(false)
  let next: PromiseLike<void> | undefined
  try {
    if (stage === 'writeFile') {
      const reads = vi.mocked(fs.readFile).mock.calls.length
      next = expect(local.edit({ path: name, edits: [{ oldText: 'after', newText: 'continued' }] }, context)).resolves.toContain(name)
      await local.write({ path: 'other.txt', content: 'parallel' }, context)
      expect(vi.mocked(fs.readFile)).toHaveBeenCalledTimes(reads)
      expect(await real.readFile(join(cwd, name), 'utf8')).toBe('before')
    }
  } finally { release.resolve() }
  await rejected
  await next
  expect(await real.readFile(join(cwd, 'note.txt'), 'utf8')).toBe(stage === 'mkdir' ? 'before' : 'continued')
  expect(paths).toEqual(stage === 'writeFile' ? [join(cwd, 'note.txt')] : [])
  if (stage === 'mkdir') await expect(real.stat(join(cwd, name))).rejects.toMatchObject({ code: 'ENOENT' })
})

it.each(['readFile', 'writeFile'] as const)('edit waits for %s and keeps the cancelled result paired with its call', async stage => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  const controller = new AbortController()
  const path = join(cwd, 'note.txt')
  const tools = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd)
  const context = { signal: new AbortController().signal, toolCallId: 'setup', contentIndex: 0, recordDetails() {} }
  await tools.find(tool => tool.name === 'read')!.execute({ path: 'note.txt' }, context)
  if (stage === 'readFile') vi.mocked(fs.readFile).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return Buffer.from('before') })
  else vi.mocked(fs.writeFile).mockImplementationOnce(async () => { entered.resolve(); await release.promise; await real.writeFile(path, 'after') })
  const model = findModel('deepseek-flash')!
  const message: AssistantMessage = {
    role: 'assistant', api: model.api, provider: model.provider, model: model.id, timestamp: 1, stopReason: 'toolUse',
    content: [{ type: 'toolCall', id: 'edit-cancelled', name: 'edit', arguments: { path: 'note.txt', oldText: 'before', newText: 'after' } }],
  }
  const agent = new Agent({ stream: () => ({
    result: async () => message,
    async *[Symbol.asyncIterator]() { yield { type: 'done', reason: 'toolUse', message } },
  }) })
  const saveToolCheckpoint = vi.fn()
  const result = agent.run({ model, tools, context: { messages: [] }, signal: controller.signal, saveToolCheckpoint })
  try {
    await Promise.race([entered.promise, result])
    controller.abort()
    await Promise.resolve()
    expect(saveToolCheckpoint).toHaveBeenCalledTimes(1)
  } finally { release.resolve() }
  expect(await result).toMatchObject({ type: 'failure', reason: 'aborted' })
  expect(await real.readFile(path, 'utf8')).toBe(stage === 'readFile' ? 'before' : 'after')
  expect(saveToolCheckpoint).toHaveBeenCalledTimes(2)
  expect(saveToolCheckpoint).toHaveBeenLastCalledWith(expect.objectContaining({
    type: 'tool_result', contentIndex: 0, errorCode: 'interrupted',
    result: expect.objectContaining({ toolCallId: 'edit-cancelled', isError: true }),
    details: stage === 'readFile' ? [] : [{ kind: 'modified', path }],
  }))
  if (stage === 'writeFile') {
    await tools.find(tool => tool.name === 'edit')!.execute({ path: 'note.txt', edits: [{ oldText: 'after', newText: 'continued' }] }, context)
    expect(await real.readFile(path, 'utf8')).toBe('continued')
  }
})

it('T1.1 正式 read 工具返回明确的中止码，晚到文件结果不会变成成功', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
  vi.mocked(fs.readFile).mockImplementationOnce(async () => { entered.resolve(); await release.promise; return Buffer.from('项目名称：青禾') })
  const controller = new AbortController()
  const read = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd, 'test-session').find(tool => tool.name === 'read')!
  const output = read.execute({ path: 'note.txt' }, { signal: controller.signal, recordDetails: () => {} })
  const rejected = expect(output).rejects.toMatchObject({ code: 'interrupted' })
  await entered.promise
  controller.abort()
  try { await rejected } finally { release.resolve() }
})

it('records a diff only after a write succeeds', async () => {
  const local = createLocalTools(runtime)
  const recordFileChange = vi.fn()
  const context = { cwd, signal: new AbortController().signal, recordFileChange }
  await local.read({ path: 'note.txt' }, context)
  vi.mocked(fs.writeFile).mockRejectedValueOnce(new Error('disk full'))
  await expect(local.write({ path: 'note.txt', content: 'after' }, context)).rejects.toThrow('disk full')
  expect(recordFileChange).not.toHaveBeenCalled()
  await expect(local.edit({ path: 'note.txt', edits: [{ oldText: 'missing', newText: 'after' }] }, context)).rejects.toThrow()
  expect(recordFileChange).not.toHaveBeenCalled()
  await local.write({ path: 'note.txt', content: 'after' }, context)
  expect(recordFileChange).toHaveBeenCalledWith(expect.objectContaining({
    operation: 'overwrite', added: 1, removed: 1,
  }), expect.stringMatching(/note[.]txt$/))
})

it('writes over a previously read PNG and omits the text comparison', async () => {
  const png = await sharp({ create: { width: 1, height: 1, channels: 3, background: 'white' } }).png().toBuffer()
  await real.writeFile(join(cwd, 'image.png'), png)
  const local = createLocalTools(runtime)
  const recordFileChange = vi.fn()
  const context = { cwd, signal: new AbortController().signal, recordFileChange }
  await local.read({ path: 'image.png' }, context)
  expect(await local.write({ path: 'image.png', content: 'replacement' }, context)).toMatch(/^Wrote /)
  expect(await real.readFile(join(cwd, 'image.png'), 'utf8')).toBe('replacement')
  expect(recordFileChange).toHaveBeenCalledWith(expect.objectContaining({
    operation: 'overwrite', omittedReason: 'non-text',
  }), expect.stringMatching(/image[.]png$/))
})
