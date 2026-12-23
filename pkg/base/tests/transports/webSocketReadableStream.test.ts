import { describe, expect, it, vi } from 'vitest'

import { WebSocketReadableStream } from '../../src/transports/ws/WebSocketReadableStream'

describe('WebSocketReadableStream', () => {
  it('ignores events of the socket after it was cancelled', async () => {
    let onMessage: (data: Uint8Array) => void = () => undefined
    let onClose: () => void = () => undefined
    const close = vi.fn()
    const stream = new WebSocketReadableStream(
      {
        send: vi.fn(),
        close,
        setOnMessage: (handler) => { onMessage = handler },
        setOnClose: (handler) => { onClose = handler },
        setOnError: vi.fn(),
      },
      10,
    )
    const reader = stream.getReader()
    reader.read().catch(() => undefined)

    await reader.cancel(new Error('message rejected'))

    expect(close).toHaveBeenCalled()
    // An exception in these handlers would be uncaught and end a server process.
    expect(() => onMessage(Uint8Array.of(1))).not.toThrow()
    expect(() => onClose()).not.toThrow()
  })
})
