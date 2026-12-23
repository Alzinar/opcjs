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
 * - Graceful: the application calls `close()` itself. That's not a failure, so
 *   nothing is rejected — any in-flight request is simply abandoned.
 */
import { describe, expect, it, vi } from 'vitest'

import { SecureChannelFacade } from '../../src/secureChannel/secureChannelFacade'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { ChannelClosedError } from '../../src/secureChannel/pendingRequests'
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

    await expect(facade.issueServiceRequest({} as IOpcType)).rejects.toThrow('WebSocket is not open')
    await expect(facade.issueServiceRequest({} as IOpcType)).rejects.toThrow('WebSocket is not open')
  }, 2000)

  it('does not reject pending requests when close() is called explicitly (graceful shutdown)', async () => {
    const context = new SecureChannelContext('opc.wss://localhost:4840')
    const readerTransform = new TransformStream<MsgBase, MsgBase>()
    const writerTransform = new TransformStream<MsgBase, MsgBase>()

    const facade = new SecureChannelFacade(context, readerTransform, writerTransform)
    void writerTransform.readable.pipeTo(new WritableStream())

    const pending = facade.issueServiceRequest({} as IOpcType)

    facade.close()

    const settled = await Promise.race([
      pending.then(() => 'resolved', () => 'rejected'),
      new Promise<'unsettled'>((resolve) => setTimeout(() => resolve('unsettled'), 20)),
    ])

    expect(settled).toBe('unsettled')
  }, 2000)
})

it('does not schedule a token renewal if the channel is closed while its keys are derived', async () => {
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
    await opening

    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
  }
})
