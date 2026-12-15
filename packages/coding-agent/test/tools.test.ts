import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { Check } from 'typebox/value'
import { createTools } from '../src/tools.js'
import { ToolRuntime } from '../src/tool-runtime.js'
import { buildSystemPrompt } from '../src/system-prompt.js'

it('提供十一种具备用途说明的工具声明', async () => {
  const { defaultTools } = await import('../src/tools.js')

  expect(defaultTools.map(tool => tool.name)).toEqual(['read', 'bash', 'process', 'edit', 'write', 'find', 'grep', 'ls', 'web_search', 'web_fetch', 'present'])
  for (const tool of defaultTools) {
    expect(tool.description.trim()).not.toBe('')
    expect(tool.parameters).toHaveProperty('type', 'object')
  }
})

it.each([
  {
    name: 'present',
    fields: ['files'],
    valid: [{ files: [{ path: 'report.md' }, { path: '/tmp/report.pdf', description: 'Report' }] }],
    invalid: [{}, { files: [] }, { files: [{ path: '' }] }, { files: [{ path: 'x'.repeat(4097) }] },
      { files: [{ path: 'report.md', description: 'x'.repeat(241) }] },
      { files: Array.from({ length: 9 }, () => ({ path: 'report.md' })) }],
  },
  {
    name: 'read',
    fields: ['path', 'offset', 'column', 'limit'],
    valid: [
      { path: 'note.txt' },
      { path: 'note.txt', offset: 1, limit: 5 },
      { path: 'note.txt', offset: 1, column: 10 },
      { path: 'note.txt', offset: -0.5, limit: 0 },
      { path: 'note.txt', offset: 0, limit: 1.5 },
      { path: 'note.txt', offset: 1e12, limit: 1e12 },
    ],
    invalid: [
      {},
      { path: 1 },
      { path: 'note.txt', offset: '1' },
      { path: 'note.txt', column: '10' },
      { path: 'note.txt', limit: '5' },
    ],
  },
  {
    name: 'bash',
    fields: ['command', 'timeout', 'background'],
    valid: [
      { command: 'pwd' },
      { command: 'pwd', timeout: 5 },
      { command: 'pwd', background: true },
      { command: 'pwd', timeout: -0.5 },
      { command: 'pwd', timeout: 0 },
      { command: 'pwd', timeout: 1e12 },
    ],
    invalid: [
      {},
      { command: 1 },
      { command: 'pwd', timeout: '5' },
      { command: 'pwd', background: 'true' },
    ],
  },
  {
    name: 'process',
    fields: ['action', 'jobId'],
    valid: [{ action: 'list' }, { action: 'status', jobId: 'job-1' }],
    invalid: [{}, { action: 'restart' }, { action: 'stop', jobId: 1 }],
  },
  {
    name: 'edit',
    fields: ['path', 'edits'],
    valid: [
      { path: 'note.txt', edits: [{ oldText: 'before', newText: 'after' }] },
      { path: 'note.txt', edits: [{ oldText: 'a', newText: '' }, { oldText: 'b', newText: 'c' }] },
      { path: 'note.txt', edits: [] },
    ],
    invalid: [
      { edits: [] },
      { path: 'note.txt' },
      { path: 1, edits: [] },
      { path: 'note.txt', edits: {} },
      { path: 'note.txt', edits: [{ newText: 'after' }] },
      { path: 'note.txt', edits: [{ oldText: 'before' }] },
      { path: 'note.txt', edits: [{ oldText: 1, newText: 'after' }] },
      { path: 'note.txt', edits: [{ oldText: 'before', newText: 1 }] },
    ],
  },
  {
    name: 'write',
    fields: ['path', 'content'],
    valid: [
      { path: 'note.txt', content: 'hello' },
      { path: 'note.txt', content: '' },
    ],
    invalid: [
      { content: 'hello' },
      { path: 'note.txt' },
      { path: 1, content: 'hello' },
      { path: 'note.txt', content: 1 },
    ],
  },
  {
    name: 'find',
    fields: ['pattern', 'path', 'limit'],
    valid: [{ pattern: '*.txt' }, { pattern: 'src/*.txt', path: 'work', limit: 5 }],
    invalid: [{ path: 'work' }, { pattern: 123 }, { pattern: '*.txt', limit: '5' }],
  },
  {
    name: 'grep',
    fields: ['pattern', 'path', 'glob', 'ignoreCase', 'literal', 'context', 'limit'],
    valid: [{ pattern: 'x' }, { pattern: '-X', path: '.', glob: '*.ts', ignoreCase: true, literal: true, context: 2, limit: 8 }],
    invalid: [{}, { pattern: 'x', literal: 'true' }, { pattern: 'x', context: '2' }],
  },
  {
    name: 'web_search',
    fields: ['query', 'limit'],
    valid: [{ query: '天气' }, { query: '天气', limit: 2 }],
    invalid: [{}, { query: 123 }, { query: '天气', limit: '2' }],
  },
  {
    name: 'web_fetch',
    fields: ['urls', 'char_limit'],
    valid: [{ urls: ['https://example.com'] }, { urls: ['https://example.com'], char_limit: 2000 }],
    invalid: [{}, { urls: 'https://example.com' }, { urls: [123] }, { urls: [], char_limit: '2000' }],
  },
])('$name 参数规则保留约定字段、必填项、类型与允许的边界', async ({ name, fields, valid, invalid }) => {
  const { defaultTools } = await import('../src/tools.js')
  const tool = defaultTools.find(tool => tool.name === name)!

  if (!('properties' in tool.parameters) || typeof tool.parameters.properties !== 'object' || tool.parameters.properties === null) {
    throw new Error('Expected object parameter rules')
  }
  expect(Object.keys(tool.parameters.properties)).toEqual(fields)
  for (const parameters of valid) expect(Check(tool.parameters, parameters)).toBe(true)
  for (const parameters of invalid) expect(Check(tool.parameters, parameters)).toBe(false)
})

it('registers canonical regular files once and rejects invalid paths without recording partial results', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'si-present-'))
  const cwd = join(directory, 'workspace')
  const managed = join(cwd, 'managed')
  const credential = join(cwd, 'credentials.json')
  const credentialTemporary = credential + '.' + 'a'.repeat(24) + '.tmp'
  const outside = `${directory}/report.pdf`
  const runtime = new ToolRuntime()
  try {
    await Promise.all([mkdir(managed, { recursive: true }), writeFile(outside, '%PDF-1.7')])
    await Promise.all([
      writeFile(join(cwd, 'report.md'), '# Report'),
      writeFile(join(managed, 'private.md'), 'private'),
      writeFile(credentialTemporary, 'atomic write fixture'),
      symlink(join(cwd, 'report.md'), join(cwd, 'linked.md')),
      symlink(cwd, join(cwd, 'linked-folder')),
    ])
    const tools = createTools(runtime, { web_search: async () => '', web_fetch: async () => '' }, cwd, undefined, undefined, undefined, [managed, credential])
    const present = tools.find(tool => tool.name === 'present')!
    expect(buildSystemPrompt(cwd, tools)).toContain('call present for standalone deliverables')
    expect(buildSystemPrompt(cwd, tools.filter(tool => tool !== present))).not.toContain('call present')
    expect(buildSystemPrompt(cwd, tools)).toContain('[filename](path)')
    expect(buildSystemPrompt(cwd, tools)).toContain('inside the current workspace')
    const recordDetails = vi.fn()
    const context = { signal: new AbortController().signal, toolCallId: 'present', contentIndex: 0, recordDetails }
    await expect(present.execute({ files: [{ path: './report.md', description: 'Report' }, { path: 'report.md' }] }, context))
      .resolves.toBe('Presented 1 file.')
    expect(recordDetails).toHaveBeenCalledExactlyOnceWith({ presentedFiles: [
      { path: await realpath(join(cwd, 'report.md')), description: 'Report' },
    ] })
    recordDetails.mockClear()
    for (const path of [outside, '../report.pdf', 'missing.md', '.', 'linked.md', 'linked-folder/../report.md', 'report.md/', '\0.md',
      join(managed, 'private.md'), cwd + '/managed/../report.md', credentialTemporary, join(homedir(), '.agent-learning', 'auth.json')]) {
      await expect(present.execute({ files: [{ path: 'report.md' }, { path }] }, context)).rejects.toThrow()
      expect(recordDetails).not.toHaveBeenCalled()
    }
    await expect(present.execute({ files: [{ path: 'report.md' }] }, { ...context, nestedToolCallId: 'nested' })).rejects.toThrow('top-level')
    expect(recordDetails).not.toHaveBeenCalled()
    await expect(present.execute({ files: [{ path: 'report.md' }] }, { ...context, signal: AbortSignal.abort() })).rejects.toMatchObject({ code: 'interrupted' })
    expect(recordDetails).not.toHaveBeenCalled()
  } finally {
    await runtime.close()
    await rm(directory, { recursive: true, force: true })
  }
})
