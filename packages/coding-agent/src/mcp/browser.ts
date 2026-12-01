import { spawn } from 'node:child_process'
import { constants } from 'node:fs'
import { access } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { localMcpEnvironment } from './local.js'

const packageSpec = '@playwright/mcp@0.0.86'

export async function installedChrome(): Promise<string | undefined> {
  const candidates = process.platform === 'darwin'
    ? ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', join(homedir(), 'Applications/Google Chrome.app/Contents/MacOS/Google Chrome')]
    : process.platform === 'win32'
      ? [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA]
        .filter((path): path is string => Boolean(path)).map(path => join(path, 'Google/Chrome/Application/chrome.exe'))
      : ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome']
  for (const path of candidates) {
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path
  }
}

export async function prepareBrowserMcp(signal: AbortSignal, findChrome = installedChrome): Promise<{ command: string; args: string[] }> {
  const chrome = await findChrome()
  signal.throwIfAborted()
  if (!chrome) await installChromium(AbortSignal.any([signal, AbortSignal.timeout(180_000)]))
  const browser = chrome ? ['--browser', 'chrome', '--executable-path', chrome] : ['--browser', 'chromium']
  return { command: 'npx', args: ['--yes', '--prefer-offline', packageSpec, ...browser, '--headless', '--isolated', '--idle-timeout=0', '--no-webmcp'] }
}

function installChromium(signal: AbortSignal): Promise<void> {
  signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const windows = process.platform === 'win32'
    const args = ['--yes', '--prefer-offline', packageSpec, 'install-browser', 'chromium', '--no-shell']
    const child = spawn(windows ? 'npx.cmd' : 'npx', args, {
      env: localMcpEnvironment(), stdio: 'ignore', windowsHide: true, detached: !windows,
      shell: windows,
    })
    const failure = () => new Error('Chromium could not be installed. Check the npm registry and Playwright browser download connection.')
    const cancel = () => {
      if (!child.pid) return
      if (windows) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        .on('error', () => child.kill())
      else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
      }
    }
    signal.addEventListener('abort', cancel, { once: true })
    child.once('error', () => { signal.removeEventListener('abort', cancel); reject(failure()) })
    child.once('close', code => {
      signal.removeEventListener('abort', cancel)
      if (code === 0 && !signal.aborted) resolve()
      else reject(signal.reason ?? failure())
    })
  })
}
