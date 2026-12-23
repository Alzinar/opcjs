import { IOpcType } from "../types/iOpcType";
import { MAX_TIMER_DELAY_MS, RequestTimeoutError } from "./requestTimeout";

type Resolver = {
  resolve: (response: IOpcType) => void;
  reject:  (error: Error) => void;
  /** Ends the request if no response arrives in time. */
  timer?: ReturnType<typeof setTimeout>;
};

/**
 * Rejection reason of all requests on a channel that is gone, whether they were waiting for a
 * response or are sent later. Lets callers tell "a new channel is needed" apart from the failure of
 * a single request (`ServiceFault`, `Abort`, timeout).
 *
 * The `cause` is the error that ended the connection, if there was one, e.g. of the socket or because
 * of a message that could not be decoded. If the server announced the reason with an Error message,
 * requests fail with a `SecureChannelError` instead (OPC 10000-6 §7.1.5).
 */
export class ChannelClosedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChannelClosedError";
  }
}

/**
 * The outcome of a request is unknown: it was sent, but the channel was closed before the response
 * arrived. The server may have executed it, so it is up to the caller whether repeating it does no
 * harm. The `cause` is the error that ended the connection, unless the client closed it itself.
 */
export class RequestAbandonedError extends ChannelClosedError {
  constructor(
    message = "The client closed the SecureChannel before the response arrived, so the server may have executed the request",
    options?: ErrorOptions,
  ) {
    super(message, options);
    this.name = "RequestAbandonedError";
  }
}

/**
 * Correlates outgoing OPC UA service requests with their incoming responses.
 *
 * {@link SecureChannelWritable} registers a pending entry (keyed by `requestId`)
 * before sending each message.  {@link SecureChannelReadable} calls
 * {@link settle} when the matching response arrives.
 *
 * Responses with no registered requestId are unsolicited (e.g. Publish
 * notifications) and should be forwarded to the readable side instead.
 */
export class PendingRequests {
  private readonly map = new Map<number, Resolver>();

  /**
   * Registers a pending request and returns a Promise that resolves once the
   * matching response is delivered via {@link settle}.
   *
   * After a timeout the entry is gone, so a late response is ignored like any other unsolicited one.
   *
   * @param timeoutMs - Time to wait for the response. 0 means no limit.
   */
  register(requestId: number, timeoutMs = 0): Promise<IOpcType> {
    return new Promise<IOpcType>((resolve, reject) => {
      const resolver: Resolver = { resolve, reject };
      if (timeoutMs > 0) {
        resolver.timer = setTimeout(
          () => this.fail(requestId, new RequestTimeoutError(`No response within ${timeoutMs} ms`)),
          Math.min(timeoutMs, MAX_TIMER_DELAY_MS),
        );
      }
      this.map.set(requestId, resolver);
    });
  }

  /**
   * Resolves the pending promise for `requestId`.
   * @returns `true` if a matching entry was found and settled, `false` otherwise.
   */
  settle(requestId: number, response: IOpcType): boolean {
    const resolver = this.remove(requestId);
    if (!resolver) return false;
    resolver.resolve(response);
    return true;
  }

  /**
   * Rejects the pending promise for `requestId` (e.g. on ServiceFault).
   * @returns `true` if a matching entry was found and rejected, `false` otherwise.
   */
  fail(requestId: number, error: Error): boolean {
    const resolver = this.remove(requestId);
    if (!resolver) return false;
    resolver.reject(error);
    return true;
  }

  /** Rejects all outstanding pending requests, e.g. on channel close. */
  failAll(error: Error): void {
    for (const requestId of [...this.map.keys()]) {
      this.fail(requestId, error);
    }
  }

  private remove(requestId: number): Resolver | undefined {
    const resolver = this.map.get(requestId);
    clearTimeout(resolver?.timer);
    this.map.delete(requestId);
    return resolver;
  }
}
