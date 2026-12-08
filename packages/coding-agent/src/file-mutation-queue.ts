import { isNewFileAlias, resolveFileMutationPath, type FileMutationPath } from './file-mutation-path.js'
import { withAbort } from './with-abort.js'

const queues = new Map<string, Promise<void>>()
let registrations = Promise.resolve()

type Reservation = {
  key: string
  tail: Promise<void>
  release(): void
}

export async function withFileMutationQueue<T>(path: string, signal: AbortSignal, run: (file: FileMutationPath) => Promise<T>): Promise<T> {
  let reserved: Reservation | undefined
  const registration = registrations.then(async () => {
    const file = await withAbort(signal, () => resolveFileMutationPath(path, signal))
    signal.throwIfAborted()
    const key = [file.key, file.folded, file.exact].find(candidate => queues.has(candidate)) ?? file.key
    const previous = queues.get(key)
    let release!: () => void
    const finished = new Promise<void>(resolve => { release = resolve })
    const tail = previous ? previous.then(() => finished) : finished
    queues.set(key, tail)
    reserved = { key, tail, release }
    return { file, previous }
  })
  registrations = registration.then(() => undefined, () => undefined)
  try {
    const { file, previous } = await withAbort(signal, () => registration)
    let current = file
    if (previous) {
      await withAbort(signal, () => previous)
      current = await withAbort(signal, () => resolveFileMutationPath(path, signal))
      if (current.versionKey !== file.versionKey && current.exact !== file.exact &&
          !await withAbort(signal, () => isNewFileAlias(file, current))) {
        throw new Error(`File path changed: ${path}. Use read to check the target before retrying.`)
      }
    }
    signal.throwIfAborted()
    return await run(current)
  } finally {
    if (reserved) {
      const { key, tail, release } = reserved
      release()
      // A cancelled waiter releases its own slot while its predecessor retains the path.
      void tail.then(() => { if (queues.get(key) === tail) queues.delete(key) })
    }
  }
}
