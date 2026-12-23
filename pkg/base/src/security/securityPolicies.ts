import type { SecurityPolicy } from './securityPolicy.js'
import { securityPolicyBasic256Sha256 } from './securityPolicyBasic256Sha256.js'
import { securityPolicyNone } from './securityPolicyNone.js'

const SECURITY_POLICIES = [securityPolicyNone, securityPolicyBasic256Sha256]

/** Finds a supported SecurityPolicy by its URI. */
export function findSecurityPolicy(uri: string | null | undefined): SecurityPolicy | undefined {
  return SECURITY_POLICIES.find((policy) => policy.uri === uri)
}
