import {
  ApplicationDescription,
  ApplicationTypeEnum,
  EndpointDescription,
  findSecurityPolicy,
  loadApplicationIdentity,
  LocalizedText,
  MessageSecurityModeEnum,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_NONE_URI,
  UserTokenPolicy,
  UserTokenTypeEnum,
} from 'opcjs-base'

import type { ConfigurationServer } from '../configuration/configurationServer.js'
import { ANONYMOUS_POLICY_ID } from '../security/anonymousAuthenticator.js'
import { TRANSPORT_PROFILE_WS } from './constants.js'

/** Describes this server (OPC UA Part 4 §7.2). */
export function makeApplicationDescription(
  config: ConfigurationServer,
  endpointUrl: string,
): ApplicationDescription {
  const desc = new ApplicationDescription()
  desc.applicationUri = config.applicationUri
  desc.productUri = config.applicationUri
  desc.applicationName = new LocalizedText('en', config.productName)
  desc.applicationType = ApplicationTypeEnum.Server
  desc.gatewayServerUri = null
  desc.discoveryProfileUri = null
  desc.discoveryUrls = [endpointUrl]
  return desc
}

/**
 * Describes every endpoint of this server (OPC UA Part 4 §7.14). GetEndpoints and CreateSession
 * have to return the same list, as clients compare them to detect manipulated discovery responses.
 */
export async function makeEndpointDescriptions(
  config: ConfigurationServer,
  endpointUrl: string,
): Promise<EndpointDescription[]> {
  const identity = config.certificateStore
    ? await loadApplicationIdentity(config.certificateStore)
    : undefined

  const makeEndpoint = (
    securityPolicyUri: string,
    securityMode: MessageSecurityModeEnum,
  ): EndpointDescription => {
    const isSecured = securityMode !== MessageSecurityModeEnum.None
    const anonymousPolicy = new UserTokenPolicy()
    anonymousPolicy.policyId = ANONYMOUS_POLICY_ID
    anonymousPolicy.tokenType = UserTokenTypeEnum.Anonymous
    anonymousPolicy.issuedTokenType = null
    anonymousPolicy.issuerEndpointUrl = null
    anonymousPolicy.securityPolicyUri = null

    const endpoint = new EndpointDescription()
    endpoint.endpointUrl = endpointUrl
    endpoint.server = makeApplicationDescription(config, endpointUrl)
    endpoint.serverCertificate = isSecured ? (identity?.certificate ?? null) : null
    endpoint.securityMode = securityMode
    endpoint.securityPolicyUri = securityPolicyUri
    endpoint.userIdentityTokens = [anonymousPolicy]
    endpoint.transportProfileUri = TRANSPORT_PROFILE_WS
    // Encryption ranks above the policy strength, so SignAndEncrypt always beats Sign.
    const policyLevel = findSecurityPolicy(securityPolicyUri)?.securityLevel ?? 0
    endpoint.securityLevel =
      securityMode === MessageSecurityModeEnum.SignAndEncrypt ? policyLevel + 100 : policyLevel
    return endpoint
  }

  const endpoints: EndpointDescription[] = []
  if (config.allowSecurityPolicyNone) {
    endpoints.push(makeEndpoint(SECURITY_POLICY_NONE_URI, MessageSecurityModeEnum.None))
  }
  if (identity) {
    endpoints.push(
      makeEndpoint(SECURITY_POLICY_BASIC256SHA256_URI, MessageSecurityModeEnum.Sign),
      makeEndpoint(SECURITY_POLICY_BASIC256SHA256_URI, MessageSecurityModeEnum.SignAndEncrypt),
    )
  }
  return endpoints
}
