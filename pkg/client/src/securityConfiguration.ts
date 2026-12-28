import type { ICertificateStore, MessageSecurityModeEnum, UserTokenTypeEnum } from 'opcjs-base'

export {
  SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
  SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
  SECURITY_POLICY_BASIC256SHA256_URI,
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_NONE_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
} from 'opcjs-base'

/** ApplicationInstanceCertificate of the client with its private key. */
export type ClientCertificate = {
  /** DER-encoded X.509 certificate. */
  certificate: Uint8Array
  /** DER-encoded PKCS#8 private key matching `certificate`. */
  privateKey: Uint8Array
}

/**
 * OPC UA client security configuration (OPC UA Part 2, Security Administration CU).
 *
 * Restricts which security options the client will accept when connecting to or
 * negotiating with a server. All fields are optional; omitting a field applies
 * the permissive default so that existing callers need no changes.
 *
 * @example
 * ```ts
 * const config = ConfigurationClient.getSimple('MyApp', 'MyCompany')
 * config.securityConfiguration = {
 *   allowedUserTokenTypes: [UserTokenTypeEnum.UserName],
 *   allowSecurityPolicyNone: false,   // require an encrypted channel
 * }
 * ```
 */
export type SecurityConfiguration = {
  /**
   * User-identity-token types the client is willing to accept.
   *
   * When set, `connect()` will throw if:
   * - The supplied `UserIdentity`'s token type is not in this list, OR
   * - The server endpoint does not offer any type from this list.
   *
   * Default: all token types are accepted (no restriction).
   */
  allowedUserTokenTypes?: UserTokenTypeEnum[]

  /**
   * Allow connecting when the negotiated SecurityPolicy is `None` (unencrypted,
   * unsigned channel).
   *
   * Set to `false` to require a secure channel. Unless an endpoint is passed to
   * `connect()`, the client then discovers the endpoints of the server and uses the
   * most secure one that it supports and has a suitable certificate for, preferably with
   * `SignAndEncrypt`. `connect()` throws if there is none. Discovery itself is not secured, but its
   * result is verified over the secured channel.
   *
   * Default: `true` (SecurityPolicy None is permitted).
   */
  allowSecurityPolicyNone?: boolean

  /**
   * Send passwords and issued tokens in clear text, if the server demands it on a channel without
   * security. Anyone who can read the network traffic can then read them as well, unless it is
   * encrypted in another way, e.g. by TLS (`opc.wss://`).
   *
   * Clear text is always allowed with `SignAndEncrypt`, where the channel encrypts it, and never
   * with `Sign`.
   *
   * Default: `false` (`connect()` throws instead).
   */
  allowUnencryptedUserTokens?: boolean

  /**
   * Required `MessageSecurityMode` for the secure channel.
   *
   * `Sign` and `SignAndEncrypt` make `connect()` look for a matching endpoint, like
   * `allowSecurityPolicyNone: false`. In any case `connect()` throws if the mode of
   * the channel differs from this value.
   *
   * Default: no requirement (any mode is accepted).
   */
  messageSecurityMode?: MessageSecurityModeEnum

  /**
   * DER-encoded X.509 ApplicationInstanceCertificate for this client
   * (Security Certificate Administration conformance unit — OPC UA Part 6, §6.2).
   *
   * When set, this certificate is sent proactively as the `clientCertificate` on
   * every `CreateSession` request, allowing a site administrator to replace the
   * client's default (or absent) identity with a site-issued certificate.
   *
   * It is also used as an OPC UA 1.0 compatibility fallback for servers that
   * reject an uncertified `CreateSession`: if none is configured and the server
   * responds with a certificate-related status code (`BadCertificateInvalid`,
   * `BadSecurityChecksFailed`, or `BadNoValidCertificates`), the error propagates
   * to the caller since there is no certificate available to send.
   */
  applicationInstanceCertificate?: Uint8Array

  /**
   * DER-encoded PKCS#8 private key matching `applicationInstanceCertificate`
   * (Security Certificate Administration conformance unit).
   *
   * Required together with `applicationInstanceCertificate` for secured channels.
   * Without any configured certificate, those of the certificate store are used.
   */
  privateKey?: Uint8Array

  /**
   * Certificates for SecurityPolicies that require another kind of key than
   * `applicationInstanceCertificate`: an RSA key, or one of the elliptic curves P-256
   * (ECC_nistP256_AesGcm), P-384 (ECC_nistP384_AesGcm) and Ed25519 (ECC_curve25519_AesGcm).
   *
   * If any certificate is configured, the own certificates of the certificate store are not used
   * for secured channels.
   */
  additionalCertificates?: ClientCertificate[]

  /**
   * Persistent certificate store used to manage this client's own application
   * instance certificate and the trusted/rejected CA lists (Security Admin –
   * Certificate Management conformance unit — OPC UA Part 6, §6.2).
   *
   * When not set, `Client.connect()` resolves and caches a default store on
   * startup, appropriate for the current environment (`FileSystemCertificateStore`
   * under Node.js, `IndexedDbCertificateStore` in a browser — see
   * `createDefaultCertificateStore` in `opcjs-base`).
   */
  certificateStore?: ICertificateStore

  /**
   * Overridable hook used to validate a server's certificate, before a secured
   * channel is opened and when received in `CreateSessionResponse` (OPC 10000-6 §6.2
   * validation procedure).
   *
   * This is a caller-overridable callback rather than part of `ICertificateStore`
   * itself, so a user can plug in custom validation logic (e.g. pinning, extra
   * OCSP checks) without reimplementing the store.
   *
   * Defaults to `(cert, store, uri) => store.validate(cert, uri)`.
   *
   * @note Replaces the old `unknownCertificatePolicy` field: override this callback
   *       to trust/reject certificates the store couldn't chain to a trusted CA.
   */
  validateServerCertificate?: (
    certificate: Uint8Array,
    store: ICertificateStore,
    expectedApplicationUri?: string,
  ) => Promise<{ status: 'trusted' | 'rejected'; reason?: string }>
}
