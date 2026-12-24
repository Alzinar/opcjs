import { getThumbprint, splitCertificateChain } from '../certificates/certificateCrypto.js'
import type { ChunkProtection } from '../cryption/chunkProtection.js'
import { ChunkSecurity } from '../cryption/chunkSecurity.js'
import { HandshakeSecurity } from '../cryption/handshakeSecurity.js'
import { MessageSecurityModeEnum } from '../schema/enums.js'
import { MsgSecurityHeaderAsymmetric } from '../secureChannel/messages/msgSecurityHeaderAsymmetric.js'
import { SecureChannelError } from '../secureChannel/secureChannelError.js'
import { StatusCode } from '../types/statusCode.js'
import { areBytesEqual } from '../utils/bytes.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import type { SecurityPolicy } from './securityPolicy.js'
import { securityPolicyNone } from './securityPolicyNone.js'

/** Certificates used by both ends of a secured channel. */
export type ChannelCertificates = {
  local: ApplicationIdentity
  /** DER-encoded certificate of the peer, without issuer certificates. */
  remoteCertificate: Uint8Array
}

/**
 * Everything the two ends of a SecureChannel agreed on: SecurityPolicy, SecurityMode and the
 * certificates. It stays the same for the lifetime of the channel. As it also remembers the
 * ChannelThumbprint, every secured channel needs its own instance.
 */
export class ChannelSecurity {
  /** Security of an unsecured channel. */
  static readonly none = new ChannelSecurity(securityPolicyNone, MessageSecurityModeEnum.None)

  private asymmetricSecurity?: Promise<ChunkProtection>

  /** Security of the OpenSecureChannel messages. */
  getAsymmetricSecurity(): Promise<ChunkProtection> {
    this.asymmetricSecurity ??= this.certificates
      ? this.policy.createAsymmetricSecurity(
          this.certificates.local,
          this.certificates.remoteCertificate,
        )
      : Promise.resolve(ChunkSecurity.none)
    return this.asymmetricSecurity
  }

  /**
   * Returns the unique identifier of the channel, which results from its first OpenSecureChannel
   * exchange (OPC 10000-6 §6.7.5).
   *
   * @throws If the policy has no SecureChannelEnhancements, or the channel is not open yet.
   */
  async getChannelThumbprint(): Promise<Uint8Array> {
    const security = await this.getAsymmetricSecurity()
    const thumbprint =
      security instanceof HandshakeSecurity ? security.channelThumbprint : undefined
    if (!thumbprint) {
      throw new Error('The SecureChannel has no ChannelThumbprint.')
    }
    return thumbprint
  }

  /** Creates the security header of outgoing OpenSecureChannel messages (OPC 10000-6 §6.7.2.3). */
  async createSecurityHeader(): Promise<MsgSecurityHeaderAsymmetric> {
    if (!this.certificates) {
      return new MsgSecurityHeaderAsymmetric(this.policy.uri)
    }
    return new MsgSecurityHeaderAsymmetric(
      this.policy.uri,
      this.certificates.local.certificate,
      await getThumbprint(this.certificates.remoteCertificate),
    )
  }

  /**
   * Checks that a received OpenSecureChannel message uses the SecurityPolicy and certificates of
   * this channel (OPC 10000-6 §6.7.4 and §6.7.7).
   *
   * @throws {SecureChannelError} If it does not.
   */
  async verifySecurityHeader(header: MsgSecurityHeaderAsymmetric): Promise<void> {
    if (header.securityPolicyUri !== this.policy.uri) {
      throw new SecureChannelError(
        'The SecurityPolicy differs from the one of the SecureChannel.',
        StatusCode.BadSecurityPolicyRejected,
      )
    }
    if (!this.certificates) {
      return
    }
    await verifyReceiverThumbprint(header, this.certificates.local)
    if (!areBytesEqual(getSenderCertificate(header), this.certificates.remoteCertificate)) {
      throw new SecureChannelError(
        'The SenderCertificate differs from the one of the SecureChannel.',
        StatusCode.BadSecurityChecksFailed,
      )
    }
  }

  /** Returns the same security with another SecurityMode. */
  withMode(mode: MessageSecurityModeEnum): ChannelSecurity {
    const security = new ChannelSecurity(this.policy, mode, this.certificates)
    security.asymmetricSecurity = this.asymmetricSecurity
    return security
  }

  constructor(
    readonly policy: SecurityPolicy,
    readonly mode: MessageSecurityModeEnum,
    /** Absent for SecurityPolicy None. */
    readonly certificates?: ChannelCertificates,
  ) {}
}

/**
 * Returns the leaf certificate of the sender.
 *
 * @throws {SecureChannelError} If it is missing or malformed.
 */
export function getSenderCertificate(header: MsgSecurityHeaderAsymmetric): Uint8Array {
  try {
    return splitCertificateChain(header.senderCertificate ?? new Uint8Array(0))[0]
  } catch {
    throw new SecureChannelError(
      'The SenderCertificate is missing or malformed.',
      StatusCode.BadSecurityChecksFailed,
    )
  }
}

/**
 * Checks that a message was encrypted for the certificate of `local`.
 *
 * @throws {SecureChannelError} If it was not.
 */
export async function verifyReceiverThumbprint(
  header: MsgSecurityHeaderAsymmetric,
  local: ApplicationIdentity,
): Promise<void> {
  const thumbprint = await getThumbprint(local.certificate)
  if (!areBytesEqual(header.receiverCertificateThumbprint ?? new Uint8Array(0), thumbprint)) {
    throw new SecureChannelError(
      'The ReceiverCertificateThumbprint is not the one of this application.',
      StatusCode.BadCertificateInvalid,
    )
  }
}
