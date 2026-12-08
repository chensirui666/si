export function createToolRegistrationOrder() {
  let tail = Promise.resolve()
  return () => {
    const previous = tail
    let release!: () => void
    const finished = new Promise<void>(resolve => { release = resolve })
    tail = previous.then(() => finished)
    return {
      async register<T>(submit: () => Promise<T>): Promise<T> {
        await previous
        try {
          // Release as soon as the tool joins its queue, while its work can continue.
          return submit()
        } finally { release() }
      },
      release,
    }
  }
}
