import {
  areBytesEqual,
  ChannelSecurityToken,
  DiagnosticInfo,
  ExtensionObject,
  getLogger,
  InvalidPublicKeyError,
  MessageSecurityModeEnum,
  MsgAsymmetric,
  MsgSecurityHeaderSymmetric,
  MsgSequenceHeader,
  MsgSymmetric,
  MsgTypeOpenFinal,
  MsgTypeFinal,
  MsgTypeChunk,
  OpenSecureChannelRequest,
  OpenSecureChannelResponse,
  ResponseHeader,
  ScMsgBase,
  ScMsgHeader,
  SecureChannelContext,
  SecureChannelTypeDecoder,
  SecureChannelTypeEncoder,
  SecurityTokenRequestTypeEnum,
  ServiceFault,
  StatusCode,
  MsgTypeOpenChunk,
} from 'opcjs-base'
import type { ChannelSecurity, ChunkProtection, IOpcType, KeyAgreement } from 'opcjs-base'

/** Callback type for handling incoming service requests after a session is established. */
export type ServerServiceHandler = (
  request: IOpcType,
  channelId: number,
  security: ChannelSecurity,
) => Promise<IOpcType>

/** Result of the key negotiation for one security token. */
type TokenKeys = { serverNonce: Uint8Array; security: ChunkProtection }

/** Longest and default lifetime of a security token in milliseconds. */
const MAX_TOKEN_LIFETIME_MS = 3_600_000

/** Incremented per server instance to generate unique channel IDs. */
let nextChannelId = 1
/** Incremented per server instance to generate unique token IDs. */
let nextTokenId = 1

/**
 * Server-side secure channel handler.
 *
 * Reads decoded {@link ScMsgBase} frames from the inbound stream, handles
 * `OpenSecureChannel` (Issue/Renew), and dispatches `MSG`-type messages to the
 * injected {@link ServerServiceHandler}.  Sends encoded responses back through
 * the outbound stream.
 *
 * Mirrors structure of the client-side {@link SecureChannelFacade} but inverts
 * the request/response roles: the server receives requests and sends responses.
 */
export class SecureChannelServer {
  private readonly logger = getLogger('secureChannel.SecureChannelServer')
  private readonly writer: WritableStreamDefaultWriter<ScMsgBase>
  private readonly reader: ReadableStreamDefaultReader<ScMsgBase>
  /** Client nonce of the current token; a renewal must not repeat it. */
  private lastClientNonce?: Uint8Array
  /** Negotiates the keys of all tokens; created with the first one. */
  private keyAgreement?: KeyAgreement
  /** Whether the channel has ended, so that nobody would receive a response. */
  private isClosed = false

  /** Process incoming decoded message frames until the stream closes. */
  private async processRequests(): Promise<void> {
    try {
      for (;;) {
        const { done, value: msg } = await this.reader.read()
        if (done) break

        if (msg.header.msgType === MsgTypeOpenFinal || msg.header.msgType === MsgTypeOpenChunk) {
          await this.handleOpenSecureChannel(msg)
        } else if (msg.header.msgType === MsgTypeFinal || msg.header.msgType === MsgTypeChunk) {
          // Dispatch the service request without awaiting so long-polling
          // services (e.g. Publish, Part 4 §5.14.5) do not block subsequent
          // requests on the same channel.  Each response is written when the
          // service handler resolves; the underlying WritableStream serialises
          // concurrent writes.
          this.startServiceRequest(msg)
        } else {
          this.logger.debug(`Ignoring message type: 0x${msg.header.msgType.toString(16)}`)
        }
      }
    } catch (err) {
      this.logger.error('Request processing loop terminated:', err)
      this.context.onReceiveError?.(err)
      // Closes the connection, as nobody would answer further requests.
      await this.reader.cancel(err).catch(() => undefined)
    } finally {
      this.isClosed = true
      if (this.context.channelId !== 0) {
        this.onClosed?.(this.context.channelId)
      }
    }
  }

  /**
   * Issues or renews the security token (OPC UA Part 4 §5.6.2). The message decoder has already
   * verified the security of the request.
   */
  private async handleOpenSecureChannel(msg: ScMsgBase): Promise<void> {
    const request = msg.body
    if (!(request instanceof OpenSecureChannelRequest)) {
      throw new Error('Expected an OpenSecureChannelRequest')
    }
    this.logger.debug(`OpenSecureChannel request received (type=${request.requestType})`)

    const error = this.checkOpenRequest(request)
    if (error !== undefined) {
      await this.sendOpenFault(msg, request, error)
      return
    }

    const isIssue = request.requestType === SecurityTokenRequestTypeEnum.Issue
    const clientNonce = request.clientNonce ?? new Uint8Array(0)
    let keys: TokenKeys
    try {
      keys = await this.negotiateKeys(request.securityMode, clientNonce)
    } catch (error) {
      if (!(error instanceof InvalidPublicKeyError)) {
        throw error
      }
      this.logger.warn(`OpenSecureChannel rejected: ${error.message}`)
      await this.sendOpenFault(msg, request, error.statusCode)
      return
    }
    if (isIssue) {
      this.context.channelId = nextChannelId++
      this.context.security = this.context.security.withMode(request.securityMode)
    }
    this.lastClientNonce = clientNonce

    const securityToken = new ChannelSecurityToken()
    securityToken.channelId = this.context.channelId
    securityToken.tokenId = nextTokenId++
    securityToken.createdAt = new Date()
    // The specification requires a lifetime greater than 0.
    securityToken.revisedLifetime = Math.min(
      request.requestedLifetime || MAX_TOKEN_LIFETIME_MS,
      MAX_TOKEN_LIFETIME_MS,
    )

    // Added before the response is sent, as the client may use the token right away.
    this.context.tokens.add({
      tokenId: securityToken.tokenId,
      security: keys.security,
      lifetimeMs: securityToken.revisedLifetime,
    })

    const response = new OpenSecureChannelResponse()
    response.responseHeader = makeResponseHeader(request, StatusCode.Good)
    response.serverProtocolVersion = 0
    response.securityToken = securityToken
    response.serverNonce = keys.serverNonce.length > 0 ? keys.serverNonce : null
    await this.sendOpenResponse(msg, response)

    this.logger.debug(
      `OpenSecureChannel response sent (channelId=${securityToken.channelId}, tokenId=${securityToken.tokenId})`,
    )
  }

  /** Creates the nonce of the server and derives the keys of a new token. */
  private async negotiateKeys(
    mode: MessageSecurityModeEnum,
    clientNonce: Uint8Array,
  ): Promise<TokenKeys> {
    this.keyAgreement ??= this.context.security.policy.createKeyAgreement('server')
    const exchange = await this.keyAgreement.startExchange()
    const security = await exchange.deriveSecurity(mode, clientNonce)
    return { serverNonce: exchange.nonce, security }
  }

  /**
   * Checks an OpenSecureChannel request (OPC UA Part 4 §5.6.2.3) and returns the status code of
   * the error, if any.
   */
  private checkOpenRequest(request: OpenSecureChannelRequest): StatusCode | undefined {
    const { security, channelId } = this.context
    const isOpen = channelId !== 0
    if (isOpen !== (request.requestType === SecurityTokenRequestTypeEnum.Renew)) {
      return StatusCode.BadRequestTypeInvalid
    }

    const isModeAllowed = isOpen
      ? request.securityMode === security.mode
      : security.certificates
        ? request.securityMode === MessageSecurityModeEnum.Sign ||
          request.securityMode === MessageSecurityModeEnum.SignAndEncrypt
        : request.securityMode === MessageSecurityModeEnum.None
    if (!isModeAllowed) {
      return StatusCode.BadSecurityModeRejected
    }

    if (!security.certificates) {
      return undefined
    }
    const nonce = request.clientNonce
    const isRepeated = !!nonce && !!this.lastClientNonce && areBytesEqual(nonce, this.lastClientNonce)
    return !security.policy.isNonceValid(nonce) || isRepeated
      ? StatusCode.BadNonceInvalid
      : undefined
  }

  private async sendOpenFault(
    msg: ScMsgBase,
    request: OpenSecureChannelRequest,
    statusCode: StatusCode,
  ): Promise<void> {
    const fault = new ServiceFault()
    fault.responseHeader = makeResponseHeader(request, statusCode)
    await this.sendOpenResponse(msg, fault)
  }

  private async sendOpenResponse(request: ScMsgBase, response: IOpcType): Promise<void> {
    await this.writer.write(
      new MsgAsymmetric(
        new ScMsgHeader(MsgTypeOpenFinal, 0, this.context.channelId),
        await this.context.security.createSecurityHeader(),
        new MsgSequenceHeader(0, request.sequenceHeader.requestId),
        response,
      ),
    )
  }

  private async handleServiceRequest(msg: ScMsgBase): Promise<void> {
    const request = msg.body as IOpcType
    const requestId = msg.sequenceHeader.requestId

    let response: IOpcType
    try {
      response = await this.serviceHandler(
        request,
        this.context.channelId,
        this.context.security,
      )
    } catch (err) {
      this.logger.error('Service handler threw; closing connection:', err)
      // TODO Phase 3: encode and return ServiceFault response instead of dropping.
      return
    }

    if (this.isClosed) {
      this.logger.debug('Response not sent, as the channel has been closed')
      return
    }

    const responseMsg = new MsgSymmetric(
      new ScMsgHeader(MsgTypeFinal, 0, this.context.channelId),
      // Token and sequence number are assigned by SecureChannelMessageEncoder.
      new MsgSecurityHeaderSymmetric(0),
      new MsgSequenceHeader(0, requestId),
      response,
    )

    await this.writer.write(responseMsg)
  }

  /**
   * Fire-and-forget wrapper around {@link handleServiceRequest} so the read
   * loop can continue processing further requests while a long-poll service
   * (e.g. Publish) is awaiting completion.
   */
  private startServiceRequest(msg: ScMsgBase): void {
    void this.handleServiceRequest(msg).catch(err => {
      this.logger.error('Concurrent service request failed:', err)
    })
  }

  constructor(
    private readonly context: SecureChannelContext,
    /** Inbound pipeline: provides decoded {@link ScMsgBase} objects with IOpcType bodies. */
    readerTransform: SecureChannelTypeDecoder,
    /** Outbound pipeline: accepts {@link ScMsgBase} objects with IOpcType bodies to encode. */
    writerTransform: SecureChannelTypeEncoder,
    /** Called for every MSG service request after the secure channel is established. */
    private readonly serviceHandler: ServerServiceHandler,
    /** Called when the channel has ended, if it was open. */
    private readonly onClosed?: (channelId: number) => void,
  ) {
    this.reader = readerTransform.readable.getReader() as ReadableStreamDefaultReader<ScMsgBase>
    this.writer = writerTransform.writable.getWriter() as WritableStreamDefaultWriter<ScMsgBase>
    void this.processRequests()
  }
}

function makeResponseHeader(
  request: OpenSecureChannelRequest,
  serviceResult: StatusCode,
): ResponseHeader {
  const responseHeader = new ResponseHeader()
  responseHeader.timestamp = new Date()
  responseHeader.requestHandle = request.requestHeader?.requestHandle ?? 0
  responseHeader.serviceResult = serviceResult
  responseHeader.serviceDiagnostics = new DiagnosticInfo()
  responseHeader.stringTable = []
  responseHeader.additionalHeader = ExtensionObject.newEmpty()
  return responseHeader
}
