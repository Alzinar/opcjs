/**
 * Minimal OPC UA protocol client for the ref tests.
 *
 * Gives tests direct access to service requests and responses that the public `opcjs-client` API
 * hides (e.g. `timestampsToReturn`, or individual Publish requests and acknowledgements).
 * Uses the same transports as `opcjs-client` (TCP, or the global `WebSocket`), so it works against
 * every RefServer, in Node.js and in the browser.
 *
 * Pipeline:
 *   MessageTransport (TCP or WebSocket)
 *     → TcpMessageDecoupler → TcpConnectionHandler (Hello/Ack)
 *     → SecureChannel decode/encode stack
 *     → SecureChannelFacade (issueServiceRequest)
 */

import {
  AnonymousIdentityToken,
  ActivateSessionRequest,
  ActivateSessionResponse,
  BinaryReader,
  BinaryWriter,
  CloseSessionRequest,
  CloseSessionResponse,
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  CreateSubscriptionRequest,
  CreateSubscriptionResponse,
  createClientTransport,
  DataValue,
  Decoder,
  DeleteSubscriptionsRequest,
  DeleteSubscriptionsResponse,
  Encoder,
  ExtensionObject,
  LocalizedText,
  MonitoredItemCreateRequest,
  MonitoringModeEnum,
  MonitoringParameters,
  type MessageTransport,
  NodeId,
  PublishRequest,
  PublishResponse,
  QualifiedName,
  ReadRequest,
  ReadResponse,
  ReadValueId,
  RequestHeader,
  SecureChannelChunkReader,
  SecureChannelChunkWriter,
  SecureChannelContext,
  SecureChannelFacade,
  SecureChannelMessageDecoder,
  SecureChannelMessageEncoder,
  SecureChannelTypeDecoder,
  SecureChannelTypeEncoder,
  ServiceError,
  SetMonitoringModeRequest,
  SetMonitoringModeResponse,
  SetTriggeringRequest,
  SetTriggeringResponse,
  SignatureData,
  StatusCode,
  SubscriptionAcknowledgement,
  TransferSubscriptionsRequest,
  TransferSubscriptionsResponse,
  TimestampsToReturnEnum,
  TcpConnectionHandler,
  TcpMessageDecoupler,
  TcpMessageInjector,
  UserTokenTypeEnum,
  registerBinaryDecoders,
  registerEncoders,
  registerTypeDecoders,
  ApplicationDescription,
  ApplicationTypeEnum,
} from 'opcjs-base'

// ── codec registration ────────────────────────────────────────────────────────

function makeCodecs(): { encoder: Encoder; decoder: Decoder } {
  const encoder = new Encoder()
  encoder.registerWriterFactory('binary', () => new BinaryWriter())
  registerEncoders(encoder)

  const decoder = new Decoder()
  decoder.registerReaderFactory('binary', (data: unknown) => new BinaryReader(data as Uint8Array))
  registerTypeDecoders(decoder)
  registerBinaryDecoders(decoder)

  return { encoder, decoder }
}

let requestHandle = 1

function makeRequestHeader(authToken?: NodeId): RequestHeader {
  const h = new RequestHeader()
  h.authenticationToken = authToken ?? new NodeId()
  h.requestHandle = requestHandle++
  h.timestamp = new Date()
  h.returnDiagnostics = 0
  h.auditEntryId = ''
  h.timeoutHint = 10_000
  h.additionalHeader = ExtensionObject.newEmpty()
  return h
}

/** A monitored item; what is not given has the default of {@link RawClient.createMonitoredItems}. */
export type ItemToMonitor = {
  nodeId: NodeId
  clientHandle: number
  attributeId?: number
  mode?: MonitoringModeEnum
  queueSize?: number
  discardOldest?: boolean
}

// ── RawClient ────────────────────────────────────────────────────────────────

export class RawClient {
  private sc?: SecureChannelFacade
  private transport?: MessageTransport
  private authToken?: NodeId
  private ownSessionId?: NodeId
  private anonymousPolicyId = 'anonymous'

  /** Identifies the Session publicly, unlike the {@link authenticationToken}. */
  get sessionId(): NodeId | undefined {
    return this.ownSessionId
  }

  /**
   * Secret that authorizes the requests of a Session. Set another one to act as an attacker who
   * tries to use a foreign Session.
   */
  get authenticationToken(): NodeId | undefined {
    return this.authToken
  }

  set authenticationToken(token: NodeId | undefined) {
    this.authToken = token
  }

  /**
   * Opens the transport, performs the OPC UA Hello/Ack handshake,
   * opens a SecureChannel, then creates and activates an anonymous session.
   *
   * @param options.activate - `false` leaves it to the test to activate the session.
   */
  async connect(endpointUrl: string, { activate = true } = {}): Promise<void> {
    const { encoder, decoder } = makeCodecs()

    // ── 1. Transport ───────────────────────────────────────────────────────
    const { transport, connect } = createClientTransport(endpointUrl)
    this.transport = transport
    await connect()

    // ── 2. SecureChannel pipeline ─────────────────────────────────────────
    const scContext = new SecureChannelContext(endpointUrl)

    const tcpInjector = new TcpMessageInjector()
    const tcpHandler = new TcpConnectionHandler(tcpInjector, scContext)
    const tcpDecoupler = new TcpMessageDecoupler(tcpHandler.onTcpMessage.bind(tcpHandler))

    const scMsgDecoder = new SecureChannelMessageDecoder(scContext)
    const scChunkReader = new SecureChannelChunkReader(scContext)
    const scTypeDecoder = new SecureChannelTypeDecoder(decoder)

    const scTypeEncoder = new SecureChannelTypeEncoder(encoder)
    const scChunkWriter = new SecureChannelChunkWriter(scContext)
    const scMsgEncoder = new SecureChannelMessageEncoder(scContext)

    // inbound
    transport.readable
      .pipeThrough(tcpDecoupler)
      .pipeTo(scMsgDecoder.writable)
    scMsgDecoder.readable.pipeTo(scChunkReader.writable)
    scChunkReader.readable.pipeTo(scTypeDecoder.writable)

    // outbound
    scTypeEncoder.readable.pipeTo(scChunkWriter.writable)
    scChunkWriter.readable.pipeTo(scMsgEncoder.writable)
    scMsgEncoder.readable.pipeTo(tcpInjector.writable)
    tcpInjector.readable.pipeTo(transport.writable)

    this.sc = new SecureChannelFacade(scContext, scTypeDecoder, scTypeEncoder)

    // ── 3. Hello / Ack ───────────────────────────────────────────────────────
    const connected = await tcpHandler.connect(endpointUrl)
    if (!connected) {
      throw new Error(`Hello/Ack handshake failed`)
    }

    // ── 4. OpenSecureChannel ─────────────────────────────────────────────────
    await this.sc.openSecureChannel()

    // ── 5. CreateSession + ActivateSession ───────────────────────────────────
    await this.createSession(endpointUrl)
    if (activate) {
      await this.activateSession()
    }
  }

  private async createSession(endpointUrl: string): Promise<void> {
    const clientDesc = new ApplicationDescription()
    clientDesc.applicationUri = 'urn:opcjs:testclient'
    clientDesc.productUri = 'urn:opcjs:testclient:product'
    clientDesc.applicationName = new LocalizedText(undefined, 'OpcJs TestClient')
    clientDesc.applicationType = ApplicationTypeEnum.Client
    clientDesc.gatewayServerUri = ''
    clientDesc.discoveryProfileUri = ''
    clientDesc.discoveryUrls = []

    const createReq = new CreateSessionRequest()
    createReq.requestHeader = makeRequestHeader()
    createReq.clientDescription = clientDesc
    createReq.serverUri = ''
    createReq.endpointUrl = endpointUrl
    createReq.sessionName = 'IntegrationTest'
    createReq.clientNonce = null
    createReq.clientCertificate = null
    createReq.requestedSessionTimeout = 60_000
    createReq.maxResponseMessageSize = 0

    const createResp = await this.sc!.issueServiceRequest(createReq) as CreateSessionResponse
    if (createResp.responseHeader?.serviceResult !== StatusCode.Good) {
      throw new Error(`CreateSession failed: ${createResp.responseHeader?.serviceResult}`)
    }

    this.authToken = createResp.authenticationToken as NodeId
    this.ownSessionId = createResp.sessionId
    // The policyId is chosen by the server, so take it from the endpoints it advertises.
    this.anonymousPolicyId = createResp.serverEndpoints
      .flatMap(endpoint => endpoint.userIdentityTokens ?? [])
      .find(policy => policy.tokenType === UserTokenTypeEnum.Anonymous)?.policyId ?? 'anonymous'
  }

  /** Creates a user identity token that the server has to accept. */
  createAnonymousToken(): AnonymousIdentityToken {
    const token = new AnonymousIdentityToken()
    token.policyId = this.anonymousPolicyId
    return token
  }

  /**
   * Activates the Session with the current {@link authenticationToken}.
   *
   * @param userIdentityToken - Default: the anonymous user.
   */
  async activateSession(
    userIdentityToken = ExtensionObject.newBinary(this.createAnonymousToken()),
  ): Promise<void> {
    // For SecurityPolicy None, clientSignature and userTokenSignature are empty (no crypto).
    const emptySignature = new SignatureData()

    const activateReq = new ActivateSessionRequest()
    activateReq.requestHeader = makeRequestHeader(this.authToken)
    activateReq.clientSignature = emptySignature
    activateReq.clientSoftwareCertificates = []
    activateReq.localeIds = []
    activateReq.userIdentityToken = userIdentityToken
    activateReq.userTokenSignature = emptySignature

    const activateResp = await this.sc!.issueServiceRequest(activateReq) as ActivateSessionResponse
    const serviceResult = activateResp.responseHeader?.serviceResult
    if (serviceResult !== StatusCode.Good) {
      throw new ServiceError(`ActivateSession failed: ${serviceResult}`, serviceResult)
    }
  }

  /**
   * Reads the Value attribute of one or more nodes.
   * Returns an array of `DataValue` (one per nodeId).
   */
  async read(
    nodeIds: NodeId[],
    timestampsToReturn = TimestampsToReturnEnum.Source,
    opts?: { indexRange?: string; maxAge?: number; attributeId?: number },
  ): Promise<DataValue[]> {
    const nodesToRead = nodeIds.map(nid => {
      const rvi = new ReadValueId()
      rvi.nodeId = nid
      rvi.attributeId = opts?.attributeId ?? 13 // Value
      rvi.indexRange = opts?.indexRange ?? ''
      rvi.dataEncoding = new QualifiedName(0, '')
      return rvi
    })

    const req = new ReadRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.maxAge = opts?.maxAge ?? 0
    req.timestampsToReturn = timestampsToReturn
    req.nodesToRead = nodesToRead

    const resp = await this.sc!.issueServiceRequest(req) as ReadResponse
    return resp.results ?? []
  }

  /**
   * Creates a subscription on the server and returns its assigned subscriptionId.
   */
  async createSubscription(opts?: {
    requestedPublishingInterval?: number
    requestedMaxKeepAliveCount?: number
    requestedLifetimeCount?: number
    maxNotificationsPerPublish?: number
    priority?: number
    publishingEnabled?: boolean
  }): Promise<number> {
    const req = new CreateSubscriptionRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.requestedPublishingInterval = opts?.requestedPublishingInterval ?? 100
    req.requestedMaxKeepAliveCount = opts?.requestedMaxKeepAliveCount ?? 10
    req.requestedLifetimeCount = opts?.requestedLifetimeCount ?? 30
    req.maxNotificationsPerPublish = opts?.maxNotificationsPerPublish ?? 100
    req.publishingEnabled = opts?.publishingEnabled ?? true
    req.priority = opts?.priority ?? 1
    const resp = await this.sc!.issueServiceRequest(req) as CreateSubscriptionResponse
    if (resp.responseHeader?.serviceResult !== StatusCode.Good) {
      throw new Error(
        `CreateSubscription failed: 0x${resp.responseHeader?.serviceResult.toString(16)}`,
      )
    }
    return resp.subscriptionId
  }

  /**
   * Creates monitored items for the Value attribute of the given nodes.
   */
  async createMonitoredItems(
    subscriptionId: number,
    items: ItemToMonitor[],
    timestampsToReturn = TimestampsToReturnEnum.Source,
  ): Promise<CreateMonitoredItemsResponse> {
    const itemsToCreate = items.map(it => {
      const rvi = new ReadValueId()
      rvi.nodeId = it.nodeId
      rvi.attributeId = it.attributeId ?? 13
      rvi.indexRange = ''
      rvi.dataEncoding = new QualifiedName(0, '')

      const params = new MonitoringParameters()
      params.clientHandle = it.clientHandle
      params.samplingInterval = 50
      params.filter = ExtensionObject.newEmpty()
      params.queueSize = it.queueSize ?? 1
      params.discardOldest = it.discardOldest ?? true

      const mic = new MonitoredItemCreateRequest()
      mic.itemToMonitor = rvi
      mic.monitoringMode = it.mode ?? MonitoringModeEnum.Reporting
      mic.requestedParameters = params
      return mic
    })

    const req = new CreateMonitoredItemsRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionId = subscriptionId
    req.timestampsToReturn = timestampsToReturn
    req.itemsToCreate = itemsToCreate
    return await this.sc!.issueServiceRequest(req) as CreateMonitoredItemsResponse
  }

  /** Sets the monitoring mode of the given items. */
  async setMonitoringMode(
    subscriptionId: number,
    monitoringMode: MonitoringModeEnum,
    monitoredItemIds: number[],
  ): Promise<SetMonitoringModeResponse> {
    const req = new SetMonitoringModeRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionId = subscriptionId
    req.monitoringMode = monitoringMode
    req.monitoredItemIds = monitoredItemIds
    return await this.sc!.issueServiceRequest(req) as SetMonitoringModeResponse
  }

  /** Adds and removes triggering links. */
  async setTriggering(
    subscriptionId: number,
    triggeringItemId: number,
    linksToAdd: number[],
    linksToRemove: number[] = [],
  ): Promise<SetTriggeringResponse> {
    const req = new SetTriggeringRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionId = subscriptionId
    req.triggeringItemId = triggeringItemId
    req.linksToAdd = linksToAdd
    req.linksToRemove = linksToRemove
    return await this.sc!.issueServiceRequest(req) as SetTriggeringResponse
  }

  /**
   * Sends a Publish request and returns the response.
   */
  async publish(acks: { subscriptionId: number; sequenceNumber: number }[] = []): Promise<PublishResponse> {
    const req = new PublishRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionAcknowledgements = acks.map(a => {
      const ack = new SubscriptionAcknowledgement()
      ack.subscriptionId = a.subscriptionId
      ack.sequenceNumber = a.sequenceNumber
      return ack
    })
    return await this.sc!.issueServiceRequest(req) as PublishResponse
  }

  /** Deletes the given subscriptions. */
  async deleteSubscriptions(subscriptionIds: number[]): Promise<DeleteSubscriptionsResponse> {
    const req = new DeleteSubscriptionsRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionIds = subscriptionIds
    return await this.sc!.issueServiceRequest(req) as DeleteSubscriptionsResponse
  }

  /** Moves subscriptions of other Sessions to this one. */
  async transferSubscriptions(subscriptionIds: number[], sendInitialValues = false): Promise<TransferSubscriptionsResponse> {
    const req = new TransferSubscriptionsRequest()
    req.requestHeader = makeRequestHeader(this.authToken)
    req.subscriptionIds = subscriptionIds
    req.sendInitialValues = sendInitialValues
    return await this.sc!.issueServiceRequest(req) as TransferSubscriptionsResponse
  }

  /** Closes the Session with the current {@link authenticationToken}, but not the connection. */
  async closeSession(): Promise<void> {
    const closeReq = new CloseSessionRequest()
    closeReq.requestHeader = makeRequestHeader(this.authToken)
    closeReq.deleteSubscriptions = true
    const closeResp = await this.sc!.issueServiceRequest(closeReq) as CloseSessionResponse
    const serviceResult = closeResp.responseHeader?.serviceResult
    if (serviceResult !== StatusCode.Good) {
      throw new ServiceError(`CloseSession failed: ${serviceResult}`, serviceResult)
    }
  }

  /**
   * Closes the session and disconnects from the server.
   */
  async disconnect(): Promise<void> {
    if (this.sc && this.authToken) {
      try {
        await this.closeSession()
      } catch {
        // Server-side teardown won't respond after close; ignore
      }
    }
    // An open channel closes the socket itself, after it has told the server.
    if (!this.sc?.close()) this.transport?.close()
    this.sc = undefined
    this.transport = undefined
    this.authToken = undefined
    this.ownSessionId = undefined
  }
}
