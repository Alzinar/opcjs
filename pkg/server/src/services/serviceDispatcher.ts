import {
  ActivateSessionRequest,
  BrowseNextRequest,
  BrowseRequest,
  CallRequest,
  ChannelSecurity,
  CloseSessionRequest,
  CreateMonitoredItemsRequest,
  CreateSessionRequest,
  CreateSubscriptionRequest,
  DeleteMonitoredItemsRequest,
  DeleteSubscriptionsRequest,
  FindServersRequest,
  GetEndpointsRequest,
  ModifyMonitoredItemsRequest,
  ModifySubscriptionRequest,
  NodeId,
  PublishRequest,
  ReadRequest,
  RegisterNodesRequest,
  RepublishRequest,
  SetMonitoringModeRequest,
  SetPublishingModeRequest,
  SetTriggeringRequest,
  StatusCode,
  TransferSubscriptionsRequest,
  TranslateBrowsePathsToNodeIdsRequest,
  UnregisterNodesRequest,
  WriteRequest,
  getLogger,
} from 'opcjs-base'
import type { IOpcType, ILogger, ResponseHeader } from 'opcjs-base'

import { DEFAULT_SERVER_LIMITS, type ServerLimits } from '../configuration/serverLimits.js'
import type { ServerDiagnostics } from '../diagnostics/serverDiagnostics.js'
import { SessionError } from '../sessions/sessionManager.js'
import type { SessionManager } from '../sessions/sessionManager.js'
import type { AttributeService } from './attributeService.js'
import type { DiscoveryService } from './discoveryService.js'
import type { MethodService } from './methodService.js'
import type { MonitoredItemService } from './monitoredItemService.js'
import { hasNothingToDo, hasTooManyOperations } from './operationLimits.js'
import { makeServiceFault } from './responseHeader.js'
import { applyReturnDiagnostics } from './returnDiagnostics.js'
import type { SessionService } from './sessionService.js'
import type { SubscriptionService } from './subscriptionService.js'
import type { ViewService } from './viewService.js'

/**
 * Routes decoded OPC UA service requests to the appropriate handler.
 *
 * Enforces the Session General Service Behaviour (OPC UA Part 4 §5.6.1):
 * - `GetEndpoints`, `FindServers` and `CreateSession` require no session.
 * - `ActivateSession` and `CloseSession` require the session to *exist* but not yet be active.
 * - All other services validate a fully activated session before dispatching.
 *
 * On session errors a `ServiceFault` is returned in-band so the transport
 * always receives a valid encodable response.
 *
 * @see OPC UA Part 4 §5.2 & §5.6.1
 */
export class ServiceDispatcher {
  private readonly logger: ILogger

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly sessionSvc: SessionService,
    private readonly attributeSvc: AttributeService,
    private readonly discoverySvc: DiscoveryService,
    private readonly subscriptionSvc: SubscriptionService,
    private readonly monitoredItemSvc: MonitoredItemService,
    private readonly viewSvc: ViewService,
    /** Optional: without it, the Call service is not supported. */
    private readonly methodSvc?: MethodService,
    private readonly limits: Readonly<ServerLimits> = DEFAULT_SERVER_LIMITS,
    private readonly diagnostics?: ServerDiagnostics,
  ) {
    this.logger = getLogger('services.ServiceDispatcher')
  }

  /**
   * Dispatches `request` to the correct service handler.
   *
   * @param request - Fully-decoded OPC UA request object
   * @param channelId - Secure-channel ID the request arrived on
   * @param security - Policy, mode and certificates of that channel
   * @param clientAddress - Network address of the client, if it is known
   */
  async dispatch(
    request: IOpcType,
    channelId: number,
    security = ChannelSecurity.none,
    clientAddress?: string,
  ): Promise<IOpcType> {
    const authToken = extractAuthToken(request)
    const session = authToken && this.diagnostics && this.sessionManager.getSession(authToken)
    const finish = this.diagnostics?.startRequest(request, session)
    try {
      const response = await this.route(request, channelId, security, clientAddress)
      applyReturnDiagnostics(request, response)
      finish?.(extractServiceResult(response))
      return response
    } catch (err) {
      if (err instanceof SessionError) {
        const fault = makeServiceFault(extractRequestHandle(request), err.statusCode, err.message)
        applyReturnDiagnostics(request, fault)
        finish?.(err.statusCode)
        return fault
      }
      finish?.(StatusCode.BadUnexpectedError)
      throw err
    }
  }

  private async route(
    request: IOpcType,
    channelId: number,
    security: ChannelSecurity,
    clientAddress: string | undefined,
  ): Promise<IOpcType> {
    // Session-less discovery and session-creation paths.
    if (request instanceof GetEndpointsRequest) {
      return await this.discoverySvc.getEndpoints(request)
    }
    if (request instanceof FindServersRequest) {
      return this.discoverySvc.findServers(request)
    }
    if (request instanceof CreateSessionRequest) {
      return await this.sessionSvc.createSession(request, channelId, security)
    }
    // ActivateSession: session must exist but need not be activated yet.
    if (request instanceof ActivateSessionRequest) {
      return await this.sessionSvc.activateSession(request, channelId, security, clientAddress)
    }

    // All remaining services require a valid session.
    const authToken = extractAuthToken(request)
    if (authToken == null) {
      this.logger.warn(`${request.constructor.name}: missing authenticationToken`)
      return makeServiceFault(0, StatusCode.BadSessionIdInvalid)
    }

    if (request instanceof CloseSessionRequest) {
      // Also ends a session that was never activated, e.g. because the login was rejected.
      this.sessionManager.validateSessionOwner(authToken, channelId)
    } else {
      this.sessionManager.validateSession(authToken, channelId)
    }
    this.sessionManager.touchSession(authToken)

    if (isRequestStale(request)) {
      return makeServiceFault(extractRequestHandle(request), StatusCode.BadTimeout)
    }
    if (hasTooManyOperations(request, this.limits)) {
      return makeServiceFault(extractRequestHandle(request), StatusCode.BadTooManyOperations)
    }
    if (hasNothingToDo(request)) {
      return makeServiceFault(extractRequestHandle(request), StatusCode.BadNothingToDo)
    }

    if (request instanceof CloseSessionRequest) {
      return this.sessionSvc.closeSession(request)
    }
    if (request instanceof ReadRequest) {
      // Session is guaranteed valid after validateSession above.
      const session = this.sessionManager.validateSession(authToken)
      return this.attributeSvc.read(request, session)
    }
    if (request instanceof WriteRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.attributeSvc.write(request, session)
    }
    if (request instanceof BrowseRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.viewSvc.browse(request, session)
    }
    if (request instanceof BrowseNextRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.viewSvc.browseNext(request, session)
    }
    if (request instanceof TranslateBrowsePathsToNodeIdsRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.viewSvc.translateBrowsePathsToNodeIds(request, session)
    }
    if (request instanceof RegisterNodesRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.viewSvc.registerNodes(request, session)
    }
    if (request instanceof UnregisterNodesRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.viewSvc.unregisterNodes(request, session)
    }
    if (request instanceof CallRequest && this.methodSvc !== undefined) {
      const session = this.sessionManager.validateSession(authToken)
      return await this.methodSvc.call(request, session)
    }
    if (request instanceof CreateSubscriptionRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.subscriptionSvc.createSubscription(request, session)
    }
    if (request instanceof ModifySubscriptionRequest) {
      return this.subscriptionSvc.modifySubscription(request, authToken)
    }
    if (request instanceof DeleteSubscriptionsRequest) {
      return this.subscriptionSvc.deleteSubscriptions(request, authToken)
    }
    if (request instanceof SetPublishingModeRequest) {
      return this.subscriptionSvc.setPublishingMode(request, authToken)
    }
    if (request instanceof PublishRequest) {
      return this.subscriptionSvc.publish(request, authToken, channelId)
    }
    if (request instanceof RepublishRequest) {
      return this.subscriptionSvc.republish(request, authToken)
    }
    if (request instanceof TransferSubscriptionsRequest) {
      const session = this.sessionManager.validateSession(authToken)
      return this.subscriptionSvc.transferSubscriptions(request, session)
    }
    if (request instanceof CreateMonitoredItemsRequest) {
      return this.monitoredItemSvc.createMonitoredItems(request, authToken)
    }
    if (request instanceof ModifyMonitoredItemsRequest) {
      return this.monitoredItemSvc.modifyMonitoredItems(request, authToken)
    }
    if (request instanceof DeleteMonitoredItemsRequest) {
      return this.monitoredItemSvc.deleteMonitoredItems(request, authToken)
    }
    if (request instanceof SetMonitoringModeRequest) {
      return this.monitoredItemSvc.setMonitoringMode(request, authToken)
    }
    if (request instanceof SetTriggeringRequest) {
      return this.monitoredItemSvc.setTriggering(request, authToken)
    }

    this.logger.warn(`Unhandled request type: ${request.constructor.name}`)
    return makeServiceFault(extractRequestHandle(request), StatusCode.BadServiceUnsupported)
  }
}

// ── module-level helpers ───────────────────────────────────────────────────

type RequestLike = {
  requestHeader?: {
    authenticationToken?: NodeId
    requestHandle?: number
    timestamp?: Date
    timeoutHint?: number
  }
}

function extractAuthToken(request: IOpcType): NodeId | undefined {
  return (request as RequestLike).requestHeader?.authenticationToken
}

function extractServiceResult(response: IOpcType): StatusCode {
  return (response as { responseHeader?: ResponseHeader }).responseHeader?.serviceResult ?? StatusCode.Good
}

function extractRequestHandle(request: IOpcType): number {
  return (request as RequestLike).requestHeader?.requestHandle ?? 0
}

/**
 * Session General Service Behaviour (OPC UA Part 4 §5.6.1): if the request
 * has already sat longer than its `timeoutHint` (milliseconds) since it was
 * timestamped by the client, the server rejects it instead of processing it.
 * A `timeoutHint` of 0 (or absent) means "no timeout".
 */
function isRequestStale(request: IOpcType): boolean {
  const header = (request as RequestLike).requestHeader
  if (header?.timeoutHint == null || header.timeoutHint <= 0 || header.timestamp == null) {
    return false
  }
  const elapsedMs = Date.now() - header.timestamp.getTime()
  return elapsedMs > header.timeoutHint
}
