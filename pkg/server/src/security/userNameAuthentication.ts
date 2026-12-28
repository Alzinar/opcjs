import {
  decryptEccSecret,
  decryptRsaSecret,
  decryptTokenSecret,
  ECC_ENCRYPTED_SECRET_TYPE_ID,
  findSecurityPolicy,
  getEncryptedSecretTypeId,
  SECURITY_POLICY_NONE_URI,
  SecurityChecksFailedError,
} from 'opcjs-base'
import type {
  ApplicationIdentity,
  EphemeralKeyPair,
  UserNameIdentityToken,
  UserTokenPolicy,
} from 'opcjs-base'

import { AuthenticationError } from './anonymousAuthenticator.js'

/** User name and password that a client sent, already decrypted. */
export type UserCredentials = {
  readonly userName: string
  readonly password: string
}

/**
 * Checks the credentials of a user. Only the result `true` accepts them.
 *
 * Do not store passwords in clear text, and compare them in constant time, e.g. with `scrypt` and
 * `timingSafeEqual` of `node:crypto`. The server already limits the number of failed attempts.
 */
export type UserAuthenticator = (credentials: UserCredentials) => boolean | Promise<boolean>

/** What the server needs to decrypt a password. */
export type PasswordKeys = {
  /** Last nonce that was sent to the client. */
  readonly serverNonce: Uint8Array
  /** RSA certificate of the server; undefined if it has none. */
  readonly server?: ApplicationIdentity
  /** Certificate of the client on a secured channel. */
  readonly clientCertificate?: Uint8Array
  /** Last ephemeral key that was sent to the client. */
  readonly ephemeralKey?: EphemeralKeyPair
}

/**
 * Reads the credentials of a token, which has to be protected as its UserTokenPolicy demands
 * (OPC UA Part 4 §7.40.4, Tables 188 and 189).
 *
 * @throws {AuthenticationError} With `BadIdentityTokenInvalid` if it is not. The message never says
 *   why the password could not be decrypted.
 */
export async function readUserCredentials(
  token: UserNameIdentityToken,
  tokenPolicy: UserTokenPolicy,
  keys: PasswordKeys,
): Promise<UserCredentials> {
  if (!token.userName) {
    throw new AuthenticationError('The identity token has no user name')
  }
  try {
    const secret = await decryptPassword(token, tokenPolicy, keys)
    // `fatal` rejects data that is not UTF-8; `ignoreBOM` keeps every character of the password.
    const password = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(secret)
    return { userName: token.userName, password }
  } catch (error) {
    if (error instanceof SecurityChecksFailedError || error instanceof TypeError) {
      throw new AuthenticationError('The password of the identity token could not be decrypted')
    }
    throw error
  }
}

async function decryptPassword(
  token: UserNameIdentityToken,
  { securityPolicyUri }: UserTokenPolicy,
  { serverNonce, server, clientCertificate, ephemeralKey }: PasswordKeys,
): Promise<Uint8Array> {
  const password = token.password ?? new Uint8Array(0)
  const algorithm = token.encryptionAlgorithm ?? ''
  if (securityPolicyUri === SECURITY_POLICY_NONE_URI) {
    if (algorithm !== '') throw new SecurityChecksFailedError()
    return password
  }

  const policy = findSecurityPolicy(securityPolicyUri)
  if (policy?.enhancements) {
    // The algorithm has no meaning here, and has to be ignored (Table 188).
    if (!clientCertificate || !ephemeralKey) throw new SecurityChecksFailedError()
    return decryptEccSecret(policy, clientCertificate, ephemeralKey, password, serverNonce)
  }
  if (!policy || !server) throw new SecurityChecksFailedError()

  const secretTypeId = getEncryptedSecretTypeId(password)
  // Some clients name no algorithm for a password in the EncryptedSecret format.
  const isAlgorithmValid =
    algorithm === policy.asymmetricEncryptionUri || (secretTypeId !== undefined && algorithm === '')
  if (!isAlgorithmValid || secretTypeId === ECC_ENCRYPTED_SECRET_TYPE_ID) {
    throw new SecurityChecksFailedError()
  }
  return secretTypeId === undefined
    ? decryptTokenSecret(policy, server, password, serverNonce)
    : decryptRsaSecret(policy, server, password, serverNonce)
}
