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
        terminate: vi.fn(),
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

  it('accepts nothing more after its buffer overflowed, so that no message is skipped', async () => {
    let onMessage: (data: Uint8Array) => void = () => undefined
    const close = vi.fn()
    const stream = new WebSocketReadableStream(
      {
        send: vi.fn(),
        close,
        terminate: vi.fn(),
        setOnMessage: (handler) => { onMessage = handler },
        setOnClose: vi.fn(),
        setOnError: vi.fn(),
      },
      2,
    )
    const reader = stream.getReader()
    const received: number[] = []
    // More than the buffer and the queue of the stream can hold together.
    for (const value of [1, 2, 3, 4]) onMessage(Uint8Array.of(value))
    expect(close).toHaveBeenCalled()

    const readAll = async (): Promise<void> => {
      for (let value = 5; value < 20; value++) {
        const { value: message } = await reader.read()
        received.push(message![0])
        // There is room again.
        onMessage(Uint8Array.of(value))
      }
    }

    await expect(readAll()).rejects.toThrow('overflow')
    expect(received.length).toBeGreaterThan(0)
    expect(received).toEqual([1, 2, 3].slice(0, received.length))
  })
})
