import type { StatusCode, Variant } from 'opcjs-base'

/** Bits of a StatusCode that hold its severity; all are 0 if it is Good (OPC UA Part 4 §7.38). */
const SEVERITY_BITS = 0xc000_0000

/** Details that a {@link MethodError} can carry. */
export type MethodErrorDetails = {
  /**
   * One StatusCode per input argument, e.g. `Bad_OutOfRange`. Only sent to the client together with
   * `Bad_InvalidArgument`.
   */
  readonly inputArgumentResults?: readonly StatusCode[]
  /** All output arguments, with more information about the failure. Only sent with an Uncertain StatusCode. */
  readonly outputArguments?: readonly Variant[]
  /**
   * Explanation in English for clients that ask for diagnostics with `returnDiagnostics`. It must not
   * contain anything about security.
   */
  readonly clientMessage?: string
}

/**
 * Thrown by a `MethodHandler` to answer the call with a certain StatusCode.
 *
 * The message is only logged by the server; the client gets the StatusCode, and the `clientMessage` of the
 * details if it asks for it.
 *
 * @see OPC UA Part 4 §5.12.2.4
 */
export class MethodError extends Error {
  constructor(
    message: string,
    public readonly statusCode: StatusCode,
    public readonly details: MethodErrorDetails = {},
  ) {
    super(message)
    this.name = 'MethodError'
    if ((statusCode & SEVERITY_BITS) === 0) {
      throw new RangeError('A MethodError needs a Bad or Uncertain StatusCode')
    }
  }
}
