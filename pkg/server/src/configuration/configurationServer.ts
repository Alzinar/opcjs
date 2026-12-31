import {
  AnonymousIdentityToken,
  BinaryReader,
  BinaryWriter,
  Configuration,
  Decoder,
  Encoder,
  ICertificateStore,
  ILoggerFactory,
  IssuedIdentityToken,
  LoggerFactory,
  registerBinaryDecoders,
  registerEncoders,
  registerTypeDecoders,
  UserNameIdentityToken,
  X509IdentityToken,
} from 'opcjs-base'

import { DEFAULT_SERVER_LIMITS, type ServerLimits } from './serverLimits.js'
import type { RoleAssigner } from '../security/roleAssignment.js'
import type { UserAuthenticator } from '../security/userNameAuthentication.js'
import type { TlsOptions } from '../transport/tlsOptions.js'

/**
 * All options accepted by {@link OpcUaServer}.
 *
 * Merged into {@link ConfigurationServer} so a single object covers both the
 * OPC UA application identity and the transport/session parameters.
 */
export type ServerOptions = {
  /** Human-readable product name. Also used to derive `applicationUri` when that is omitted. */
  productName: string
  /**
   * Company name, which clients can read as `ManufacturerName` of the `BuildInfo`. Also used to derive
   * `applicationUri` and `productUri` when they are omitted, with the default `'opcua'`.
   */
  company?: string
  /** URI that identifies the software. Derived from `productName` + `company` when omitted. */
  productUri?: string
  /** Version of the software for the `BuildInfo`, e.g. `'1.2.0'`. Default: empty, i.e. not known. */
  softwareVersion?: string
  /** Number of the build for the `BuildInfo`. Default: empty, i.e. not known. */
  buildNumber?: string
  /** Time of the build for the `BuildInfo`. Default: not known. */
  buildDate?: Date
  /** Application URI identifying this server instance. Derived from `productName` + `company` when omitted. */
  applicationUri?: string
  /** Port for WebSocket connections (`opc.wss://`). Default: 4840. */
  port?: number
  /**
   * Port for connections over TCP (`opc.tcp://`). It has to differ from {@link port}. When omitted,
   * the server only accepts WebSocket connections.
   */
  tcpPort?: number
  /** Whether the server accepts WebSocket connections. If not, it needs a {@link tcpPort}. Default: `true`. */
  allowWebSocket?: boolean
  /**
   * Certificate and private key for TLS on the WebSocket {@link port}. When omitted, the server
   * accepts WebSockets without TLS (`ws://`) there, and clients of `opc.wss://` need a TLS proxy in
   * front of it. Use {@link OpcUaServer.setTlsCertificate} to renew the certificate.
   */
  tls?: TlsOptions
  /**
   * Time after which a connection is closed if the client has not sent a Hello message, in
   * milliseconds. A TLS handshake may take the same time in addition. Default: 10 000.
   */
  helloTimeoutMs?: number
  /** Hostname or IP address to bind to. Default: `'localhost'`. */
  hostname?: string
  /** URL path of the endpoints. WebSocket clients have to use it. Default: `'/opcua'`. */
  endpointPath?: string
  /** Maximum session timeout in milliseconds. Default: 3 600 000 (1 hour). */
  sessionTimeoutMs?: number
  /** Maximum number of concurrent sessions. Default: 100. */
  maxSessions?: number
  /** Limits for requests, subscriptions and monitored items. The defaults apply to those that are omitted. */
  limits?: Partial<ServerLimits>
  /** Custom logger factory. When omitted a console logger is used. */
  loggerFactory?: ILoggerFactory
  /**
   * Certificate store used to serve this server's own application instance
   * certificate (Security Admin – Certificate Management conformance unit —
   * OPC UA Part 6, §6.2). When omitted, `CreateSessionResponse.serverCertificate`
   * remains `null` (current default behaviour).
   *
   * The server also offers secured endpoints for the own certificates in the store. An RSA
   * certificate enables Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss and
   * RSA_DH_AesGcm. The policies ECC_nistP256_AesGcm, ECC_nistP384_AesGcm and
   * ECC_curve25519_AesGcm each require a certificate with a key on their curve. Clients must be
   * trusted by the store.
   */
  certificateStore?: ICertificateStore
  /**
   * Whether Sessions may be created without security. Discovery always works without
   * security. Default: `true`.
   */
  allowSecurityPolicyNone?: boolean
  /**
   * Checks user names and passwords. When omitted, clients cannot log in with a user name.
   *
   * On an endpoint without security, passwords are encrypted for the RSA certificate of the
   * server. Without such a certificate, user names are not offered there, see
   * {@link allowUnencryptedPasswords}.
   */
  authenticateUser?: UserAuthenticator
  /**
   * Assigns Roles to users and client applications, which decide about their permissions, see
   * `AddressSpace.setRolePermissions`. When omitted, there are only the Roles that the server assigns
   * itself: `Anonymous` to everyone, `AuthenticatedUser` to those who logged in, and
   * `TrustedApplication` to clients on a secured channel. If it throws, the client cannot log in.
   */
  assignRoles?: RoleAssigner
  /** Whether users may stay anonymous. Default: `true`. */
  allowAnonymous?: boolean
  /**
   * Whether clients may send passwords in clear text, if a channel has no security and the server
   * has no RSA certificate to encrypt them for. Only allow this if the network traffic is encrypted
   * in another way, e.g. by {@link tls} if there is no {@link tcpPort}, or by a TLS proxy. Default: `false`.
   */
  allowUnencryptedPasswords?: boolean
  /**
   * Whether the server collects diagnostics from the start, and publishes them in
   * `Server/ServerDiagnostics`. Clients can change it with `EnabledFlag`. Default: `false`.
   */
  enableDiagnostics?: boolean
  /**
   * Number of failed logins with a user name after which a client is locked out. Clients are
   * identified by their certificate, or by their network address on a channel without security. All
   * clients behind the same proxy share its address. Default: 5.
   */
  maxFailedLogins?: number
  /**
   * How long a client is locked out, and how long a failed login counts, in milliseconds.
   * Default: 60 000 (1 minute).
   */
  loginLockoutMs?: number
}

/** User identity tokens a client can log in with (OPC UA Part 4 §7.40). */
const USER_IDENTITY_TOKENS = [
  AnonymousIdentityToken,
  UserNameIdentityToken,
  X509IdentityToken,
  IssuedIdentityToken,
]

/**
 * Server-specific configuration extending the base {@link Configuration}.
 *
 * Use {@link ConfigurationServer.fromOptions} to create an instance from a
 * plain {@link ServerOptions} bag, or call {@link ConfigurationServer.getSimple}
 * for a quick development/test setup.
 */
export class ConfigurationServer extends Configuration {
  /** Name of the software manufacturer. Empty if it is not known. */
  public manufacturerName = ''

  /** Version of the software. Empty if it is not known. */
  public softwareVersion = ''

  /** Number of the build. Empty if it is not known. */
  public buildNumber = ''

  /** Time of the build. Unset if it is not known. */
  public buildDate?: Date

  /** Port for WebSocket connections. Default: 4840. */
  public port = 4840

  /** Port for connections over TCP. When unset, the server does not accept any. */
  public tcpPort?: number

  /** Whether the server accepts WebSocket connections. Default: `true`. */
  public allowWebSocket = true

  /** Certificate and private key for TLS on the WebSocket port. When unset, it has no TLS. */
  public tls?: TlsOptions

  /** Time a client may take to send the Hello message, in milliseconds. Default: 10 000. */
  public helloTimeoutMs = 10_000

  /** Hostname or IP address the server binds to. Default: `'localhost'`. */
  public hostname = 'localhost'

  /** URL path of the endpoints. Default: `'/opcua'`. */
  public endpointPath = '/opcua'

  /** Minimum allowed session timeout in milliseconds. Default: 10 000. */
  public minSessionTimeoutMs = 10_000

  /** Maximum allowed session timeout in milliseconds. Default: 3 600 000 (1 hour). */
  public maxSessionTimeoutMs = 3_600_000

  /** Maximum number of concurrent sessions. Default: 100. */
  public maxSessions = 100

  /** Limits for requests, subscriptions and monitored items. */
  public limits: ServerLimits = { ...DEFAULT_SERVER_LIMITS }

  /**
   * Certificate store used to serve this server's own application instance
   * certificate (Security Admin – Certificate Management conformance unit).
   * When unset, `CreateSessionResponse.serverCertificate` stays `null`.
   */
  public certificateStore?: ICertificateStore

  /** Whether Sessions may be created with SecurityPolicy None. Default: `true`. */
  public allowSecurityPolicyNone = true

  /** Checks user names and passwords. When unset, clients cannot log in with a user name. */
  public authenticateUser?: UserAuthenticator

  /** Assigns additional Roles, see {@link ServerOptions}. */
  public assignRoles?: RoleAssigner

  /** Whether users may stay anonymous. Default: `true`. */
  public allowAnonymous = true

  /** Whether clients may send passwords in clear text, see {@link ServerOptions}. Default: `false`. */
  public allowUnencryptedPasswords = false

  /** Whether the server collects diagnostics from the start, see {@link ServerOptions}. Default: `false`. */
  public enableDiagnostics = false

  /** Number of failed logins after which a client is locked out. Default: 5. */
  public maxFailedLogins = 5

  /** How long a client is locked out, in milliseconds. Default: 60 000 (1 minute). */
  public loginLockoutMs = 60_000

  /** Creates a {@link ConfigurationServer} from a plain {@link ServerOptions} bag. */
  public static fromOptions(options: ServerOptions): ConfigurationServer {
    const company = options.company ?? 'opcua'
    const cfg = ConfigurationServer.getSimple(options.productName, company, options.loggerFactory)
    if (options.applicationUri !== undefined) cfg.applicationUri = options.applicationUri
    if (options.productUri !== undefined) cfg.productUri = options.productUri
    cfg.manufacturerName = options.company ?? ''
    if (options.softwareVersion !== undefined) cfg.softwareVersion = options.softwareVersion
    if (options.buildNumber !== undefined) cfg.buildNumber = options.buildNumber
    if (options.buildDate !== undefined) cfg.buildDate = options.buildDate
    if (options.port !== undefined) cfg.port = options.port
    if (options.tcpPort !== undefined) cfg.tcpPort = options.tcpPort
    if (options.allowWebSocket !== undefined) cfg.allowWebSocket = options.allowWebSocket
    if (options.tls !== undefined) cfg.tls = options.tls
    if (options.helloTimeoutMs !== undefined) cfg.helloTimeoutMs = options.helloTimeoutMs
    if (options.hostname !== undefined) cfg.hostname = options.hostname
    if (options.endpointPath !== undefined) cfg.endpointPath = options.endpointPath
    if (options.sessionTimeoutMs !== undefined) cfg.maxSessionTimeoutMs = options.sessionTimeoutMs
    if (options.maxSessions !== undefined) cfg.maxSessions = options.maxSessions
    cfg.limits = { ...DEFAULT_SERVER_LIMITS, ...options.limits }
    if (options.certificateStore !== undefined) cfg.certificateStore = options.certificateStore
    if (options.allowSecurityPolicyNone !== undefined) {
      cfg.allowSecurityPolicyNone = options.allowSecurityPolicyNone
    }
    if (options.authenticateUser !== undefined) cfg.authenticateUser = options.authenticateUser
    if (options.assignRoles !== undefined) cfg.assignRoles = options.assignRoles
    if (options.enableDiagnostics !== undefined) cfg.enableDiagnostics = options.enableDiagnostics
    if (options.allowAnonymous !== undefined) cfg.allowAnonymous = options.allowAnonymous
    if (options.allowUnencryptedPasswords !== undefined) {
      cfg.allowUnencryptedPasswords = options.allowUnencryptedPasswords
    }
    if (options.maxFailedLogins !== undefined) cfg.maxFailedLogins = options.maxFailedLogins
    if (options.loginLockoutMs !== undefined) cfg.loginLockoutMs = options.loginLockoutMs
    return cfg
  }

  /**
   * Creates a ready-to-use {@link ConfigurationServer} with binary codecs and a
   * console logger registered. Suitable for development and testing.
   */
  public static getSimple(
    name: string,
    company: string,
    loggerFactory?: ILoggerFactory,
  ): ConfigurationServer {
    if (!loggerFactory) {
      loggerFactory = new LoggerFactory({
        defaultLevel: 'DEBUG',
        categoryLevels: {
          'transport.*': 'TRACE',
          'secureChannel.*': 'TRACE',
        },
      })
    }

    const applicationUri = `urn:${company}:${name}`
    const productUri = `urn:${company}:${name}:product`

    const encoder = new Encoder()
    encoder.registerWriterFactory('binary', () => new BinaryWriter())
    registerEncoders(encoder)

    const decoder = new Decoder()
    decoder.registerReaderFactory('binary', (data: unknown) => new BinaryReader(data as Uint8Array))
    registerTypeDecoders(decoder)
    registerBinaryDecoders(decoder)

    const configuration = new ConfigurationServer(
      name,
      applicationUri,
      name,
      productUri,
      encoder,
      decoder,
      loggerFactory,
    )
    configuration.manufacturerName = company
    return configuration
  }

  constructor(
    applicationName: string,
    applicationUri: string,
    productName: string,
    productUri: string,
    encoder: Encoder,
    decoder: Decoder,
    loggerFactory: ILoggerFactory,
  ) {
    super(applicationName, applicationUri, productName, productUri, encoder, decoder, loggerFactory)

    // A malformed token has to be answered with Bad_IdentityTokenInvalid (OPC UA Part 4 §5.7.3.3).
    // Without this, it would make the whole request undecodable and end the connection.
    for (const Token of USER_IDENTITY_TOKENS) {
      decoder.allowMalformedBodies(new Token().getTypeId())
    }
  }
}
