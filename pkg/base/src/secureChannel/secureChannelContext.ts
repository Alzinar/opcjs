import { ChannelSecurity } from "../security/channelSecurity";
import { MsgSecurityHeaderAsymmetric } from "./messages/msgSecurityHeaderAsymmetric";
import { SecurityTokens } from "./securityTokens";
import { getSequenceNumberRules } from "./sequenceNumbers";

/**
 * Chooses the security of a new channel from the security header of the first received
 * OpenSecureChannel request. Only used by servers; clients choose it themselves.
 */
export type SecurityNegotiator = (header: MsgSecurityHeaderAsymmetric) => Promise<ChannelSecurity>

/**
 * Shared mutable state for the OPC UA Secure Conversation layer.
 * Passed to both the chunk reader/writer and the secure channel facade so
 * they all operate on the same channel identity and sequence counters.
 */
export class SecureChannelContext {
  /** Next outgoing sequence number. The first one depends on the SecurityPolicy. */
  sequenceNumber: number
  /** Next outgoing request ID. The value 0 is reserved and must be skipped. */
  requestId = 1
  /** Identifier assigned by the server; 0 until the channel is open. */
  channelId = 0
  maxSendBufferSize = 0x7FFFFFFF
  maxRecvBufferSize = 0x7FFFFFFF
  /** Pending chunk bodies keyed by requestId, for reassembling multi-chunk messages. */
  chunkBuffers = new Map<number, Uint8Array[]>()
  /** Last remote sequence number seen; undefined before the first received message. */
  lastRemoteSequenceNumber: number | undefined = undefined

  /** Tokens securing all messages except OpenSecureChannel. */
  readonly tokens: SecurityTokens

  /**
   * Error message received from the peer (OPC 10000-6 §7.1.2.5). It explains why the peer is
   * about to close the connection.
   */
  remoteError: Error | undefined = undefined

  /**
   * Called when a received message is rejected, before the channel is closed. A server uses it
   * to send an Error message (OPC 10000-6 §6.7.7).
   */
  onReceiveError?: (error: unknown) => void

  /**
   * Checks the security header of a received OpenSecureChannel message, after choosing the
   * security of the channel if this is the first message a server receives.
   */
  async acceptSecurityHeader(header: MsgSecurityHeaderAsymmetric): Promise<void> {
    if (this.negotiateSecurity && !this.isNegotiated) {
      this.security = await this.negotiateSecurity(header)
      this.sequenceNumber = getSequenceNumberRules(this.security.policy).first
      this.isNegotiated = true
      return
    }
    await this.security.verifySecurityHeader(header)
  }

  /**
   * Returns the current outgoing sequence number then advances it with
   * UInt32 wrap-around per OPC UA Part 6, Section 6.7.2.4. Call it once per
   * chunk, in the order in which the chunks are sent.
   */
  nextSequenceNumber(): number {
    const seq = this.sequenceNumber
    this.sequenceNumber = getSequenceNumberRules(this.security.policy).getNext(seq)
    return seq
  }

  /** Returns the next outgoing request ID, skipping the reserved value 0 on wrap-around. */
  nextRequestId(): number {
    const requestId = this.requestId
    this.requestId = requestId >= 0xFFFFFFFF ? 1 : requestId + 1
    return requestId
  }

  private isNegotiated = false

  /**
   * @param endpointUrl - URL of the endpoint the channel belongs to.
   * @param security - Security chosen by a client. Default: SecurityPolicy None.
   * @param negotiateSecurity - Makes this the server end of a channel.
   */
  constructor(
    public readonly endpointUrl: string,
    public security: ChannelSecurity = ChannelSecurity.none,
    private readonly negotiateSecurity?: SecurityNegotiator,
  ) {
    this.sequenceNumber = getSequenceNumberRules(security.policy).first
    this.tokens = new SecurityTokens(negotiateSecurity ? 'server' : 'client')
  }
}
