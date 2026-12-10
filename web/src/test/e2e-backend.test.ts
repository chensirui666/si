import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, expect, it, vi } from 'vitest'
import { backendEnvironment } from '../../tests/e2e/backend-environment'

afterEach(() => vi.unstubAllEnvs())

it('passes only fixture runtime variables to the backend and leaves explicit live key files in the runner', () => {
  const names = ['DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'AWS_ACCESS_KEY_ID', 'GOOGLE_APPLICATION_CREDENTIALS',
    'GOOGLE_CLOUD_PROJECT', 'CLOUDFLARE_API_KEY', 'OPENROUTER_API_KEY', 'FUTURE_PROVIDER_TOKEN']
  for (const name of names) vi.stubEnv(name, 'controlled-test-value')
  vi.stubEnv('DEEPSEEK_LIVE_KEY_FILE', '/tmp/live-fixture.env')
  const directory = mkdtempSync(join(tmpdir(), 'isolated-model-e2e-'))
  try {
    const env = backendEnvironment(directory, 'http://127.0.0.1:37001', true)
    expect(env).toEqual({ PATH: process.env.PATH, HOME: directory, TMPDIR: directory,
      AGENT_LEARNING_E2E_MODEL_BASE_URL: 'http://127.0.0.1:37001', AGENT_LEARNING_E2E_MODEL_CLOCK: '1' })
    const count = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { Credentials } from '@agent-learning/credentials';
      import { discoverModels, ModelRegistry } from '@agent-learning/model';
      const registry = new ModelRegistry({ credentials: new Credentials(process.env.HOME + '/auth.json') });
      const directory = await discoverModels(registry);
      console.log(directory.models.length);
    `], { env, encoding: 'utf8' })
    expect(count.trim()).toBe('0')
  } finally { rmSync(directory, { recursive: true, force: true }) }
  expect(process.env.DEEPSEEK_LIVE_KEY_FILE).toBe('/tmp/live-fixture.env')
})
