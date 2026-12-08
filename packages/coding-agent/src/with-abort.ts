import { addAbortListener } from 'node:events'

export async function withAbort<T>(signal: AbortSignal, action: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  let subscription: ReturnType<typeof addAbortListener> | undefined
  try {
    return await Promise.race([
      action(),
      new Promise<never>((_, reject) => { subscription = addAbortListener(signal, () => reject(signal.reason)) }),
    ])
  } finally { subscription?.[Symbol.dispose]() }
}
