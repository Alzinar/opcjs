import {
  certificateMatchesHostName,
  ChannelSecurity,
  createApplicationIdentity,
  findSecurityPolicy,
  getLogger,
  loadApplicationIdentity,
  MessageSecurityModeEnum,
  parseCertificate,
  SECURITY_POLICY_NONE_URI,
  splitCertificateChain,
} from 'opcjs-base'
import type { ApplicationIdentity, EndpointDescription, ICertificateStore } from 'opcjs-base'

import type { SecurityConfiguration } from './securityConfiguration.js'
import { validateServerCertificate } from './serverCertificateValidation.js'

/** Whether the configuration rules out an unsecured channel. */
export function isSecurityRequired(configuration: SecurityConfiguration | undefined): boolean {
  const mode = configuration?.messageSecurityMode
  return (
    configuration?.allowSecurityPolicyNone === false ||
    mode === MessageSecurityModeEnum.Sign ||
    mode === MessageSecurityModeEnum.SignAndEncrypt
  )
}

/** Whether an endpoint uses neither signatures nor encryption. */
export function isUnsecured(endpoint: EndpointDescription): boolean {
  return !endpoint.securityPolicyUri || endpoint.securityPolicyUri === SECURITY_POLICY_NONE_URI
}

/**
 * Selects the most secure endpoint that this client supports: SignAndEncrypt before Sign, then
 * by the security level the server assigned.
 *
 * @param endpointUrl - URL the client uses; only endpoints with the same protocol are considered.
 * @throws If the server offers no suitable endpoint.
 */
export function selectSecuredEndpoint(
  endpoints: EndpointDescription[],
  endpointUrl: string,
  requiredMode: MessageSecurityModeEnum | undefined,
): EndpointDescription {
  const protocol = getTransportProtocol(endpointUrl)
  const [best] = endpoints
    .filter(
      (endpoint) =>
        !isUnsecured(endpoint) &&
        findSecurityPolicy(endpoint.securityPolicyUri) !== undefined &&
        (requiredMode === undefined || endpoint.securityMode === requiredMode) &&
        getTransportProtocol(endpoint.endpointUrl ?? '') === protocol,
    )
    // SignAndEncrypt has the highest value of the enumeration.
    .sort((a, b) => b.securityMode - a.securityMode || b.securityLevel - a.securityLevel)
  if (!best) {
    throw new Error(
      'Connection refused: the server offers no endpoint that meets the client security ' +
        'configuration.',
    )
  }
  return best
}

/** Protocol without the optional "opc." prefix, which servers use inconsistently. */
function getTransportProtocol(url: string): string {
  return url.slice(0, url.indexOf(':')).replace(/^opc\./, '')
}

/**
 * Prepares the security of a channel to `endpoint`. The server certificate is validated here,
 * because a client must not communicate with a server it does not trust (OPC 10000-4 §6.1.3).
 *
 * @throws If the policy is not supported, the server certificate is not acceptable, or this
 *   client has no certificate with private key.
 */
export async function createChannelSecurity(
  endpoint: EndpointDescription,
  endpointUrl: string,
  configuration: SecurityConfiguration | undefined,
  store: ICertificateStore,
): Promise<ChannelSecurity> {
  if (isUnsecured(endpoint)) {
    return ChannelSecurity.none
  }
  const policy = findSecurityPolicy(endpoint.securityPolicyUri)
  if (!policy) {
    throw new Error(`SecurityPolicy ${endpoint.securityPolicyUri} is not supported.`)
  }
  const mode = endpoint.securityMode
  if (mode !== MessageSecurityModeEnum.Sign && mode !== MessageSecurityModeEnum.SignAndEncrypt) {
    throw new Error(`The endpoint combines ${policy.uri} with an invalid MessageSecurityMode.`)
  }
  if (!endpoint.serverCertificate?.length) {
    throw new Error('The endpoint has no server certificate, which a secured channel requires.')
  }

  const [remoteCertificate] = splitCertificateChain(endpoint.serverCertificate)
  policy.checkCertificate(remoteCertificate)
  await validateServerCertificate(
    configuration,
    store,
    remoteCertificate,
    endpoint.server?.applicationUri ?? undefined,
  )
  reportHostNameMismatch(remoteCertificate, endpointUrl)

  const local = await loadOwnIdentity(configuration, store)
  return new ChannelSecurity(policy, mode, { local, remoteCertificate })
}

/** A difference has to be reported, but may be tolerated (OPC 10000-4 §5.6.2.1). */
function reportHostNameMismatch(serverCertificate: Uint8Array, endpointUrl: string): void {
  const { hostname: hostName } = new URL(endpointUrl)
  if (!certificateMatchesHostName(parseCertificate(serverCertificate), hostName)) {
    getLogger('EndpointSecurity').warn(
      `The server certificate was not issued for the host name '${hostName}'.`,
    )
  }
}

async function loadOwnIdentity(
  configuration: SecurityConfiguration | undefined,
  store: ICertificateStore,
): Promise<ApplicationIdentity> {
  const certificate = configuration?.applicationInstanceCertificate
  if (certificate) {
    if (!configuration.privateKey) {
      throw new Error('A secured channel requires the privateKey of applicationInstanceCertificate.')
    }
    return createApplicationIdentity(certificate, configuration.privateKey)
  }
  const identity = await loadApplicationIdentity(store)
  if (!identity) {
    throw new Error(
      'A secured channel requires a client certificate with private key. Generate one with ' +
        'ICertificateStore.generateOwn() or configure applicationInstanceCertificate and privateKey.',
    )
  }
  return identity
}

/**
 * Checks that CreateSession returned the same endpoints as GetEndpoints. As discovery is not
 * secured, a difference may mean that an attacker removed or weakened endpoints
 * (OPC 10000-4 §5.7.2.1). Only endpoints with the transport profile of the channel are compared.
 *
 * @throws If the endpoints differ.
 */
export function verifyDiscoveredEndpoints(
  discovered: EndpointDescription[],
  returned: EndpointDescription[],
  transportProfileUri: string | null | undefined,
): void {
  const summarize = (endpoints: EndpointDescription[]): string =>
    endpoints
      .filter((endpoint) => endpoint.transportProfileUri === transportProfileUri)
      .map(summarizeEndpoint)
      .sort()
      .join('\n')
  if (summarize(discovered) !== summarize(returned)) {
    throw new Error('The endpoints of the Session differ from the ones returned by GetEndpoints.')
  }
}

/** The parameters a client has to compare (OPC 10000-4 §5.7.2.2, `serverEndpoints`). */
function summarizeEndpoint(endpoint: EndpointDescription): string {
  return JSON.stringify([
    endpoint.server?.applicationUri || null,
    withoutHost(endpoint.endpointUrl),
    endpoint.securityMode,
    endpoint.securityPolicyUri || null,
    (endpoint.userIdentityTokens ?? []).map((token) => [
      token.policyId || null,
      token.tokenType,
      token.issuedTokenType || null,
      token.issuerEndpointUrl || null,
      token.securityPolicyUri || null,
    ]),
    endpoint.securityLevel,
  ])
}

/**
 * Host and port are not compared. Servers derive them from the URL in the request, which differs
 * between GetEndpoints and CreateSession if the server advertises another name for its host. The
 * identity of the server is ensured by its certificate instead.
 */
function withoutHost(endpointUrl: string | null | undefined): string | null {
  return endpointUrl?.replace(/^([^:]+:\/\/)[^/]*/, '$1') || null
}
