import { describe, it, expect, vi, afterEach } from 'vitest'

import {
  ActivateSessionRequest,
  AnonymousIdentityToken,
  CloseSessionRequest,
  CreateSessionRequest,
  ExtensionObject,
  initLoggerProvider,
  LoggerFactory,
  NodeId,
  NodeIdType,
  RequestHeader,
  SignatureData,
  StatusCode,
  UserNameIdentityToken,
} from 'opcjs-base'
import type { LogRecord } from 'opcjs-base'

import { ConfigurationServer } from '../src/configuration/configurationServer.js'
import {
  validateAnonymousToken,
  AuthenticationError,
} from '../src/security/anonymousAuthenticator.js'
import { SessionService } from '../src/services/sessionService.js'
import { SessionManager, SessionError } from '../src/sessions/sessionManager.js'

// ── helpers ──────────────────────────────────────────────────────────────────

function makeConfig(overrides?: {
  minSessionTimeoutMs?: number
  maxSessionTimeoutMs?: number
  maxSessions?: number
}) {
  const cfg = ConfigurationServer.getSimple('TestServer', 'test')
  if (overrides != null) {
    if (overrides.minSessionTimeoutMs !== undefined) cfg.minSessionTimeoutMs = overrides.minSessionTimeoutMs
    if (overrides.maxSessionTimeoutMs !== undefined) cfg.maxSessionTimeoutMs = overrides.maxSessionTimeoutMs
    if (overrides.maxSessions !== undefined) cfg.maxSessions = overrides.maxSessions
  }
  return cfg
}

function makeAnonToken(policyId = 'anonymous'): ExtensionObject {
  const token = new AnonymousIdentityToken()
  token.policyId = policyId
  return ExtensionObject.newBinary(token)
}

/** A token of a type that the server does not offer. */
function makeUserNameToken(policyId: string): ExtensionObject {
  const token = new UserNameIdentityToken()
  token.policyId = policyId
  token.userName = 'alice'
  token.password = new Uint8Array()
  token.encryptionAlgorithm = ''
  return ExtensionObject.newBinary(token)
}

// ── validateAnonymousToken ────────────────────────────────────────────────────

describe('validateAnonymousToken', () => {
  it('accepts an AnonymousIdentityToken inside an ExtensionObject', () => {
    expect(() => validateAnonymousToken(makeAnonToken())).not.toThrow()
  })

  it.each([
    ['null', null],
    ['undefined', undefined],
    ['empty', ExtensionObject.newEmpty()],
  ])('interprets a token that is %s as anonymous', (_name, token) => {
    expect(() => validateAnonymousToken(token)).not.toThrow()
  })

  it.each([
    ['of a type that is not offered', makeUserNameToken('username')],
    ['that names the policy of another type', makeUserNameToken('anonymous')],
    ['with an unknown policyId', makeAnonToken('unknown')],
    ['without a policyId', makeAnonToken('')],
    ['that is not a user identity token', ExtensionObject.newBinary(new SignatureData())],
  ])('rejects a token %s with BadIdentityTokenInvalid', (_name, token) => {
    expect(() => validateAnonymousToken(token)).toThrow(
      expect.objectContaining({
        name: 'AuthenticationError',
        statusCode: StatusCode.BadIdentityTokenInvalid,
      }),
    )
  })
})

// ── SessionManager ────────────────────────────────────────────────────────────

describe('SessionManager', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('createSession returns a session with unique IDs and a 32-byte nonce', () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)

    expect(s.sessionId).toBeInstanceOf(NodeId)
    expect(s.authenticationToken).toBeInstanceOf(NodeId)
    expect(s.sessionId.toString()).not.toBe(s.authenticationToken.toString())
    expect(s.serverNonce).toBeInstanceOf(Uint8Array)
    expect(s.serverNonce.length).toBe(32)
    expect(s.isActivated).toBe(false)
  })

  it('createSession produces unique IDs across multiple calls', () => {
    const mgr = new SessionManager(makeConfig())
    const s1 = mgr.createSession(1, 60_000)
    const s2 = mgr.createSession(1, 60_000)

    expect(s1.sessionId.toString()).not.toBe(s2.sessionId.toString())
    expect(s1.authenticationToken.toString()).not.toBe(s2.authenticationToken.toString())
  })

  it('createSession clamps timeout to [min, max] range', () => {
    const cfg = makeConfig({ minSessionTimeoutMs: 10_000, maxSessionTimeoutMs: 60_000 })
    const mgr = new SessionManager(cfg)

    expect(mgr.createSession(1, 1_000).revisedTimeoutMs).toBe(10_000)
    expect(mgr.createSession(1, 999_999).revisedTimeoutMs).toBe(60_000)
    expect(mgr.createSession(1, 30_000).revisedTimeoutMs).toBe(30_000)
  })

  it('createSession throws BadTooManySessions when limit reached', () => {
    const cfg = makeConfig({ maxSessions: 2 })
    const mgr = new SessionManager(cfg)
    mgr.createSession(1, 60_000)
    mgr.createSession(1, 60_000)

    expect(() => mgr.createSession(1, 60_000)).toThrow(SessionError)
    expect(() => mgr.createSession(1, 60_000)).toThrowError(/limit/)
  })

  it('activateSession marks session as activated', async () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)

    const activated = await mgr.activateSession(s.authenticationToken, makeAnonToken(), 1)
    expect(activated.isActivated).toBe(true)
  })

  it('activateSession throws AuthenticationError for non-anonymous token', async () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)

    const badToken = makeUserNameToken('username')

    await expect(mgr.activateSession(s.authenticationToken, badToken, 1)).rejects.toThrow(
      AuthenticationError,
    )
  })

  it('validateSession returns session after activation', async () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)
    await mgr.activateSession(s.authenticationToken, makeAnonToken(), 1)

    const validated = mgr.validateSession(s.authenticationToken)
    expect(validated.sessionId.toString()).toBe(s.sessionId.toString())
  })

  it('validateSession throws BadSessionIdInvalid for unknown token', () => {
    const mgr = new SessionManager(makeConfig())
    expect(() => mgr.validateSession(new NodeId(0, 9999))).toThrow(SessionError)
  })

  it('validateSession throws BadSessionClosed for non-activated session', () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)

    expect(() => mgr.validateSession(s.authenticationToken)).toThrow(SessionError)
  })

  it('closeSession removes the session', async () => {
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)
    await mgr.activateSession(s.authenticationToken, makeAnonToken(), 1)

    mgr.closeSession(s.authenticationToken)

    expect(() => mgr.validateSession(s.authenticationToken)).toThrow(SessionError)
  })

  it('closeSession is idempotent for unknown tokens', () => {
    const mgr = new SessionManager(makeConfig())
    expect(() => mgr.closeSession(new NodeId(0, 9999))).not.toThrow()
  })

  it('touchSession resets the activity timestamp', async () => {
    vi.useFakeTimers()
    const mgr = new SessionManager(makeConfig())
    const s = mgr.createSession(1, 60_000)
    await mgr.activateSession(s.authenticationToken, makeAnonToken(), 1)

    const before = s.lastActivityAt

    vi.advanceTimersByTime(1_000)
    mgr.touchSession(s.authenticationToken)

    expect(s.lastActivityAt.getTime()).toBeGreaterThan(before.getTime())
  })

  it('session is removed after timeout expires', () => {
    vi.useFakeTimers()
    const cfg = makeConfig({ minSessionTimeoutMs: 500, maxSessionTimeoutMs: 500 })
    const mgr = new SessionManager(cfg)
    const s = mgr.createSession(1, 500)

    vi.advanceTimersByTime(600)

    expect(() => mgr.validateSession(s.authenticationToken)).toThrow(SessionError)
  })
})

// ── authenticationToken (OPC 10000-4 §5.7.2, §7.35) ───────────────────────────

describe('authenticationToken', () => {
  const toBase64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64')
  const activatedSession = (mgr: SessionManager) => {
    const session = mgr.createSession(1, 60_000)
    return mgr.activateSession(session.authenticationToken, makeAnonToken(), 1)
  }

  it('is a random ByteString of at least 32 bytes', () => {
    const mgr = new SessionManager(makeConfig({ maxSessions: 50 }))
    const tokens = Array.from({ length: 50 }, () => mgr.createSession(1, 60_000).authenticationToken)

    for (const token of tokens) {
      expect(token.identifierType).toBe(NodeIdType.ByteString)
      expect((token.identifier as Uint8Array).length).toBeGreaterThanOrEqual(32)
    }
    expect(new Set(tokens.map((token) => token.toString())).size).toBe(tokens.length)
    // Every byte varies, so no part of the token is a counter or a constant.
    for (let index = 0; index < 32; index++) {
      const values = new Set(tokens.map((token) => (token.identifier as Uint8Array)[index]))
      expect(values.size).toBeGreaterThan(10)
    }
  })

  it('does not give access to a session with a guessed or slightly different token', async () => {
    const mgr = new SessionManager(makeConfig())
    const { sessionId, authenticationToken } = await activatedSession(mgr)
    const almost = Uint8Array.from(authenticationToken.identifier as Uint8Array)
    almost[31] ^= 1
    const guesses = [
      sessionId,
      ...[1, 2, 3].map((offset) => NodeId.newNumeric(0, (sessionId.identifier as number) + offset)),
      new NodeId(0, almost),
      new NodeId(1, authenticationToken.identifier),
      // The text form of the right identifier, but as a String instead of a ByteString.
      NodeId.newString(0, authenticationToken.toString().replace('ns=0;b=', '')),
    ]

    for (const guess of guesses) {
      expect(() => mgr.validateSession(guess)).toThrow(
        expect.objectContaining({ statusCode: StatusCode.BadSessionIdInvalid }),
      )
    }
    expect(mgr.validateSession(new NodeId(0, authenticationToken.identifier)).sessionId).toBe(
      sessionId,
    )
  })

  it('is never written to the log or to an error message', async () => {
    vi.useFakeTimers()
    const records: LogRecord[] = []
    const loggerFactory = new LoggerFactory({
      defaultLevel: 'TRACE',
      sink: { log: (record) => records.push(record) },
    })
    const config = ConfigurationServer.getSimple('TestServer', 'test', loggerFactory)
    initLoggerProvider(loggerFactory)
    const mgr = new SessionManager(config)
    const service = new SessionService(mgr, config, ['opc.wss://localhost:4840/opcua'])

    const header = (token?: NodeId) => {
      const requestHeader = new RequestHeader()
      requestHeader.authenticationToken = token ?? new NodeId()
      requestHeader.requestHandle = 1
      return requestHeader
    }
    const create = async () => {
      const request = new CreateSessionRequest()
      request.requestHeader = header()
      request.requestedSessionTimeout = 60_000
      return (await service.createSession(request, 1)).authenticationToken
    }
    const errors: string[] = []
    const collectError = (action: () => unknown) => {
      try {
        action()
      } catch (error) {
        errors.push(String(error))
      }
    }

    // One session is closed, the other one is never activated and times out.
    const closed = await create()
    const activate = new ActivateSessionRequest()
    activate.requestHeader = header(closed)
    activate.userIdentityToken = makeAnonToken()
    await service.activateSession(activate, 1)
    collectError(() => mgr.validateSession(closed, 2))
    const close = new CloseSessionRequest()
    close.requestHeader = header(closed)
    service.closeSession(close)
    collectError(() => mgr.validateSession(closed))

    const expired = await create()
    collectError(() => mgr.validateSession(expired))
    vi.advanceTimersByTime(config.maxSessionTimeoutMs)
    collectError(() => mgr.validateSession(expired))

    expect(errors).toHaveLength(4)
    const messages = records.map(({ message }) => message)
    expect(messages.some((message) => message.includes('timed out'))).toBe(true)
    expect(messages.some((message) => message.includes('closed'))).toBe(true)
    // Binary values, e.g. of a NodeId passed as an argument, are compared in their base64 form.
    const output = JSON.stringify([errors, records], (_key, value: unknown) =>
      value instanceof Uint8Array ? toBase64(value) : value,
    )
    for (const token of [closed, expired]) {
      expect(output).not.toContain(toBase64(token.identifier as Uint8Array))
    }
  })
})
