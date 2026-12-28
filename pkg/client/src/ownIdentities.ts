import {
  CERTIFICATE_KEY_TYPES,
  createApplicationIdentity,
  getLogger,
  loadApplicationIdentity,
} from 'opcjs-base'
import type {
  ApplicationIdentity,
  CertificateKeyType,
  ICertificateStore,
  SecurityPolicy,
} from 'opcjs-base'

import type { SecurityConfiguration } from './securityConfiguration.js'

/** Whether the configuration contains certificates, so that those of the store are not used. */
export function hasConfiguredCertificates(
  configuration: SecurityConfiguration | undefined,
): boolean {
  return (
    !!configuration?.applicationInstanceCertificate ||
    !!configuration?.additionalCertificates?.length
  )
}

/** Imports the certificates of the configuration. */
async function importConfiguredIdentities({
  applicationInstanceCertificate,
  privateKey,
  additionalCertificates = [],
}: SecurityConfiguration): Promise<ApplicationIdentity[]> {
  const certificates = [...additionalCertificates]
  if (applicationInstanceCertificate) {
    if (!privateKey) {
      throw new Error('A secured channel requires the privateKey of applicationInstanceCertificate.')
    }
    certificates.unshift({ certificate: applicationInstanceCertificate, privateKey })
  }
  return Promise.all(
    certificates.map((own) => createApplicationIdentity(own.certificate, own.privateKey)),
  )
}

/**
 * The certificates of this client with their private keys. Which one is used depends on the
 * SecurityPolicy, as every policy requires a certain kind of key (OPC 10000-6 §6.8.1).
 */
export class OwnIdentities {
  /**
   * Takes the certificates of the configuration, or those of the store if there are none.
   *
   * A certificate of the store that cannot be read only prevents the use of the SecurityPolicies
   * that need it, see {@link getFor}.
   *
   * @throws If a certificate of the configuration cannot be used.
   */
  static async load(
    configuration: SecurityConfiguration | undefined,
    store: ICertificateStore,
  ): Promise<OwnIdentities> {
    if (configuration && hasConfiguredCertificates(configuration)) {
      return new OwnIdentities(await importConfiguredIdentities(configuration))
    }
    const failures = new Map<CertificateKeyType, unknown>()
    const stored = await Promise.all(
      CERTIFICATE_KEY_TYPES.map(async (keyType) => {
        try {
          return await loadApplicationIdentity(store, keyType)
        } catch (error) {
          getLogger('OwnIdentities').error(
            `The own certificate of the type '${keyType}' cannot be read:`,
            error,
          )
          failures.set(keyType, error)
          return undefined
        }
      }),
    )
    return new OwnIdentities(
      stored.filter((identity) => identity !== undefined),
      failures,
    )
  }

  /** Kinds of keys whose certificate is in the store, but cannot be read. */
  get unreadableKeyTypes(): CertificateKeyType[] {
    return [...this.failures.keys()]
  }

  /** Returns the first identity that suits a SecurityPolicy, if there is one. */
  findFor(policy: SecurityPolicy): ApplicationIdentity | undefined {
    return this.identities.find((identity) => policy.isIdentityUsable(identity))
  }

  /**
   * Returns the first identity that suits a SecurityPolicy.
   *
   * @throws If there is none, or it cannot be read.
   */
  getFor(policy: SecurityPolicy): ApplicationIdentity {
    const identity = this.findFor(policy)
    if (!identity) {
      const keyType = policy.certificateKeyType
      if (keyType && this.failures.has(keyType)) {
        throw new Error(
          `The SecurityPolicy ${policy.uri} requires a client certificate, but the one of the ` +
            `type '${keyType}' cannot be read.`,
          { cause: this.failures.get(keyType) },
        )
      }
      throw new Error(
        `The SecurityPolicy ${policy.uri} requires a client certificate with a private key of the ` +
          `type '${policy.certificateKeyType}'. Generate one with ICertificateStore.generateOwn() ` +
          'or add it to the SecurityConfiguration.',
      )
    }
    return identity
  }

  private constructor(
    private readonly identities: ApplicationIdentity[],
    private readonly failures: ReadonlyMap<CertificateKeyType, unknown> = new Map(),
  ) {}
}
