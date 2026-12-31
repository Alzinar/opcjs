import type { Buffer } from 'node:buffer'

/**
 * Certificate that the server identifies itself with in TLS connections (`wss://`).
 *
 * It is independent of the application certificates in the certificate store: browsers only accept one
 * that is issued for the hostname by an authority they trust (OPC UA Part 6 §7.5.3).
 */
export type TlsOptions = {
  /** PEM encoded certificate, followed by the intermediate ones if there are any. */
  cert: string | Buffer
  /** PEM encoded private key of the certificate. */
  key: string | Buffer
  /** Decrypts the private key, if it is encrypted. */
  passphrase?: string
}
