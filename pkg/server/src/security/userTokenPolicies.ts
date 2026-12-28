import {
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_NONE_URI,
  UserTokenPolicy,
  UserTokenTypeEnum,
} from 'opcjs-base'
import type { ApplicationIdentity, ICertificateStore } from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { ANONYMOUS_POLICY_ID } from './anonymousAuthenticator.js'

/**
 * SecurityPolicy that protects passwords on channels without security. Only policies that encrypt
 * with RSA are allowed there (OPC UA Part 4 §7.41), and clients support this one most widely.
 */
const PASSWORD_POLICY_WITHOUT_SECURITY = SECURITY_POLICY_BASIC256SHA256_URI

function makeTokenPolicy(
  policyId: string,
  tokenType: UserTokenTypeEnum,
  securityPolicyUri: string | null,
): UserTokenPolicy {
  const tokenPolicy = new UserTokenPolicy()
  tokenPolicy.policyId = policyId
  tokenPolicy.tokenType = tokenType
  tokenPolicy.issuedTokenType = null
  tokenPolicy.issuerEndpointUrl = null
  tokenPolicy.securityPolicyUri = securityPolicyUri
  return tokenPolicy
}

/** The policy that protects passwords, or `undefined` if there is no allowed way to send them. */
function getPasswordPolicyUri(
  config: ConfigurationServer,
  channel: { policyUri: string; mode: MessageSecurityModeEnum },
  hasRsaIdentity: boolean,
): string | undefined {
  // Passwords are encrypted on every channel, even if it is encrypted itself: its keys might be
  // compromised (Table 189, note c), and a channel that only signs shows everything.
  if (channel.mode !== MessageSecurityModeEnum.None) return channel.policyUri
  if (hasRsaIdentity) return PASSWORD_POLICY_WITHOUT_SECURITY
  return config.allowUnencryptedPasswords ? SECURITY_POLICY_NONE_URI : undefined
}

/**
 * Describes how users can log in on a kind of channel (OPC UA Part 4 §7.41).
 *
 * @param hasRsaIdentity - Whether {@link loadPasswordIdentity} found a certificate.
 */
export function makeUserTokenPolicies(
  config: ConfigurationServer,
  channel: { policyUri: string; mode: MessageSecurityModeEnum },
  hasRsaIdentity: boolean,
): UserTokenPolicy[] {
  const policies: UserTokenPolicy[] = []
  if (config.allowAnonymous) {
    policies.push(makeTokenPolicy(ANONYMOUS_POLICY_ID, UserTokenTypeEnum.Anonymous, null))
  }
  const passwordPolicyUri = config.authenticateUser
    ? getPasswordPolicyUri(config, channel, hasRsaIdentity)
    : undefined
  if (passwordPolicyUri !== undefined) {
    // The id has to be unique among all endpoints.
    const policyId = `username_${passwordPolicyUri.split('#')[1]}`
    policies.push(makeTokenPolicy(policyId, UserTokenTypeEnum.UserName, passwordPolicyUri))
  }
  return policies
}

/**
 * Loads the certificate that passwords are encrypted for on a channel without security.
 *
 * @returns `undefined` if there is none, or if no passwords are accepted.
 */
export async function loadPasswordIdentity(
  config: Pick<ConfigurationServer, 'authenticateUser'>,
  store: ICertificateStore | undefined,
): Promise<ApplicationIdentity | undefined> {
  const identity =
    config.authenticateUser && store ? await loadApplicationIdentity(store, 'rsa') : undefined
  return identity?.decryptionKey ? identity : undefined
}
