import { constants } from 'node:fs'
import { access, realpath, stat } from 'node:fs/promises'
import { delimiter, resolve } from 'node:path'

// Shell syntax such as a redirection can itself return 1.
const standaloneCommand = /^(grep|rg|diff)(?:[ \t]+(?:'[^']*'|"[^"$`\\]*"|\\[^\r\n]|[^ \t\r\n"'\\$`|&;<>()#])+)*$/

type KnownCommand = 'grep' | 'rg' | 'diff'

export async function identifyBashCommand(command: string, cwd: string, env: NodeJS.ProcessEnv): Promise<KnownCommand | undefined> {
  const name = standaloneCommand.exec(command.replace(/^[ \t\n]+|[ \t\n]+$/g, ''))?.[1] as KnownCommand | undefined
  if (!name || env.PATH === undefined || env.BASH_ENV
    || env[`BASH_FUNC_${name}%%`] || env[name]?.startsWith('() {')) return
  for (const directory of env.PATH.split(delimiter)) {
    const candidate = resolve(cwd, directory, name)
    try {
      await access(candidate, constants.X_OK)
      if (!(await stat(candidate)).isFile()) continue
    } catch {
      continue
    }
    // Check the first executable, including symlink targets and PATH entries relative to cwd.
    const path = await realpath(candidate).catch(() => undefined)
    if (path === `/usr/bin/${name}` || path === `/bin/${name}`) return name
    if (name === 'rg' && path && /^\/(?:opt\/homebrew|usr\/local)\/Cellar\/ripgrep\/[^/]+\/bin\/rg$/.test(path)) return name
    return
  }
}

const exitNotes: Partial<Record<number, string>> = {
  126: 'Usually means the command could not be executed',
  127: 'Usually means the command was not found',
  137: 'May indicate SIGKILL, including an out-of-memory kill. The program can also return 137 directly.',
  139: 'May indicate SIGSEGV. The program can also return 139 directly.',
}
const signalNotes: Partial<Record<NodeJS.Signals, string>> = {
  SIGKILL: 'Forcibly terminated',
  SIGSEGV: 'Segmentation fault, usually due to invalid memory access',
}

export function describeBashExit(command: KnownCommand | undefined, code: number | null, signal: NodeJS.Signals | null): string | undefined {
  if (signal) {
    const note = signalNotes[signal]
    return `Process terminated by ${signal}${note ? ` (${note})` : ''}`
  }
  if (code === null) return undefined
  const note = code === 1 && command ? command === 'diff' ? 'Files differ' : 'No matches found' : exitNotes[code]
  return note ? `Exit code ${code} (${note})` : undefined
}
