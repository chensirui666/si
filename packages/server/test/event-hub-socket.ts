import { EventEmitter } from 'node:events'
import { IncomingMessage } from 'node:http'
import { Socket } from 'node:net'
import { vi } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import type { EventHub } from '../src/webserver/event-hub.js'
import type { ClientFrame, ServerFrame } from '../src/webserver/protocol.js'

export class HubSocket extends EventEmitter {
  readyState: number = WebSocket.OPEN
  bufferedAmount = 0
  readonly sent: ServerFrame[] = []
  readonly ping = vi.fn((_data: unknown, _mask: unknown, done: (error?: Error) => void) => done())
  readonly close = vi.fn((_code: number, _reason: string) => this.terminate())

  send(message: string, complete: (error?: Error) => void) { this.sent.push(JSON.parse(message)); complete() }
  frame(frame: ClientFrame) { this.emit('message', Buffer.from(JSON.stringify(frame)), false) }
  terminate() { this.readyState = WebSocket.CLOSED; this.emit('close') }

  // Replace just the handshake. Keep the hub's upgrade callback and ws client tracking.
  upgrade(hub: EventHub, defer?: (finish: () => void) => void) {
    const client = this as unknown as WebSocket
    const socket = new Socket()
    const upgrade = vi.spyOn(WebSocketServer.prototype, 'handleUpgrade').mockImplementationOnce(function (
      this: WebSocketServer, req, _socket, _head, accept,
    ) {
      const finish = () => {
        this.clients.add(client)
        client.once('close', () => this.clients.delete(client))
        accept(client, req)
      }
      if (defer) defer(finish)
      else finish()
    })
    try { hub.upgrade(new IncomingMessage(socket), socket, Buffer.alloc(0)) }
    finally { upgrade.mockRestore(); socket.destroy() }
    return this
  }
}
