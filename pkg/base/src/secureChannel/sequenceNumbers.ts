import type { SecurityPolicy } from '../security/securityPolicy.js'

const MAX_UINT32 = 0xffffffff

/** How the SequenceNumbers of one direction of a channel develop (OPC 10000-6 §6.7.2.4). */
export type SequenceNumberRules = {
  /** Number of the first message that is sent. */
  readonly first: number

  /** Returns the number to send after `current`. */
  getNext(current: number): number

  /** Whether the first received message may have this number. */
  isFirst(received: number): boolean

  /** Whether `received` may directly follow on `last`. */
  isSuccessor(last: number, received: number): boolean
}

/** From here on, legacy numbers may wrap. */
const LEGACY_WRAP_THRESHOLD = MAX_UINT32 - 1024

/** The first number after a legacy wrap must be less than this. */
const LEGACY_WRAP_LIMIT = 1024

/** SecurityPolicies with LegacySequenceNumbers = TRUE. */
export const legacySequenceNumbers: SequenceNumberRules = {
  first: 1,
  getNext: (current) => (current > LEGACY_WRAP_THRESHOLD ? 1 : current + 1),
  isFirst: () => true,
  isSuccessor: (last, received) =>
    received === last + 1 ||
    // `>=` instead of `>`, because some implementations wrap one number too early.
    (last >= LEGACY_WRAP_THRESHOLD && received < LEGACY_WRAP_LIMIT),
}

/** SecurityPolicies with LegacySequenceNumbers = FALSE: all numbers from 0 to the maximum are used. */
export const strictSequenceNumbers: SequenceNumberRules = {
  first: 0,
  getNext: (current) => (current === MAX_UINT32 ? 0 : current + 1),
  isFirst: (received) => received === 0,
  isSuccessor: (last, received) => received === strictSequenceNumbers.getNext(last),
}

/** Returns the rules of a SecurityPolicy. */
export function getSequenceNumberRules(policy: SecurityPolicy): SequenceNumberRules {
  return policy.hasLegacySequenceNumbers ? legacySequenceNumbers : strictSequenceNumbers
}
