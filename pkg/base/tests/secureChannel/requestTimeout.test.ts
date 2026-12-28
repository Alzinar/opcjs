/**
 * Timeout of requests, which the client side of the Communication Stack takes from
 * `RequestHeader.timeoutHint` (OPC 10000-4 §7.32).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { OpenSecureChannelRequest, ReadRequest, ReadResponse, RequestHeader, ServiceFault } from '../../src/schema/types'
import type { MsgBase } from '../../src/secureChannel/messages/msgBase'
import { DEFAULT_REQUEST_TIMEOUT_MS, RequestTimeoutError } from '../../src/secureChannel/requestTimeout'
import { SecureChannelContext } from '../../src/secureChannel/secureChannelContext'
import { SecureChannelFacade } from '../../src/secureChannel/secureChannelFacade'
import type { IOpcType } from '../../src/types/iOpcType'
import { StatusCode } from '../../src/types/statusCode'

let sent: MsgBase[]
let respond: (request: MsgBase, body: IOpcType) => Promise<void>
let facade: SecureChannelFacade

function createFacade(requestTimeoutMs?: number): SecureChannelFacade {
  const reader = new TransformStream<MsgBase, MsgBase>()
  const writer = new TransformStream<MsgBase, MsgBase>()
  sent = []
  void writer.readable.pipeTo(new WritableStream({ write: (message) => void sent.push(message) }))
  const responses = reader.writable.getWriter()
  respond = ({ sequenceHeader }, body) =>
    responses.write({ header: { msgType: 0 }, sequenceHeader, body } as unknown as MsgBase)
  return new SecureChannelFacade(
    new SecureChannelContext('opc.wss://localhost:4840'),
    reader,
    writer,
    requestTimeoutMs,
  )
}

function createRequest(timeoutHint: number): ReadRequest {
  const request = new ReadRequest()
  request.requestHeader = new RequestHeader()
  request.requestHeader.timeoutHint = timeoutHint
  return request
}

beforeEach(() => {
  vi.useFakeTimers()
  facade = createFacade()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('issueServiceRequest()', () => {
  it('fails after the timeoutHint of the request', async () => {
    const onError = vi.fn()
    void facade.issueServiceRequest(createRequest(500)).catch(onError)

    await vi.advanceTimersByTimeAsync(499)
    expect(onError).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)

    expect(onError).toHaveBeenCalledOnce()
    const [error] = onError.mock.calls[0]
    expect(error).toBeInstanceOf(RequestTimeoutError)
    expect(error).toMatchObject({ statusCode: StatusCode.BadRequestTimeout })
    expect(vi.getTimerCount()).toBe(0)
  })

  it('discards the late response and keeps the channel usable', async () => {
    const late = facade.issueServiceRequest(createRequest(500)).catch((error: Error) => error.name)
    await vi.advanceTimersByTimeAsync(500)
    expect(await late).toBe('RequestTimeoutError')

    await respond(sent[0], new ServiceFault())
    await respond(sent[0], new ReadResponse())

    const next = facade.issueServiceRequest(createRequest(500))
    await vi.advanceTimersByTimeAsync(0)
    const response = new ReadResponse()
    await respond(sent[1], response)
    expect(await next).toBe(response)
  })

  it.each([0, undefined])('waits without a limit if the timeoutHint is %s', async (timeoutHint) => {
    const onEnd = vi.fn()
    void facade.issueServiceRequest(createRequest(timeoutHint as number)).then(onEnd, onEnd)

    await vi.advanceTimersByTimeAsync(24 * 3_600_000)

    expect(onEnd).not.toHaveBeenCalled()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('supports the largest timeoutHint, which exceeds the range of timers', async () => {
    const onEnd = vi.fn()
    void facade.issueServiceRequest(createRequest(0xffffffff)).then(onEnd, onEnd)

    await vi.advanceTimersByTimeAsync(3_600_000)

    expect(onEnd).not.toHaveBeenCalled()
  })

  it.each<[string, () => Promise<unknown> | void]>([
    ['a response', () => respond(sent[0], new ReadResponse())],
    ['a fault', () => respond(sent[0], new ServiceFault())],
    ['close()', () => void facade.close()],
  ])('leaves no timer behind after %s', async (_name, end) => {
    const request = facade.issueServiceRequest(createRequest(500)).catch(() => undefined)
    await vi.advanceTimersByTimeAsync(0)
    expect(vi.getTimerCount()).toBe(1)

    await end()
    await request

    expect(vi.getTimerCount()).toBe(0)
  })

  it('leaves no timer behind if the request cannot be sent', async () => {
    const writer = new TransformStream<MsgBase, MsgBase>()
    writer.readable
      .pipeTo(new WritableStream({ write: () => Promise.reject(new Error('not open')) }))
      .catch(() => undefined)
    facade = new SecureChannelFacade(
      new SecureChannelContext('opc.wss://localhost:4840'),
      new TransformStream<MsgBase, MsgBase>(),
      writer,
    )

    await expect(facade.issueServiceRequest(createRequest(500))).rejects.toThrow('not open')

    expect(vi.getTimerCount()).toBe(0)
  })
})

describe('OpenSecureChannel', () => {
  it.each<[string, () => Promise<void>]>([
    ['issue', () => facade.openSecureChannel()],
    ['renewal', () => facade.renewSecurityToken()],
  ])('uses the configured timeout (%s)', async (_name, send) => {
    facade = createFacade(700)
    const result = expect(send()).rejects.toThrow(RequestTimeoutError)
    await vi.advanceTimersByTimeAsync(0)
    const { requestHeader } = sent[0].body as OpenSecureChannelRequest
    expect(requestHeader.timeoutHint).toBe(700)

    await vi.advanceTimersByTimeAsync(700)

    await result
    expect(vi.getTimerCount()).toBe(0)
  })

  it('has a default timeout', () => {
    expect(facade.requestTimeoutMs).toBe(DEFAULT_REQUEST_TIMEOUT_MS)
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(60_000)
  })

  it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, 2 ** 32])('rejects the timeout %s', (timeout) => {
    expect(() => createFacade(timeout)).toThrow(RangeError)
  })
})
