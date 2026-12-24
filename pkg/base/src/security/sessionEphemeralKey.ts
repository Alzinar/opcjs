/**
 * Exchange of the ephemeral keys that clients need to encrypt user token secrets, by means of the
 * AdditionalHeader of CreateSession and ActivateSession (OPC 10000-6 §6.8.2, Table 70).
 */
import { AdditionalParametersType, EphemeralKeyType, KeyValuePair } from '../schema/types.js'
import { ServiceError } from '../secureChannel/serviceError.js'
import { ExtensionObject } from '../types/extensionObject.js'
import { QualifiedName } from '../types/qualifiedName.js'
import { StatusCode, StatusCodeToString, uaStatusCode } from '../types/statusCode.js'
import { Variant } from '../types/variant.js'
import type { VariantArrayValue, VariantValue } from '../types/variant.js'

import type { ApplicationIdentity } from './applicationIdentity.js'
import type { SecurityPolicy } from './securityPolicy.js'

/** Name of the parameter with the SecurityPolicy that the client plans to use. */
const POLICY_URI_PARAMETER = 'ECDHPolicyUri'

/** Name of the parameter with the key of the server. */
const KEY_PARAMETER = 'ECDHKey'

function createParameter(name: string, value: Variant): ExtensionObject {
  const parameter = new KeyValuePair()
  parameter.key = new QualifiedName(0, name)
  parameter.value = value
  const parameters = new AdditionalParametersType()
  parameters.parameters = [parameter]
  return ExtensionObject.newBinary(parameters)
}

function findParameter(
  additionalHeader: ExtensionObject | null | undefined,
  name: string,
): VariantValue | VariantArrayValue {
  const header = additionalHeader?.data
  return header instanceof AdditionalParametersType
    ? header.parameters?.find((parameter) => parameter.key?.name === name)?.value?.value
    : undefined
}

/** Creates the AdditionalHeader of a request that asks for an ephemeral key of the server. */
export function createEphemeralKeyRequest(policy: SecurityPolicy): ExtensionObject {
  return createParameter(POLICY_URI_PARAMETER, Variant.newFrom(policy.uri))
}

/**
 * Returns the URI of the SecurityPolicy for which a client requests an ephemeral key, or
 * `undefined` if it does not.
 */
export function getRequestedKeyPolicyUri(
  additionalHeader: ExtensionObject | null | undefined,
): string | undefined {
  const policyUri = findParameter(additionalHeader, POLICY_URI_PARAMETER)
  return typeof policyUri === 'string' ? policyUri : undefined
}

/**
 * Creates the AdditionalHeader with an ephemeral key.
 *
 * @param server - Identity that signs the key; the one of the SecureChannel.
 */
export async function createEphemeralKeyResponse(
  policy: SecurityPolicy,
  server: ApplicationIdentity,
  publicKey: Uint8Array,
): Promise<ExtensionObject> {
  const key = new EphemeralKeyType()
  key.publicKey = publicKey
  key.signature = await policy.sign(server, publicKey)
  return createParameter(KEY_PARAMETER, Variant.newFrom(ExtensionObject.newBinary(key)))
}

/** Creates the AdditionalHeader that states why the server provides no ephemeral key. */
export function createEphemeralKeyError(statusCode: StatusCode): ExtensionObject {
  return createParameter(KEY_PARAMETER, Variant.newFrom(uaStatusCode(statusCode)))
}

/**
 * Reads the ephemeral key of the server from the AdditionalHeader of a response, and checks that
 * it was created by the owner of the certificate.
 *
 * @param policy - SecurityPolicy the key was requested for.
 * @returns The public key, or `undefined` if the server did not provide one.
 * @throws {ServiceError} If the server reports an error, or the key is invalid.
 */
export async function readEphemeralKey(
  additionalHeader: ExtensionObject | null | undefined,
  policy: SecurityPolicy,
  serverCertificate: Uint8Array,
): Promise<Uint8Array | undefined> {
  const value = findParameter(additionalHeader, KEY_PARAMETER)
  if (value === undefined || value === null) {
    return undefined
  }
  if (typeof value === 'number') {
    throw new ServiceError(
      `The server provides no ephemeral key: ${StatusCodeToString(value)}`,
      value,
    )
  }
  const key = value instanceof ExtensionObject ? value.data : undefined
  const isValid =
    key instanceof EphemeralKeyType &&
    !!key.publicKey &&
    !!key.signature &&
    policy.isNonceValid(key.publicKey) &&
    (await policy.verify(serverCertificate, key.publicKey, key.signature))
  if (!isValid) {
    throw new ServiceError(
      'The ephemeral key of the server is invalid.',
      StatusCode.BadSecurityChecksFailed,
    )
  }
  return key.publicKey ?? undefined
}
