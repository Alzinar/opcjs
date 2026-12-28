import {
  ApplicationDescription,
  ApplicationTypeEnum,
  CERTIFICATE_KEY_TYPES,
  EndpointDescription,
  getLogger,
  loadApplicationIdentity,
  LocalizedText,
  MessageSecurityModeEnum,
  SECURITY_POLICIES,
  SECURITY_POLICY_NONE_URI,
} from 'opcjs-base'
import type {
  ApplicationIdentity,
  CertificateKeyType,
  ICertificateStore,
  SecurityPolicy,
} from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { loadPasswordIdentity, makeUserTokenPolicies } from '../security/userTokenPolicies.js'
import { TRANSPORT_PROFILE_TCP, TRANSPORT_PROFILE_WS } from './constants.js'

/** Describes this server (OPC UA Part 4 §7.2). */
export function makeApplicationDescription(
  config: ConfigurationServer,
  endpointUrls: readonly string[],
): ApplicationDescription {
  const desc = new ApplicationDescription()
  desc.applicationUri = config.applicationUri
  desc.productUri = config.applicationUri
  desc.applicationName = new LocalizedText('en', config.productName)
  desc.applicationType = ApplicationTypeEnum.Server
  desc.gatewayServerUri = null
  desc.discoveryProfileUri = null
  desc.discoveryUrls = [...endpointUrls]
  return desc
}

/** A SecurityPolicy and the certificate this server uses with it. */
type SecuredPolicy = { policy: SecurityPolicy; identity: ApplicationIdentity }

/** Modes of endpoints with security. */
const SECURED_MODES = [MessageSecurityModeEnum.Sign, MessageSecurityModeEnum.SignAndEncrypt]

/**
 * Added to the level of SignAndEncrypt endpoints. More than the level of any policy, so that
 * encryption always ranks above signatures only.
 */
const ENCRYPTION_SECURITY_LEVEL = 100

/** Loads a certificate. One that cannot be read must not make the other endpoints unavailable. */
async function tryLoadIdentity(
  store: ICertificateStore,
  keyType: CertificateKeyType,
): Promise<ApplicationIdentity | undefined> {
  try {
    return await loadApplicationIdentity(store, keyType)
  } catch (error) {
    getLogger('services.EndpointDescriptions').error(
      `The own certificate of the type '${keyType}' cannot be used:`,
      error,
    )
    return undefined
  }
}

/**
 * Finds the SecurityPolicies that the certificates in the store allow. Every kind of key needs its
 * own certificate (OPC UA Part 6 §6.8.1).
 */
async function findSecuredPolicies(store: ICertificateStore): Promise<SecuredPolicy[]> {
  const identities = await Promise.all(
    CERTIFICATE_KEY_TYPES.map((keyType) => tryLoadIdentity(store, keyType)),
  )
  return SECURITY_POLICIES.flatMap((policy) => {
    const identity = identities.find((candidate) => candidate && policy.isIdentityUsable(candidate))
    return policy.certificateKeyType && identity ? [{ policy, identity }] : []
  })
}

/** Without a certificate that can be read, the endpoint without security only loses the user names. */
async function tryLoadPasswordIdentity(
  config: ConfigurationServer,
): Promise<ApplicationIdentity | undefined> {
  try {
    return await loadPasswordIdentity(config, config.certificateStore)
  } catch {
    // Already logged by tryLoadIdentity.
    return undefined
  }
}

/**
 * Describes every endpoint of this server (OPC UA Part 4 §7.14). GetEndpoints and CreateSession
 * have to return the same list, as clients compare them to detect manipulated discovery responses.
 *
 * @param endpointUrls - One URL per transport; each has endpoints for all SecurityPolicies
 */
export async function makeEndpointDescriptions(
  config: ConfigurationServer,
  endpointUrls: readonly string[],
): Promise<EndpointDescription[]> {
  const passwordIdentity = await tryLoadPasswordIdentity(config)
  const server = makeApplicationDescription(config, endpointUrls)
  const makeEndpoint = (
    endpointUrl: string,
    securityPolicyUri: string,
    securityMode: MessageSecurityModeEnum,
    securityLevel: number,
    serverCertificate: Uint8Array | null,
  ): EndpointDescription => {
    const endpoint = new EndpointDescription()
    endpoint.endpointUrl = endpointUrl
    endpoint.server = server
    endpoint.serverCertificate = serverCertificate
    endpoint.securityMode = securityMode
    endpoint.securityPolicyUri = securityPolicyUri
    endpoint.userIdentityTokens = makeUserTokenPolicies(
      config,
      { policyUri: securityPolicyUri, mode: securityMode },
      passwordIdentity !== undefined,
    )
    endpoint.transportProfileUri = endpointUrl.startsWith('opc.tcp:') ? TRANSPORT_PROFILE_TCP : TRANSPORT_PROFILE_WS
    endpoint.securityLevel = securityLevel
    return endpoint
  }

  const policies = config.certificateStore ? await findSecuredPolicies(config.certificateStore) : []
  const endpoints = endpointUrls.flatMap((endpointUrl) => [
    ...(config.allowSecurityPolicyNone
      ? [
          makeEndpoint(
            endpointUrl,
            SECURITY_POLICY_NONE_URI,
            MessageSecurityModeEnum.None,
            0,
            // Clients encrypt passwords for this certificate.
            passwordIdentity?.certificate ?? null,
          ),
        ]
      : []),
    ...policies.flatMap(({ policy, identity }) =>
      SECURED_MODES.map((mode) => {
        const isEncrypted = mode === MessageSecurityModeEnum.SignAndEncrypt
        const level = policy.securityLevel + (isEncrypted ? ENCRYPTION_SECURITY_LEVEL : 0)
        return makeEndpoint(endpointUrl, policy.uri, mode, level, identity.certificate)
      }),
    ),
  ])
  // Nobody could log in on an endpoint without any UserTokenPolicy.
  return endpoints.filter(({ userIdentityTokens }) => userIdentityTokens.length > 0)
}
