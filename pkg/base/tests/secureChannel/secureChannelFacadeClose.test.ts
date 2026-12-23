/**
 * Regression tests for how `SecureChannelFacade` handles the inbound stream ending.
 *
 * There are two distinct cases:
 * - Unexpected: the transport (WebSocket) closes on its own — i.e. without an
 *   explicit error — the underlying stream pipeline ends via a normal `done`
 *   signal rather than a rejection (see `WebSocketReadableStream.sourceOnPull`,
 *   which calls `controller.close()` on `ws.setOnClose`). `routeFrames()` must
 *   treat that `done` the same as a thrown error and reject every pending
 *   request (in particular a long-poll Publish request), otherwise the caller
 *   hangs forever and the client never learns the connection is gone — which is
 *   what caused the Publish loop to stop resuming after a reconnect (it never
 *   even *tried* to reconnect, its in-flight Publish promise never settled).
 * - Graceful: the application calls `close()` itself. No response can arrive any
 *   more, so the pending requests are rejected as abandoned.
 */
import { describe, expect, it, vi } from 'vitest'

import { SecureChannelFacade } from '../../src/secureChannel/secureChannelFacade'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelError } from '../../src/secureChannel/secureChannelError'
import { ChannelClosedError, RequestAbandonedError } from '../../src/secureChannel/pendingRequests'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { ChannelSecurityToken, OpenSecureChannelResponse, ResponseHeader } from '../../src/schema/types'
import { MsgError } from '../../src/transports/messages/msgError'
import { TcpConnectionHandler } from '../../src/transports/ws/tcpConnectionHandler'
import { TcpMessageInjector } from '../../src/transports/ws/tcpMessageInjector'
import { StatusCode } from '../../src/types/statusCode'
import type { IOpcType } from '../../src/types/iOpcType'

describe('SecureChannelFacade - connection loss', () => {
  it('rejects pending requests when the inbound stream closes cleanly (no thrown error)', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()

    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)

    // Drain the outbound side so `writer.write()` resolves (mirrors production,
    // where the outbound pipe chain always drains synchronously into `ws.send()`).
    void writerTransform.readable.pipeTo(new WritableStream())

    const pending = facade.issueServiceRequest({} as IOpcType)

    // Simulate the transport closing cleanly: the readable side ends via `done`,
    // not via an error — matching WebSocketReadableStream's onClose behaviour.
    await readerTransform.writable.getWriter().close()

    await expect(pending).rejects.toThrow(ChannelClosedError)
  }, 2000)

  it('reports the Error message of the server as the reason for closing (OPC 10000-6 §7.1.2.5)', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)
    void writerTransform.readable.pipeTo(new WritableStream())
    const pending = facade.issueServiceRequest({} as IOpcType)

    new TcpConnectionHandler(new TcpMessageInjector(), context).onTcpMessage(
      new MsgError(StatusCode.BadSecurityChecksFailed, null),
    )
    await readerTransform.writable.getWriter().close()

    await expect(pending).rejects.toMatchObject({ statusCode: StatusCode.BadSecurityChecksFailed })
  }, 2000)

  it('reports the Error message of the server even if the socket then fails', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)
    void writerTransform.readable.pipeTo(new WritableStream())
    const pending = facade.issueServiceRequest({} as IOpcType)

    new TcpConnectionHandler(new TcpMessageInjector(), context).onTcpMessage(
      new MsgError(StatusCode.BadSecurityChecksFailed, null),
    )
    // E.g. the server drops the connection without a WebSocket closing handshake.
    await readerTransform.writable.getWriter().abort(new Error('socket error'))

    await expect(pending).rejects.toMatchObject({ statusCode: StatusCode.BadSecurityChecksFailed })
  }, 2000)

  it('rejects a request whose message cannot be sent, and every later one', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const facade = new SecureChannelFacade(context, new TransformStream<MsgBase, MsgBase>(), writerTransform)

    // The socket is no longer open, but its close event has not been processed yet.
    const socket = new WritableStream<MsgBase>({
      write: () => {
        throw new Error('WebSocket is not open')
      },
    })
    writerTransform.readable.pipeTo(socket).catch(() => undefined)

    for (let request = 1; request <= 2; request++) {
      const error: unknown = await facade.issueServiceRequest({} as IOpcType).catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ChannelClosedError)
      expect((error as Error).message).toContain('WebSocket is not open')
    }
  }, 2000)

  it.each([
    ['an error of the socket', new Error('socket error')],
    // Not to be mistaken for an Error message of the server.
    ['a message that fails the security checks', new SecureChannelError('Invalid signature', StatusCode.BadSecurityChecksFailed)],
    ['something that is no error', 'broken'],
  ])('reports %s as a lost connection, for pending and later requests', async (_name, cause) => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)
    void writerTransform.readable.pipeTo(new WritableStream())
    const pending = facade.issueServiceRequest({} as IOpcType)

    await readerTransform.writable.getWriter().abort(cause)

    for (const request of [pending, facade.issueServiceRequest({} as IOpcType)]) {
      const error: unknown = await request.catch((e: unknown) => e)
      expect(error).toBeInstanceOf(ChannelClosedError)
      // The client did not close the channel itself.
      expect(error).not.toBeInstanceOf(RequestAbandonedError)
      expect((error as Error).cause).toBe(cause)
      expect((error as Error).message).toContain(cause instanceof Error ? cause.message : cause)
    }
  }, 2000)

  it('rejects the pending requests as abandoned when close() is called', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const facade = new SecureChannelFacade(context, new TransformStream<MsgBase, MsgBase>(), writerTransform)
    void writerTransform.readable.pipeTo(new WritableStream())
    const pending = facade.issueServiceRequest({} as IOpcType)

    facade.close()

    await expect(pending).rejects.toThrow(RequestAbandonedError)
  }, 2000)

  it('rejects requests after close() as not sent, and forgets its keys', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    context.tokens.add({ tokenId: 1, security: {} as never, lifetimeMs: 1000 })
    const facade = new SecureChannelFacade(
      context,
      new TransformStream<MsgBase, MsgBase>(),
      new TransformStream<MsgBase, MsgBase>(),
    )

    facade.close()

    const error: unknown = await facade.issueServiceRequest({} as IOpcType).catch((e: unknown) => e)
    expect(error).toBeInstanceOf(ChannelClosedError)
    expect(error).not.toBeInstanceOf(RequestAbandonedError)
    expect(() => context.tokens.getForSending()).toThrow('not open')
  })
})

it('neither keeps the keys nor renews them if the channel is closed while they are derived', async () => {
  vi.useFakeTimers()
  try {
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)
    const { policy } = context.security
    const createSecurity = policy.createSymmetricSecurity.bind(policy)
    vi.spyOn(policy, 'createSymmetricSecurity').mockImplementation(async (...args) => {
      facade.close()
      return createSecurity(...args)
    })

    const opening = facade.openSecureChannel()
    const { value: request } = await writerTransform.readable.getReader().read()
    const response = new OpenSecureChannelResponse()
    response.responseHeader = new ResponseHeader()
    response.responseHeader.serviceResult = StatusCode.Good
    response.securityToken = new ChannelSecurityToken()
    response.securityToken.revisedLifetime = 3_600_000
    response.serverNonce = null
    void readerTransform.writable.getWriter().write({
      header: { msgType: 'OPNF' },
      sequenceHeader: request!.sequenceHeader,
      body: response,
    } as unknown as MsgBase)
    await expect(opening).rejects.toThrow(ChannelClosedError)

    expect(vi.getTimerCount()).toBe(0)
    expect(() => context.tokens.getForSending()).toThrow('not open')
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
