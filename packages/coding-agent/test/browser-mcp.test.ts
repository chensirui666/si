import { afterEach, expect, it, vi } from 'vitest'
import { prepareBrowserMcp } from '../src/mcp/browser.js'
import { OfficialMcpInstalls } from '../src/mcp/official-install.js'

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
  const probeStdio = vi.fn()
  const installs = new OfficialMcpInstalls({
    changed: vi.fn(), installed: vi.fn(), oauthOptions: vi.fn(),
    probeStdio, publishStdio: vi.fn(), publishHttp: vi.fn(),
  })
  const browser = () => installs.list().find(plugin => plugin.id === 'browser')?.installation
  try {
    const attempt = installs.start('browser', 'http://127.0.0.1/api/mcp/oauth/callback').installation!
    await vi.waitFor(() => expect(browser()).toMatchObject({ status: 'dependency_required', attemptId: attempt.attemptId }))
    expect(probeStdio).not.toHaveBeenCalled()
    installs.advance('browser', attempt.attemptId)
    await vi.waitFor(() => expect(browser()).toMatchObject({ status: 'failed', failure: 'dependency', attemptId: attempt.attemptId }))
    expect(probeStdio).not.toHaveBeenCalled()
  } finally {
    await Promise.allSettled(installs.close())
  }
})
