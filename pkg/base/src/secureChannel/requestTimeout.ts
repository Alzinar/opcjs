import { StatusCode } from '../types/statusCode.js'

/** How long a client waits for the response to a request by default, in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 60_000

/** Largest value of `RequestHeader.timeoutHint`, which is a UInt32. */
const MAX_TIMEOUT_HINT_MS = 0xffffffff

/** Longest delay of a timer, about 25 days. Timers with a longer delay would expire at once. */
export const MAX_TIMER_DELAY_MS = 0x7fffffff

/**
 * Raised when the server does not answer in time.
 *
 * It is unknown whether the server has processed the request. Do not repeat it if processing it
 * twice does harm, e.g. when writing a value or calling a method.
 */
export class RequestTimeoutError extends Error {
  /** Timeout while processing a request, as detected by the Communication Stack (OPC 10000-6 §7.1.5). */
  readonly statusCode: number = StatusCode.BadRequestTimeout

  constructor(message: string) {
    super(message)
    this.name = 'RequestTimeoutError'
  }
}

/**
 * Checks a timeout that is sent as `RequestHeader.timeoutHint` (OPC 10000-4 §7.32).
 *
 * @throws {RangeError} If `timeoutMs` is no UInt32.
 */
export function assertValidRequestTimeout(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > MAX_TIMEOUT_HINT_MS) {
    throw new RangeError(`The request timeout must be an integer from 0 to ${MAX_TIMEOUT_HINT_MS} ms`)
  }
}
