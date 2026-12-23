import type { ICertificateStore } from 'opcjs-base'

import type { SecurityConfiguration } from './securityConfiguration.js'
import { ServerCertificateRejectedError } from './sessions/serverCertificateRejectedError.js'

/**
 * Validates a server certificate with the configured `validateServerCertificate` override, or
 * with the certificate store by default (OPC 10000-4 §6.1.3).
 *
 * @throws {ServerCertificateRejectedError} If the certificate is rejected.
 */
export async function validateServerCertificate(
  configuration: SecurityConfiguration | undefined,
  store: ICertificateStore,
  certificate: Uint8Array,
  expectedApplicationUri: string | undefined,
): Promise<void> {
  const result = configuration?.validateServerCertificate
    ? await configuration.validateServerCertificate(certificate, store, expectedApplicationUri)
    : await store.validate(certificate, expectedApplicationUri)
  if (result.status === 'rejected') {
    throw new ServerCertificateRejectedError(result.reason)
  }
}
