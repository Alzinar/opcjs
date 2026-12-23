/** A server for tests that need Sessions, but no transport: it knows which ones are open. */
import {
  ActivateSessionRequest,
  ActivateSessionResponse,
  CancelRequest,
  CancelResponse,
  ChannelSecurity,
  CloseSessionRequest,
  CloseSessionResponse,
  CreateSessionRequest,
  CreateSessionResponse,
  EndpointDescription,
  type IOpcType,
  type ISecureChannel,
  MessageSecurityModeEnum,
  NodeId,
  ReadRequest,
  ReadResponse,
  ResponseHeader,
  ServiceError,
  StatusCode,
  UserTokenPolicy,
  UserTokenTypeEnum,
} from 'opcjs-base'

import { SECURITY_POLICY_NONE_URI } from '../src/securityConfiguration.js'

export const ENDPOINT_URL = 'opc.wss://test/opcua'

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

/** Channel to the {@link FakeServer}. Like a real one, it answers nothing once it is closed. */
export class FakeChannel implements ISecureChannel {
  isClosed = false
  private lastResponse: Promise<unknown> = Promise.resolve()

  constructor(private readonly server: FakeServer) {}

  close = (): void => {
    this.isClosed = true
  }
  getSecurityPolicy = () => SECURITY_POLICY_NONE_URI
  getSecurity = () => ChannelSecurity.none
  getSecurityMode = () => MessageSecurityModeEnum.None
  getEndpointUrl = () => ENDPOINT_URL

  /** Requests are answered in the order in which they were sent. */
  issueServiceRequest = (request: IOpcType): Promise<IOpcType> => {
    if (this.isClosed) return Promise.reject(new Error('The channel is closed'))
    const response = this.lastResponse.then(() => this.server.handle(request))
    this.lastResponse = response.catch(() => undefined)
    return new Promise((resolve, reject) => {
      response.then(
        (value) => this.isClosed || resolve(value),
        (error) => this.isClosed || reject(error),
      )
    })
  }
}

export class FakeServer {
  /** `authenticationToken`s of the open Sessions: `ns=0;i=101` for the first one, and so on. */
  readonly openSessions = new Set<string>()
  readonly cancelledFor: string[] = []
  readonly channels: FakeChannel[] = []
  sessionEndpoint = makeEndpoint()
  onCreate: () => Promise<void> = async () => undefined
  onActivate: Handler = async () => withHeader(new ActivateSessionResponse())
  onClose?: Handler
  private sessionCount = 0

  openChannel(): FakeChannel {
    const channel = new FakeChannel(this)
    this.channels.push(channel)
    return channel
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

    const token = (
      request as unknown as { requestHeader: { authenticationToken: NodeId } }
    ).requestHeader.authenticationToken.toString()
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
    if (request instanceof ReadRequest) {
      const response = withHeader(new ReadResponse())
      response.results = []
      return response
    }
    throw new Error('unexpected request')
  }
}
