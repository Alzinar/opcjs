/**
 * No Session may stay open on the server longer than the client uses it: disconnect() closes the
 * Session that was activated last, and a Session that could not be used is closed right away
 * (OPC 10000-4 §5.7.2, §5.7.3 and §5.7.4).
 */
import {
  ActivateSessionResponse,
  type ICertificateStore,
  type IOpcType,
  NodeId,
  ServiceError,
  StatusCode,
  UserTokenTypeEnum,
} from 'opcjs-base'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConfigurationClient } from '../src/configuration/configurationClient.js'
import type { SecurityConfiguration } from '../src/securityConfiguration.js'
import { SessionHandler } from '../src/sessions/sessionHandler.js'
import { UserIdentity } from '../src/userIdentity.js'
import { FakeServer, makeEndpoint, withHeader } from './fakeServer.js'

const identity = UserIdentity.newAnonymous()

type Handler = (request: IOpcType) => Promise<IOpcType>

function createHandler(server: FakeServer, security?: SecurityConfiguration): SessionHandler {
  const configuration = ConfigurationClient.getSimple('test', 'test')
  configuration.securityConfiguration = security
  const store = { getOwn: async () => null } as unknown as ICertificateStore
  return new SessionHandler(server.openChannel(), configuration, store)
}

const loginError = new ServiceError('login rejected', StatusCode.BadUserAccessDenied)
const rejectLogin: Handler = () => Promise.reject(loginError)

afterEach(() => {
  vi.useRealTimers()
})

describe('SessionHandler.closeSession()', () => {
  it('closes a session that was activated again on a new channel', async () => {
    const server = new FakeServer()
    const session = await createHandler(server).createNewSession(identity)
    const reconnected = createHandler(server)

    const reactivated = await reconnected.tryActivateExistingSession(
      session.getAuthToken(),
      session.getSessionId(),
      session.getEndpoint(),
      identity,
    )
    expect(reactivated).not.toBeNull()
    await reconnected.cancel(1)
    await reconnected.closeSession()

    expect(server.cancelledFor).toEqual([session.getAuthToken().toString()])
    expect(server.openSessions.size).toBe(0)
  })

  it('closes the new session if the existing one could not be activated', async () => {
    const server = new FakeServer()
    const handler = createHandler(server)
    server.onActivate = rejectLogin
    const reactivated = await handler.tryActivateExistingSession(
      NodeId.newNumeric(0, 1),
      1,
      makeEndpoint(),
      identity,
    )
    expect(reactivated).toBeNull()

    server.onActivate = async () => withHeader(new ActivateSessionResponse())
    await handler.createNewSession(identity)
    expect(server.openSessions.size).toBe(1)
    await handler.closeSession()

    expect(server.openSessions.size).toBe(0)
  })
})

describe('SessionHandler.createNewSession()', () => {
  it('closes the session and reports the reason if the login is rejected', async () => {
    const server = new FakeServer()
    server.onActivate = rejectLogin

    await expect(createHandler(server).createNewSession(identity)).rejects.toBe(loginError)

    expect(server.openSessions.size).toBe(0)
  })

  it.each<[string, Handler]>([
    ['is refused', () => Promise.reject(new Error('the connection is gone'))],
    ['is never answered', () => new Promise(() => undefined)],
  ])('reports the rejected login even if CloseSession %s', async (_name, onClose) => {
    vi.useFakeTimers()
    const server = new FakeServer()
    server.onActivate = rejectLogin
    server.onClose = onClose

    const rejection = expect(createHandler(server).createNewSession(identity)).rejects.toBe(
      loginError,
    )
    await vi.advanceTimersByTimeAsync(60_000)

    await rejection
    expect(vi.getTimerCount()).toBe(0)
  })

  it('closes the session if the client does not allow the user token type', async () => {
    const server = new FakeServer()
    const handler = createHandler(server, { allowedUserTokenTypes: [UserTokenTypeEnum.UserName] })

    await expect(handler.createNewSession(identity)).rejects.toThrow('not permitted')

    expect(server.openSessions.size).toBe(0)
  })

  it('closes the session if the server does not have the endpoint of the client', async () => {
    const server = new FakeServer()
    server.sessionEndpoint = makeEndpoint('opc.wss://test/other')

    await expect(createHandler(server).createNewSession(identity)).rejects.toThrow('not found')

    expect(server.openSessions.size).toBe(0)
  })
})
