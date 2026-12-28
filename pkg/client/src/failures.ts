import {
  ChannelClosedError,
  RequestAbandonedError,
  RequestTimeoutError,
  SecureChannelError,
  StatusCode,
} from 'opcjs-base'

/** The Session cannot be used, but activating it again or a new one helps (OPC 10000-4 §7.38.2). */
const SESSION_STATUS_CODES = new Set<number>([
  StatusCode.BadSessionIdInvalid,
  StatusCode.BadSessionClosed,
  StatusCode.BadSessionNotActivated,
])

/** The server is about to end (OPC 10000-4 §7.38.2). */
const SHUTDOWN_STATUS_CODES = new Set<number>([StatusCode.BadServerHalted, StatusCode.BadShutdown])

/**
 * Refusals that may be gone at the next attempt: the server lacks resources, or the SecureChannel
 * is not known any more (OPC 10000-4 §5.7.2.3 and §7.38.2, OPC 10000-6 §7.1.5).
 */
const TEMPORARY_STATUS_CODES = new Set<number>([
  ...SESSION_STATUS_CODES,
  ...SHUTDOWN_STATUS_CODES,
  StatusCode.BadTooManySessions,
  StatusCode.BadTooManyPublishRequests,
  StatusCode.BadServerTooBusy,
  StatusCode.BadTcpServerTooBusy,
  StatusCode.BadTcpNotEnoughResources,
  StatusCode.BadResourceUnavailable,
  StatusCode.BadOutOfMemory,
  StatusCode.BadCommunicationError,
  StatusCode.BadTimeout,
  StatusCode.BadRequestTimeout,
  StatusCode.BadRequestInterrupted,
  StatusCode.BadConnectionClosed,
  StatusCode.BadTcpSecureChannelUnknown,
  StatusCode.BadSecureChannelClosed,
  StatusCode.BadSecureChannelIdInvalid,
  StatusCode.BadSecureChannelTokenUnknown,
])

/** Status code that the server sent, if `error` has one. */
export function getStatusCode(error: unknown): number | undefined {
  const statusCode = (error as { statusCode?: unknown } | undefined)?.statusCode
  return typeof statusCode === 'number' ? statusCode : undefined
}

/** Whether the channel ended, so that a new one is needed. */
export function isChannelLost(error: unknown): error is ChannelClosedError | SecureChannelError {
  return error instanceof ChannelClosedError || error instanceof SecureChannelError
}

/** Whether there is no working connection, as opposed to an answer of the server. */
export function isConnectionLost(error: unknown): boolean {
  return error instanceof RequestTimeoutError || isChannelLost(error)
}

export function isSessionInvalid(error: unknown): boolean {
  return SESSION_STATUS_CODES.has(getStatusCode(error) ?? StatusCode.Good)
}

/** Whether the server rejects requests because it shuts down (OPC 10000-4 §7.38.2). */
export function isServerHalted(error: unknown): boolean {
  return SHUTDOWN_STATUS_CODES.has(getStatusCode(error) ?? StatusCode.Good)
}

/**
 * Whether trying to connect again makes sense without anybody changing something. Everything that is
 * not known to be temporary is final, e.g. a rejected login: repeating that may lock the user out
 * (OPC 10000-4 §5.7.3.1).
 */
export function isTemporary(error: unknown): boolean {
  return (
    error instanceof ChannelClosedError ||
    TEMPORARY_STATUS_CODES.has(getStatusCode(error) ?? StatusCode.Good)
  )
}

/**
 * Whether a request may succeed on a new channel or Session. An answer like `BadUserAccessDenied`
 * would be the same there. After a timeout, the server may still be working on the request.
 */
export function needsNewConnection(error: unknown): boolean {
  return (
    isChannelLost(error) ||
    isSessionInvalid(error) ||
    getStatusCode(error) === StatusCode.BadSecureChannelIdInvalid
  )
}

/**
 * Whether the server may have executed the request that failed with `error`. When a Session ends, all
 * its outstanding requests are answered with `BadSessionClosed`, however far the server got with
 * them (OPC 10000-4 §5.7.2.1).
 */
export function isOutcomeUnknown(error: unknown): boolean {
  return (
    error instanceof RequestAbandonedError || getStatusCode(error) === StatusCode.BadSessionClosed
  )
}

/** The error to reject a request with that must not be repeated, because of `cause`. */
export function toUnknownOutcome(cause: Error): RequestAbandonedError {
  if (cause instanceof RequestAbandonedError) return cause
  return new RequestAbandonedError(
    `The outcome of the request is unknown, the server may have executed it: ${cause.message}`,
    { cause },
  )
}
