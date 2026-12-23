import { ServiceFault } from "../schema/types";
import {
  MessageSecurityModeEnum,
  SecurityTokenRequestTypeEnum,
} from "../schema/enums";
import {
  OpenSecureChannelRequest,
  OpenSecureChannelResponse,
  RequestHeader,
} from "../schema/types";
import { BinaryReader } from "../codecs/binary/binaryReader";
import { ExtensionObject } from "../types/extensionObject";
import { IOpcType } from "../types/iOpcType";
import { NodeId } from "../types/nodeId";
import { MsgAsymmetric } from "./messages/msgAsymmetric";
import { MsgHeader } from "./messages/msgHeader";
import { MsgSecurityHeaderSymmetric } from "./messages/msgSecurityHeaderSymmetric";
import { MsgSequenceHeader } from "./messages/msgSequenceHeader";
import { MsgSymmetric } from "./messages/msgSymmetric";
import { MsgTypeAbort, MsgTypeFinal, MsgTypeOpenFinal } from "./messages/msgType";
import { ChannelClosedError, PendingRequests } from "./pendingRequests";
import { ServiceError } from "./serviceError";
import { SecureChannelContext } from "./secureChannelContext";
import { getLogger } from "../utils/logger/loggerProvider";
import { MsgBase } from "./messages/msgBase";
import { ISecureChannel } from "./iSecureChannel";
import { ChannelSecurity } from "../security/channelSecurity";
import { StatusCode, StatusCodeToString } from "../types/statusCode";
import { SecureChannelError } from "./secureChannelError";

/**
 * Facade for the OPC UA Secure Conversation layer.
 *
 * Owns the correlation between outgoing requests and incoming responses.
 * Wires together {@link SecureChannelMessageDecoder} (inbound) and the raw
 * WebSocket writer (outbound) so callers only need to interact with this single
 * object.
 *
 * ```ts
 * const context  = new SecureChannelContext(configuration);
 * const facade   = new SecureChannelFacade(context, tcpHandler.readable, wsWritable);
 *
 * await facade.openSecureChannel();
 * const response = await facade.send(readValueRequest);
 *
 * // Unsolicited server messages (e.g. Publish notifications):
 * facade.unsolicited.pipeTo(notificationHandler.writable);
 * ```
 */
/** Fraction of the token lifetime at which a Renew request is proactively sent. */
const TOKEN_RENEW_FRACTION = 0.75

export class SecureChannelFacade implements ISecureChannel {
  private readonly pending = new PendingRequests();
  private readonly logger = getLogger("secureChannel.SecureChannelFacade");
  private readonly writer: WritableStreamDefaultWriter<MsgBase>;
  private readonly reader: ReadableStreamDefaultReader<MsgBase>;
  /** Timer handle for the scheduled token renewal; undefined when no renewal is pending. */
  private renewalTimer: ReturnType<typeof setTimeout> | undefined
  /** Set once `close()` has been called, so a graceful shutdown isn't mistaken for a connection loss. */
  private closed = false
  /** Why the connection was lost; set once no response can arrive any more. */
  private connectionError: Error | undefined

  /**
   * Builds and sends an OpenSecureChannel request.
   * Called for both the initial Issue and subsequent Renew requests.
   *
   * On success the context `channelId` and tokens are updated and a new
   * renewal is scheduled at 75 % of the server-revised token lifetime, per
   * OPC UA Part 4 Section 5.4.1 / Part 6 Section 6.7.3.
   */
  private async sendOpenSecureChannel(requestType: SecurityTokenRequestTypeEnum): Promise<void> {
    const { policy, mode } = this.context.security
    const clientNonce = policy.createNonce()

    const requestHeader = new RequestHeader()
    requestHeader.authenticationToken = NodeId.newTwoByte(0)
    requestHeader.timestamp = new Date()
    requestHeader.requestHandle = 0
    requestHeader.returnDiagnostics = 0
    requestHeader.auditEntryId = ""
    requestHeader.timeoutHint = 0
    requestHeader.additionalHeader = ExtensionObject.newEmpty()

    const request = new OpenSecureChannelRequest()
    request.requestHeader = requestHeader
    request.clientProtocolVersion = 0
    request.requestType = requestType
    request.securityMode = mode
    // Without security the nonce should be null (OPC 10000-6 §6.7.4).
    request.clientNonce = clientNonce.length > 0 ? clientNonce : null
    request.requestedLifetime = 3600000

    const msg = new MsgAsymmetric(
      new MsgHeader(MsgTypeOpenFinal, 0, this.context.channelId),
      await this.context.security.createSecurityHeader(),
      new MsgSequenceHeader(0, this.context.nextRequestId()),
      request,
    )

    const response = await this.pushMessage(msg)
    if (!(response instanceof OpenSecureChannelResponse)) {
      throw new Error("Invalid response type for OpenSecureChannelRequest")
    }
    const serviceResult = response.responseHeader?.serviceResult ?? StatusCode.Good
    if (serviceResult !== StatusCode.Good) {
      throw new SecureChannelError(
        `OpenSecureChannel failed: ${StatusCodeToString(serviceResult)}`,
        serviceResult,
      )
    }
    const serverNonce = response.serverNonce
    if (!policy.isNonceValid(serverNonce)) {
      throw new SecureChannelError(
        "The server returned a nonce of the wrong length.",
        StatusCode.BadNonceInvalid,
      )
    }

    this.context.channelId = response.securityToken.channelId
    this.context.tokens.add({
      tokenId: response.securityToken.tokenId,
      security: await policy.createSymmetricSecurity(
        mode,
        clientNonce,
        serverNonce ?? new Uint8Array(0),
      ),
      lifetimeMs: response.securityToken.revisedLifetime,
    })

    // Schedule the next renewal at 75 % of the server-revised lifetime so the
    // client always holds a valid token.  Cancel any previous timer first.
    this.scheduleRenewal(response.securityToken.revisedLifetime)
  }

  /**
   * Schedules a proactive token renewal at {@link TOKEN_RENEW_FRACTION} of
   * `lifetimeMs`.  Any previously scheduled renewal is cancelled first.
   */
  private scheduleRenewal(lifetimeMs: number): void {
    // close() may be called while the keys of a new token are being derived.
    if (this.closed) return
    if (this.renewalTimer !== undefined) {
      clearTimeout(this.renewalTimer)
    }
    const delayMs = Math.floor(lifetimeMs * TOKEN_RENEW_FRACTION)
    this.logger.debug(
      `Scheduling SecurityToken renewal in ${delayMs} ms (75 % of ${lifetimeMs} ms lifetime).`,
    )
    this.renewalTimer = setTimeout(() => {
      this.renewalTimer = undefined
      this.logger.info("Renewing SecurityToken...")
      this.renewSecurityToken().catch((err: unknown) => {
        this.logger.error("SecurityToken renewal failed:", err)
      })
    }, delayMs)
  }

  /**
   * Sends the initial OpenSecureChannel request and resolves once the server
   * replies.  Updates `context.channelId` and `context.tokens` on success
   * and schedules automatic renewal at 75 % of the token lifetime.
   */
  public openSecureChannel(): Promise<void> {
    this.logger.debug("Sending OpenSecureChannelRequest (Issue)...")
    return this.sendOpenSecureChannel(SecurityTokenRequestTypeEnum.Issue)
  }

  /**
   * Requests a new SecurityToken, and with it new keys, for the open channel. This happens
   * automatically before the token expires; call it to renew earlier, e.g. after a large amount
   * of data has been exchanged (OPC 10000-4 §5.6.2.2, `requestedLifetime`).
   */
  public renewSecurityToken(): Promise<void> {
    return this.sendOpenSecureChannel(SecurityTokenRequestTypeEnum.Renew)
  }

  /**
   * Cancels any pending token renewal timer and releases the stream writer.
   * Call this when the secure channel is no longer needed.
   *
   * A graceful close does not reject any request still awaiting a response —
   * that's not a failure, so nothing is put on the pending queue for it. Any such
   * request is simply abandoned; see the `closed` check in `routeFrames()`.
   */
  public close(): void {
    this.closed = true
    if (this.renewalTimer !== undefined) {
      clearTimeout(this.renewalTimer)
      this.renewalTimer = undefined
    }
    this.writer.releaseLock()
  }

  // ─── ISecureChannel implementation ─────────────────────────────────────────────

  getSecurityPolicy(): string {
    return this.context.security.policy.uri;
  }

  getSecurityMode(): MessageSecurityModeEnum {
    return this.context.security.mode;
  }

  getSecurity(): ChannelSecurity {
    return this.context.security;
  }

  getEndpointUrl(): string {
    return this.context.endpointUrl;
  }

  /**
   * Sends a service request and returns a Promise that resolves with the
   * matched response decoded by {@link SecureChannelReadable}.
   */
  issueServiceRequest(request: IOpcType): Promise<IOpcType> {
    const msg = new MsgSymmetric(
      new MsgHeader(MsgTypeFinal, 0, this.context.channelId),
      // Token and sequence number are assigned by SecureChannelMessageEncoder.
      new MsgSecurityHeaderSymmetric(0),
      new MsgSequenceHeader(0, this.context.nextRequestId()),
      request,
    );

    return this.pushMessage(msg);
  }

  // ─── Private methods ────────────────────────────────────────────────────────────────

  private async routeFrames(): Promise<void> {
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) {
          // If we didn't ask for this (no prior close() call), the transport ended on
          // its own — that still means the connection is gone, so any pending request
          // (in particular a long-poll Publish) must be rejected instead of hanging
          // forever. A `close()`-initiated shutdown is not a failure, so it doesn't
          // reject anything here.
          if (!this.closed) {
            this.handleConnectionLost(new ChannelClosedError("SecureChannel connection closed"));
          }
          break;
        }

        if (!value) {
          this.logger.error("Received empty frame");
        }

        const requestId = value.sequenceHeader.requestId

        if (value.header.msgType === MsgTypeAbort) {
          // MSG+A: body is raw bytes containing StatusCode (UInt32) + Reason (String).
          // Fail only the matching pending request and clear any buffered chunks.
          const reader = new BinaryReader(value.body as Uint8Array)
          const statusCode = reader.readUInt32()
          const reason = reader.readString() as string
          this.context.chunkBuffers.delete(requestId)
          this.pending.fail(requestId, new Error(`Abort 0x${statusCode.toString(16).toUpperCase()}: ${reason}`))
        } else {
          const response = value.body as IOpcType
          if (response instanceof ServiceFault) {
            // A ServiceFault is the server’s error reply for one specific request.
            // Only fail that request — do not tear down all pending requests.
            this.pending.fail(
              requestId,
              new ServiceError(
                `ServiceFault: ${JSON.stringify(response)}`,
                response.responseHeader?.serviceResult,
              ),
            )
          } else {
            this.pending.settle(requestId, response)
          }
        }
      }
    } catch (e) {
      // A read error after an explicit close() is an expected side effect of tearing
      // down the channel, not a failure worth reporting.
      if (this.closed) return
      this.handleConnectionLost(e);
    }
  }

  /**
   * Rejects the requests that wait for a response, and all later ones. If the server sent an Error
   * message, that is the actual reason, however the socket was closed after it.
   */
  private handleConnectionLost(reason: unknown): void {
    this.connectionError ??=
      this.context.remoteError ?? (reason instanceof Error ? reason : new Error(String(reason)));
    this.pending.failAll(this.connectionError);
  }

  private async pushMessage(msg: MsgBase): Promise<IOpcType> {
    if (this.connectionError) {
      throw this.connectionError;
    }
    // Register before writing to avoid a race. Waiting for both at once also handles a response
    // promise that is rejected while the write is still blocked.
    const responsePromise = this.pending.register(msg.sequenceHeader.requestId);
    const [response] = await Promise.all([responsePromise, this.writer.write(msg)]);
    return response;
  }

  // ─── Constructor ────────────────────────────────────────────────────────────────
  constructor(
    private readonly context: SecureChannelContext,
    private readerTransform: TransformStream<MsgBase, MsgBase>,
    private writerTransform: TransformStream<MsgBase, MsgBase>,
  ) {
    this.writer = this.writerTransform.writable.getWriter();
    this.reader = this.readerTransform.readable.getReader();
    void this.routeFrames();
    // A write only reaches the first stage of the pipeline. If a later stage fails, e.g. because the
    // socket is no longer open, the error arrives here, and no response will follow.
    this.writer.closed.catch((error: unknown) => {
      if (!this.closed) {
        this.handleConnectionLost(error);
      }
    });
  }
}
