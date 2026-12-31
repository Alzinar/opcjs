import type { MessageTransport } from '../messageTransport'
import type { WebSocketLike } from './webSocketLike'
import { WebSocketReadableStream } from './WebSocketReadableStream'
import { WebSocketWritableStream } from './WebSocketWritableStream'

/** Received messages that may wait for being processed. */
const MAX_BUFFERED_MESSAGES = 1000

/** Transport over a WebSocket (OPC 10000-6 §7.5). */
export function createWebSocketTransport(webSocket: WebSocketLike): MessageTransport {
  return {
    readable: new WebSocketReadableStream(webSocket, MAX_BUFFERED_MESSAGES),
    writable: new WebSocketWritableStream(webSocket),
    send: (data) => webSocket.send(data),
    close: () => webSocket.close(),
    terminate: () => webSocket.terminate(),
  }
}
