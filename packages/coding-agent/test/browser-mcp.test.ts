import { afterEach, expect, it, vi } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { prepareBrowserMcp } from '../src/mcp/browser.js'
import { McpManager } from '../src/mcp/manager.js'
import { PluginManager } from '../src/plugins/manager.js'

vi.mock('node:fs/promises', async importOriginal => ({
  ...await importOriginal<typeof import('node:fs/promises')>(),
  access: vi.fn().mockRejectedValue(new Error('Chrome is unavailable in this test')),
}))

afterEach(() => vi.unstubAllEnvs())

it('uses the discovered Chrome executable in an isolated, non-expiring browser', async () => {
  const chrome = '/test/installed Chrome'
  const config = await prepareBrowserMcp(new AbortController().signal, async () => chrome)
  expect(config.command).toBe('npx')
  expect(config.args).toEqual([
    '--yes', '--prefer-offline', '@playwright/mcp@0.0.86', '--browser', 'chrome', '--executable-path', chrome,
    '--headless', '--isolated', '--idle-timeout=0', '--no-webmcp',
  ])
})

it('reports a failed dependency preparation when neither Chrome nor npx is available', async () => {
  vi.stubEnv('PATH', '')
  await expect(prepareBrowserMcp(new AbortController().signal, async () => undefined))
    .rejects.toThrow('Chromium could not be installed')
})

it('requires approval before the official plugin attempts a Chromium download', async () => {
  vi.stubEnv('PATH', '')
  const directory = await mkdtemp(join(tmpdir(), 'si-browser-setup-'))
  const applicationRoot = join(directory, 'app')
  const pluginRoot = join(applicationRoot, 'browser')
  await mkdir(pluginRoot, { recursive: true })
  await writeFile(join(applicationRoot, 'marketplace.json'), JSON.stringify({
    name: 'fixture', plugins: [{ name: 'browser', source: { source: 'local', path: './browser' } }],
  }))
  await writeFile(join(pluginRoot, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'browser',
  }))
  await writeFile(join(pluginRoot, 'mcp.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { browser: { type: 'stdio', command: 'npx', args: ['@playwright/mcp@0.0.86'] } },
  }))
  const mcp = new McpManager(directory)
  await mcp.start()
  const fetch = vi.fn<typeof globalThis.fetch>(async () => { throw new Error('Unexpected package request') })
  const plugins = new PluginManager(directory, mcp, {
    applicationRoot, findChrome: async () => undefined, fetch,
  })
  const browser = async () => (await plugins.listPlugins()).find(plugin => plugin.id === 'browser')
  const probeStdio = vi.spyOn(mcp, 'probePluginStdio')
  try {
    await plugins.install('browser')
    await vi.waitFor(async () => expect(await browser()).toMatchObject({
      installed: true, mcp: [expect.objectContaining({ status: 'dependency_required' })],
    }))
    await expect(plugins.prepareComponent('browser', 'browser', {})).rejects.toMatchObject({ statusCode: 400 })
    expect(probeStdio).not.toHaveBeenCalled()
    await plugins.prepareComponent('browser', 'browser', { confirm: true })
    await vi.waitFor(async () => expect(await browser()).toMatchObject({
      installed: true, mcp: [expect.objectContaining({ status: 'failed' })],
    }))
    expect(probeStdio).not.toHaveBeenCalled()
    expect(fetch).not.toHaveBeenCalled()
    expect(mcp.listServers()).toEqual([])
  } finally {
    await plugins.close()
    await mcp.close()
    await rm(directory, { recursive: true, force: true })
  }
})
