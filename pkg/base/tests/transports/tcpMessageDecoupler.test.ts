import { describe, expect, it, vi } from 'vitest'

import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { StatusCode } from '../../src/types/statusCode'
import { TcpMessageDecoupler } from '../../src/transports/ws/tcpMessageDecoupler'

function makeMessage(type: string, size: number, announcedSize = size): Uint8Array {
  const message = new Uint8Array(size).fill(size)
  message.set(new TextEncoder().encode(type))
  new DataView(message.buffer).setUint32(4, announcedSize, true)
  return message
}

function join(...parts: Uint8Array[]): Uint8Array {
  return Uint8Array.from(parts.flatMap((part) => [...part]))
}

async function decouple(chunks: Uint8Array[], context?: SecureChannelContext): Promise<Uint8Array[]> {
  const decoupler = new TcpMessageDecoupler(vi.fn(), context)
  const messages: Uint8Array[] = []
  const received = decoupler.readable.pipeTo(new WritableStream({ write: (message) => void messages.push(message) }))
  const writer = decoupler.writable.getWriter()
  const sent = (async () => {
    for (const chunk of chunks) await writer.write(chunk)
    await writer.close()
  })()
  await Promise.all([received, sent])
  return messages
}

describe('TcpMessageDecoupler', () => {
  const messages = [makeMessage('OPNF', 8), makeMessage('MSGC', 300), makeMessage('MSGF', 9)]

  it.each([1, 3, 7, 8, 9, 100, 317])('restores messages that arrive in pieces of %i bytes', async (size) => {
    const data = join(...messages)
    const chunks = Array.from({ length: Math.ceil(data.length / size) }, (_, i) =>
      data.subarray(i * size, (i + 1) * size),
    )

    expect((await decouple(chunks)).map((message) => [...message])).toEqual(messages.map((message) => [...message]))
  })

  it.each<[string, Uint8Array, StatusCode]>([
    ['data that is no message', new TextEncoder().encode('GET / HTTP/1.1\r\n'), StatusCode.BadTcpMessageTypeInvalid],
    // Used to be an endless loop.
    ['a message without a size', makeMessage('MSGF', 8, 0), StatusCode.BadTcpMessageTypeInvalid],
    ['a message larger than agreed, without waiting for it', makeMessage('MSGF', 8, 1001), StatusCode.BadTcpMessageTooLarge],
  ])('rejects %s', async (_name, data, statusCode) => {
    const context = new SecureChannelContext('opc.tcp://localhost')
    context.maxRecvBufferSize = 1000
    context.onReceiveError = vi.fn()

    await expect(decouple([data], context)).rejects.toMatchObject({ statusCode })
    expect(context.onReceiveError).toHaveBeenCalledOnce()
  })
})
