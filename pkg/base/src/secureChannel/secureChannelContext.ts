import { ChannelSecurity } from "../security/channelSecurity";
import { MsgSecurityHeaderAsymmetric } from "./messages/msgSecurityHeaderAsymmetric";
import { SecurityTokens } from "./securityTokens";

/**
 * Chooses the security of a new channel from the security header of the first received
 * OpenSecureChannel request. Only used by servers; clients choose it themselves.
 */
export type SecurityNegotiator = (header: MsgSecurityHeaderAsymmetric) => Promise<ChannelSecurity>

/**
 * Sequence numbers wrap when they reach this threshold (non-ECC legacy profiles).
 * Per OPC UA Part 6, Section 6.7.2.4: numbers must not wrap until they exceed UInt32.MaxValue-1024.
 */
const SEQ_WRAP_THRESHOLD = 0xFFFFFFFF - 1024
/** After wrap-around, sequence numbers restart at 1 (non-ECC legacy profiles). */
const SEQ_WRAP_START = 1

/**
 * Shared mutable state for the OPC UA Secure Conversation layer.
 * Passed to both the chunk reader/writer and the secure channel facade so
 * they all operate on the same channel identity and sequence counters.
 */
export class SecureChannelContext {
  /**
   * Next outgoing sequence number. Starts at 1 for non-ECC legacy profiles
   * per OPC UA Part 6, Section 6.7.2.4.  The value 0 is used only as the
   * LastSequenceNumber sentinel in the OPN request ("no prior sequence").
   */
  sequenceNumber = 1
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
    if (this.sequenceNumber > SEQ_WRAP_THRESHOLD) {
      this.sequenceNumber = SEQ_WRAP_START
    } else {
      this.sequenceNumber++
    }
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
    this.tokens = new SecurityTokens(negotiateSecurity ? 'server' : 'client')
  }
}
