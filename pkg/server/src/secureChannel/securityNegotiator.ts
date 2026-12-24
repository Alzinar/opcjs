import {
  CertificatePolicyError,
  ChannelSecurity,
  findSecurityPolicy,
  getLogger,
  getSenderCertificate,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  SECURITY_POLICY_NONE_URI,
  SecureChannelError,
  StatusCode,
  verifyReceiverThumbprint,
} from 'opcjs-base'
import type { SecurityNegotiator } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'

/**
 * Creates the function that chooses the security of a new channel from the first
 * OpenSecureChannel request, in the order required by OPC UA Part 6 §6.7.7.
 *
 * The client certificate has to be trusted by the certificate store of the server. Failures are
 * reported as `BadSecurityChecksFailed`; the reason is only logged (OPC UA Part 4 §6.1.3).
 */
export function createSecurityNegotiator(config: ConfigurationServer): SecurityNegotiator {
  const logger = getLogger('secureChannel.SecurityNegotiator')

  return async (header) => {
    // OPC UA allows an empty URI when no security is used.
    if (!header.securityPolicyUri || header.securityPolicyUri === SECURITY_POLICY_NONE_URI) {
      return ChannelSecurity.none
    }

    const policy = findSecurityPolicy(header.securityPolicyUri)
    const store = config.certificateStore
    const local =
      policy && store ? await loadApplicationIdentity(store, policy.certificateKeyType) : undefined
    if (!policy || !store || !local || !policy.isIdentityUsable(local)) {
      throw new SecureChannelError(
        'The SecurityPolicy is not supported.',
        StatusCode.BadSecurityPolicyRejected,
      )
    }

    await verifyReceiverThumbprint(header, local)
    const remoteCertificate = getSenderCertificate(header)
    try {
      policy.checkCertificate(remoteCertificate)
    } catch (error) {
      const reason =
        error instanceof CertificatePolicyError ? error.message : 'The certificate is malformed.'
      throw rejectCertificate(reason)
    }
    const result = await store.validate(remoteCertificate)
    if (result.status !== 'trusted') {
      throw rejectCertificate(result.reason ?? 'not trusted')
    }

    // The client states the mode in the encrypted body of the request, so it is not known yet.
    return new ChannelSecurity(policy, MessageSecurityModeEnum.SignAndEncrypt, {
      local,
      remoteCertificate,
    })
  }

  function rejectCertificate(reason: string): SecureChannelError {
    logger.warn(`Client certificate rejected: ${reason}`)
    return new SecureChannelError(
      'The client certificate was rejected.',
      StatusCode.BadSecurityChecksFailed,
    )
  }
}
