/** A server for tests that need Sessions, but no transport: it knows which ones are open. */
import {
  ActivateSessionRequest,
  ActivateSessionResponse,
  CallMethodResult,
  CallRequest,
  CallResponse,
  CancelRequest,
  CancelResponse,
  ChannelClosedError,
  ChannelSecurity,
  CloseSessionRequest,
  CloseSessionResponse,
  CreateMonitoredItemsRequest,
  CreateMonitoredItemsResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  CreateSubscriptionRequest,
  CreateSubscriptionResponse,
  EndpointDescription,
  type ILoggerFactory,
  type IOpcType,
  type ISecureChannel,
  MessageSecurityModeEnum,
  MonitoredItemCreateResult,
  NodeId,
  PublishRequest,
  ReadRequest,
  ReadResponse,
  RequestAbandonedError,
  type RequestHeader,
  RequestTimeoutError,
  ResponseHeader,
  ServiceError,
  StatusCode,
  UserTokenPolicy,
  UserTokenTypeEnum,
  WriteRequest,
  WriteResponse,
} from 'opcjs-base'
import { type Mock, vi } from 'vitest'

import { SECURITY_POLICY_NONE_URI } from '../src/securityConfiguration.js'

export const ENDPOINT_URL = 'opc.wss://test/opcua'
export const SUBSCRIPTION_ID = 7

type Handler = (request: IOpcType) => Promise<IOpcType>

export function withHeader<T extends { responseHeader: ResponseHeader }>(response: T): T {
  response.responseHeader = new ResponseHeader()
  response.responseHeader.serviceResult = StatusCode.Good
  return response
}

export function makeEndpoint(endpointUrl = ENDPOINT_URL): EndpointDescription {
  const policy = new UserTokenPolicy()
  policy.tokenType = UserTokenTypeEnum.Anonymous
  policy.policyId = 'anonymous'
  const endpoint = new EndpointDescription()
  endpoint.endpointUrl = endpointUrl
  endpoint.securityMode = MessageSecurityModeEnum.None
  endpoint.securityPolicyUri = SECURITY_POLICY_NONE_URI
  endpoint.userIdentityTokens = [policy]
  return endpoint
}

type Rejection = (error: Error) => void

/** Channel to the {@link FakeServer}, which behaves like a `SecureChannelFacade`. */
export class FakeChannel implements ISecureChannel {
  isClosed = false
  private connectionError: Error = new ChannelClosedError('The channel is closed')
  private lastResponse: Promise<unknown> = Promise.resolve()
  private readonly pending = new Set<Rejection>()

  constructor(
    private readonly server: FakeServer,
    readonly requestTimeoutMs: number,
  ) {}

  close = (): boolean => {
    this.isClosed = true
    for (const reject of this.pending) reject(new RequestAbandonedError())
    return false
  }

  /** The connection ends without the client having closed it. */
  lose(error: Error = new ChannelClosedError('connection lost')): void {
    this.isClosed = true
    this.connectionError = error
    for (const reject of this.pending) reject(error)
  }

  getSecurityPolicy = () => SECURITY_POLICY_NONE_URI
  getSecurity = () => ChannelSecurity.none
  getSecurityMode = () => MessageSecurityModeEnum.None
  getEndpointUrl = () => ENDPOINT_URL

  /** Requests are answered in the order in which they were sent. */
  issueServiceRequest = async (request: IOpcType): Promise<IOpcType> => {
    if (this.isClosed) throw this.connectionError
    this.server.requests.push(request)
    const response = this.lastResponse.then(() => this.server.handle(request))
    // Publish is answered whenever there is something to report, independent of other requests.
    if (!(request instanceof PublishRequest)) this.lastResponse = response.catch(() => undefined)

    const { timeoutHint } = getHeader(request)
    let timer: ReturnType<typeof setTimeout> | undefined
    let rejectPending: Rejection = () => undefined
    const failure = new Promise<never>((_resolve, reject) => {
      rejectPending = (error) => {
        clearTimeout(timer)
        reject(error)
      }
      if (timeoutHint > 0) {
        timer = setTimeout(() => reject(new RequestTimeoutError('No response')), timeoutHint)
      }
    })
    this.pending.add(rejectPending)
    try {
      return await Promise.race([response, failure])
    } finally {
      clearTimeout(timer)
      this.pending.delete(rejectPending)
    }
  }
}

function getHeader(request: IOpcType): RequestHeader {
  return (request as unknown as { requestHeader: RequestHeader }).requestHeader
}

export function createSilentLoggerFactory(): ILoggerFactory {
  return { getLogger: () => new Proxy({}, { get: () => () => undefined }) } as never
}

export class FakeServer {
  /** `authenticationToken`s of the open Sessions: `ns=0;i=101` for the first one, and so on. */
  readonly openSessions = new Set<string>()
  readonly cancelledFor: string[] = []
  readonly channels: FakeChannel[] = []
  readonly sockets: Record<'close' | 'terminate', Mock>[] = []
  readonly requests: IOpcType[] = []
  /** Timeout that the client is configured with. */
  requestTimeoutMs = 60_000
  onRead: Handler = async () => Object.assign(withHeader(new ReadResponse()), { results: [] })
  onWrite: Handler = async () =>
    Object.assign(withHeader(new WriteResponse()), { results: [StatusCode.Good] })
  onCall: Handler = async () => {
    const result = Object.assign(new CallMethodResult(), {
      statusCode: StatusCode.Good,
      outputArguments: [],
    })
    return Object.assign(withHeader(new CallResponse()), { results: [result] })
  }
  /** Answers only if there is something to report. */
  onPublish: Handler = () => new Promise(() => undefined)
  sessionEndpoint = makeEndpoint()
  onCreate: () => Promise<void> = async () => undefined
  onActivate: Handler = async () => withHeader(new ActivateSessionResponse())
  onClose?: Handler
  /** Sessions that own a subscription. */
  private readonly subscribers = new Set<string>()
  private sessionCount = 0

  openChannel(): FakeChannel {
    const channel = new FakeChannel(this, this.requestTimeoutMs)
    this.channels.push(channel)
    return channel
  }

  /** Replaces the opening of a connection to a real server. */
  openConnection() {
    const transport = { close: vi.fn(), terminate: vi.fn() }
    this.sockets.push(transport)
    return { sc: this.openChannel(), transport }
  }

  /** Deletes all subscriptions, as if their lifetime was over. */
  expireSubscriptions(): void {
    this.subscribers.clear()
  }

  get openChannels(): FakeChannel[] {
    return this.channels.filter(({ isClosed }) => !isClosed)
  }

  async handle(request: IOpcType): Promise<IOpcType> {
    if (request instanceof CreateSessionRequest) {
      await this.onCreate()
      const response = withHeader(new CreateSessionResponse())
      response.sessionId = NodeId.newNumeric(0, ++this.sessionCount)
      response.authenticationToken = NodeId.newNumeric(0, 100 + this.sessionCount)
      response.serverEndpoints = [this.sessionEndpoint]
      this.openSessions.add(response.authenticationToken.toString())
      return response
    }

    const token = getHeader(request).authenticationToken.toString()
    if (request instanceof CloseSessionRequest && this.onClose) return this.onClose(request)
    if (!this.openSessions.has(token)) {
      throw new ServiceError('unknown session', StatusCode.BadSessionIdInvalid)
    }
    if (request instanceof ActivateSessionRequest) return this.onActivate(request)
    if (request instanceof CloseSessionRequest) {
      this.openSessions.delete(token)
      return withHeader(new CloseSessionResponse())
    }
    if (request instanceof CancelRequest) {
      this.cancelledFor.push(token)
      return withHeader(new CancelResponse())
    }
    if (request instanceof ReadRequest) return this.onRead(request)
    if (request instanceof WriteRequest) return this.onWrite(request)
    if (request instanceof CallRequest) return this.onCall(request)
    if (request instanceof PublishRequest) {
      if (!this.subscribers.has(token)) {
        throw new ServiceError('no subscription', StatusCode.BadNoSubscription)
      }
      return this.onPublish(request)
    }
    if (request instanceof CreateSubscriptionRequest) {
      this.subscribers.add(token)
      return Object.assign(withHeader(new CreateSubscriptionResponse()), {
        subscriptionId: SUBSCRIPTION_ID,
        revisedPublishingInterval: request.requestedPublishingInterval,
        revisedMaxKeepAliveCount: request.requestedMaxKeepAliveCount,
        revisedLifetimeCount: request.requestedLifetimeCount,
      })
    }
    if (request instanceof CreateMonitoredItemsRequest) {
      const results = request.itemsToCreate.map(() => new MonitoredItemCreateResult())
      return Object.assign(withHeader(new CreateMonitoredItemsResponse()), { results })
    }
    throw new Error('unexpected request')
  }
}
