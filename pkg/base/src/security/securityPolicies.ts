import {
  securityPolicyEccCurve25519AesGcm,
  securityPolicyEccNistP256AesGcm,
  securityPolicyEccNistP384AesGcm,
  securityPolicyRsaDhAesGcm,
} from './securityPoliciesAesGcm.js'
import type { SecurityPolicy } from './securityPolicy.js'
import { securityPolicyAes128Sha256RsaOaep } from './securityPolicyAes128Sha256RsaOaep.js'
import { securityPolicyAes256Sha256RsaPss } from './securityPolicyAes256Sha256RsaPss.js'
import { securityPolicyBasic256Sha256 } from './securityPolicyBasic256Sha256.js'
import { securityPolicyNone } from './securityPolicyNone.js'

/** All supported SecurityPolicies, in the order of their security level. */
export const SECURITY_POLICIES: readonly SecurityPolicy[] = [
  securityPolicyNone,
  securityPolicyBasic256Sha256,
  securityPolicyAes128Sha256RsaOaep,
  securityPolicyAes256Sha256RsaPss,
  securityPolicyRsaDhAesGcm,
  securityPolicyEccCurve25519AesGcm,
  securityPolicyEccNistP256AesGcm,
  securityPolicyEccNistP384AesGcm,
]

/** Finds a supported SecurityPolicy by its URI. */
export function findSecurityPolicy(uri: string | null | undefined): SecurityPolicy | undefined {
  return SECURITY_POLICIES.find((policy) => policy.uri === uri)
}
