import { createServer, type ServerResponse } from 'node:http'
import { once } from 'node:events'
import { fixtureRequest, fixtureStream, type RequestBody } from './model-wire.js'

// 只替换服务商边界，SDK、Agent、HTTP/WS 与页面全部使用生产实现。
export async function startModelServer({ deferTitles = false, promptTokens = 17 } = {}) {
  const exchanges: {
    path: string | undefined
    authorized: boolean
    authorization?: string
    body: RequestBody
    delta: (delta: Record<string, unknown>) => void
    end: () => void
    finish: (reason?: 'stop' | 'tool_calls' | 'length') => void
    closed: boolean
  }[] = []
  const titleExchanges: typeof exchanges = []
  const rejectedBodies: RequestBody[] = []
  const responses = new Set<ServerResponse>()
  let rejected = 0
  let nextFailure: { status: number; retryAfter?: string; code?: string } | undefined
  let rejectNext = false
  const server = createServer(async (request, response) => {
    request.setEncoding('utf8')
    let body = ''
    for await (const chunk of request) body += String(chunk)
    const parsed = fixtureRequest(request.url, body)
    const title = parsed.messages.some(message => message.role === 'system' && typeof message.content === 'string' && message.content.startsWith('Write a short, single-line title'))
    if (!title && nextFailure) {
      rejectedBodies.push(parsed)
      const { status, retryAfter, code } = nextFailure
      nextFailure = undefined
      rejected++
      response.writeHead(status, { 'Content-Type': 'application/json', ...(retryAfter && { 'Retry-After': retryAfter }) })
      response.end(JSON.stringify({ error: { code, message: 'Controlled HTTP failure' } }))
      return
    }
    if (!title && rejectNext) {
      rejectNext = false
      rejected++
      response.writeHead(400, { 'Content-Type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'Invalid message format for this conversation history' } }))
      return
    }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    response.flushHeaders()
    responses.add(response)
    response.once('close', () => responses.delete(response))
    const upstream = fixtureStream(request.url, frame => { response.write(frame) }, {
      id: `controlled-${exchanges.length + 1}`, model: parsed.model,
      usage: { prompt_tokens: promptTokens, completion_tokens: 9, total_tokens: promptTokens + 9 },
    })
    const apiKey = request.headers['x-api-key']
    const authorization = request.headers.authorization ?? (typeof apiKey === 'string' ? `Bearer ${apiKey}` : undefined)
    const exchange = {
      path: request.url,
      authorized: authorization === 'Bearer controlled-stage3-key',
      authorization,
      body: parsed,
      delta: upstream.delta,
      end: () => response.end(),
      finish: (reason: 'stop' | 'tool_calls' | 'length' = 'stop') => {
        upstream.finish(reason)
        response.end()
      },
      closed: false,
    }
    response.once('close', () => { exchange.closed = true })
    if (title) {
      titleExchanges.push(exchange)
      if (!deferTitles) exchange.finish()
    } else exchanges.push(exchange)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw new Error('受控模型服务未能取得端口')
  return {
    exchanges, titleExchanges, rejectedBodies,
    get rejected() { return rejected },
    rejectOnce(failure: NonNullable<typeof nextFailure>) { nextFailure = failure },
    rejectHistory() { rejectNext = true },
    baseURL: `http://127.0.0.1:${address.port}/v1`,
    close: async () => {
      for (const response of responses) response.destroy()
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    },
  }
}
