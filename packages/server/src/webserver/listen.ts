import type { AddressInfo, Server } from 'node:net'

const host = '127.0.0.1'
export const defaultPort = 3000
const lastPort = 3019

export function parseServerPort(value: string | undefined): number | undefined {
  if (value === undefined) return
  const port = Number(value)
  if (!/^\d+$/.test(value) || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('AGENT_LEARNING_SERVER_PORT 必须为 1–65535 的端口。')
  }
  return port
}

export async function listenOnLoopback(server: Server, requestedPort?: number): Promise<number> {
  for (let port = requestedPort ?? defaultPort; port <= (requestedPort ?? lastPort); port++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          resolve()
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
      return (server.address() as AddressInfo).port
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error
      if (requestedPort !== undefined) throw new Error(`${host}:${port} 已被占用。`, { cause: error })
    }
  }
  throw new Error(`${host}:${defaultPort}–${lastPort} 的端口均已被占用。`)
}

export function portFallbackNotice(port: number): string {
  return `默认端口 ${host}:${defaultPort} 已被占用，已顺延至 ${host}:${port}。依赖固定 ${host}:${defaultPort} 回调地址的插件（如 GitHub MCP App）在此端口不可用。`
}
