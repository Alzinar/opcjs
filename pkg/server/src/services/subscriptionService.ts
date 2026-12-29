import {
  CreateSubscriptionRequest,
  CreateSubscriptionResponse,
  DeleteSubscriptionsRequest,
  DeleteSubscriptionsResponse,
  type ILogger,
  ModifySubscriptionRequest,
  ModifySubscriptionResponse,
  type NodeId,
  PublishRequest,
  type PublishResponse,
  RepublishRequest,
  RepublishResponse,
  SetPublishingModeRequest,
  SetPublishingModeResponse,
  StatusCode,
  TransferSubscriptionsRequest,
  TransferSubscriptionsResponse,
  getLogger,
} from 'opcjs-base'

import type { Session } from '../sessions/session.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import { makeEmptyMessage } from '../subscription/publishRequestQueue.js'
import { makeResponseHeader } from './responseHeader.js'

/**
 * Handles the OPC UA Subscription Service Set (Part 4 §5.14):
 *  - CreateSubscription
 *  - ModifySubscription
 *  - DeleteSubscriptions
 *  - SetPublishingMode
 *  - Publish  (long-poll; returns a Promise that resolves when the server has
 *    a notification or keep-alive to send)
 *  - Republish (returns a retained NotificationMessage or `Bad_MessageNotAvailable`)
 *  - TransferSubscriptions
 *
 * The service does not touch transport — all responses are returned to the
 * dispatcher which forwards them through the secure channel.
 */
export class SubscriptionService {
  private readonly logger: ILogger

  constructor(private readonly subscriptionManager: SubscriptionManager) {
    this.logger = getLogger('services.SubscriptionService')
  }

  // ── CreateSubscription ────────────────────────────────────────────────

  createSubscription(
    request: CreateSubscriptionRequest,
    session: Session,
  ): CreateSubscriptionResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    if (!this.subscriptionManager.canCreateSubscription(session.authenticationToken)) {
      const refusal = new CreateSubscriptionResponse()
      refusal.responseHeader = makeResponseHeader(requestHandle, StatusCode.BadTooManySubscriptions)
      refusal.subscriptionId = 0
      refusal.revisedPublishingInterval = 0
      refusal.revisedLifetimeCount = 0
      refusal.revisedMaxKeepAliveCount = 0
      return refusal
    }
    const subscription = this.subscriptionManager.createSubscription({
      owner: session,
      requestedPublishingInterval: request.requestedPublishingInterval,
      requestedMaxKeepAliveCount: request.requestedMaxKeepAliveCount,
      requestedLifetimeCount: request.requestedLifetimeCount,
      maxNotificationsPerPublish: request.maxNotificationsPerPublish,
      publishingEnabled: request.publishingEnabled,
      priority: request.priority ?? 0,
    })

    const response = new CreateSubscriptionResponse()
    response.responseHeader = makeResponseHeader(requestHandle)
    response.subscriptionId = subscription.subscriptionId
    response.revisedPublishingInterval = subscription.revisedPublishingInterval
    response.revisedLifetimeCount = subscription.revisedLifetimeCount
    response.revisedMaxKeepAliveCount = subscription.revisedMaxKeepAliveCount

    this.logger.debug(
      `Created subscription ${subscription.subscriptionId} for session ${session.sessionId.toString()}`,
    )
    return response
  }

  // ── ModifySubscription ────────────────────────────────────────────────

  /**
   * Revises the requested parameters and re-arms the subscription's
   * publishing timer so the change takes effect immediately (Part 4
   * §5.14.3.1). Returns `Bad_SubscriptionIdInvalid` for unknown ids.
   */
  modifySubscription(
    request: ModifySubscriptionRequest,
    authToken: NodeId,
  ): ModifySubscriptionResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    const response = new ModifySubscriptionResponse()

    if (sub === undefined) {
      response.responseHeader = makeResponseHeader(
        requestHandle,
        StatusCode.BadSubscriptionIdInvalid,
      )
      return response
    }

    const revised = this.subscriptionManager.modifySubscription(
      sub,
      {
        publishingInterval: request.requestedPublishingInterval,
        maxKeepAliveCount: request.requestedMaxKeepAliveCount,
        lifetimeCount: request.requestedLifetimeCount,
      },
      request.maxNotificationsPerPublish,
      request.priority ?? 0,
    )
    response.responseHeader = makeResponseHeader(requestHandle)
    response.revisedPublishingInterval = revised.publishingInterval
    response.revisedLifetimeCount = revised.lifetimeCount
    response.revisedMaxKeepAliveCount = revised.maxKeepAliveCount
    return response
  }

  // ── DeleteSubscriptions ───────────────────────────────────────────────

  deleteSubscriptions(
    request: DeleteSubscriptionsRequest,
    authToken: NodeId,
  ): DeleteSubscriptionsResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const ids = request.subscriptionIds ?? []
    const results = ids.map(id => {
      const sub = this.subscriptionManager.getOwned(id, authToken)
      if (sub === undefined) return StatusCode.BadSubscriptionIdInvalid
      return this.subscriptionManager.deleteSubscription(id)
    })

    const response = new DeleteSubscriptionsResponse()
    response.responseHeader = makeResponseHeader(
      requestHandle,
      ids.length === 0 ? StatusCode.BadNothingToDo : StatusCode.Good,
    )
    response.results = results
    response.diagnosticInfos = []
    return response
  }

  // ── SetPublishingMode ─────────────────────────────────────────────────

  setPublishingMode(
    request: SetPublishingModeRequest,
    authToken: NodeId,
  ): SetPublishingModeResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const ids = request.subscriptionIds ?? []
    const enabled = request.publishingEnabled
    const results = ids.map(id => {
      const sub = this.subscriptionManager.getOwned(id, authToken)
      if (sub === undefined) return StatusCode.BadSubscriptionIdInvalid
      sub.setPublishingEnabled(enabled)
      return StatusCode.Good
    })

    const response = new SetPublishingModeResponse()
    response.responseHeader = makeResponseHeader(
      requestHandle,
      ids.length === 0 ? StatusCode.BadNothingToDo : StatusCode.Good,
    )
    response.results = results
    response.diagnosticInfos = []
    return response
  }

  // ── TransferSubscriptions ─────────────────────────────────────────────

  /** Moves Subscriptions of other Sessions of the same client to `session` (Part 4 §5.14.7). */
  transferSubscriptions(request: TransferSubscriptionsRequest, session: Session): TransferSubscriptionsResponse {
    const ids = request.subscriptionIds ?? []
    const response = new TransferSubscriptionsResponse()
    response.responseHeader = makeResponseHeader(
      request.requestHeader?.requestHandle ?? 0,
      ids.length === 0 ? StatusCode.BadNothingToDo : StatusCode.Good,
    )
    response.results = ids.map(id =>
      this.subscriptionManager.transferSubscription(id, session, request.sendInitialValues),
    )
    response.diagnosticInfos = []
    return response
  }

  // ── Publish (long-poll) ───────────────────────────────────────────────

  /**
   * Processes the acknowledgements at once, and returns a Promise for the response, which is sent
   * when a Subscription of the Session has a message for the client (Part 4 §5.14.5).
   *
   * @param channelId - Secure channel of the request, to give it up when the channel has ended.
   */
  publish(request: PublishRequest, authToken: NodeId, channelId = 0): Promise<PublishResponse> {
    const acknowledgementResults = (request.subscriptionAcknowledgements ?? []).map(
      ({ subscriptionId, sequenceNumber }) =>
        this.subscriptionManager.getOwned(subscriptionId, authToken)?.acknowledge(sequenceNumber) ??
        StatusCode.BadSubscriptionIdInvalid,
    )
    const { requestHandle = 0, timeoutHint = 0 } = request.requestHeader ?? {}
    return new Promise<PublishResponse>((resolve) => {
      this.subscriptionManager.publish(authToken, {
        requestHandle,
        channelId,
        // Without a hint, the client waits as long as it takes (Part 4 §7.32).
        expiresAt: timeoutHint > 0 ? Date.now() + timeoutHint : Infinity,
        acknowledgementResults,
        resolve,
      })
    })
  }

  // ── Republish ─────────────────────────────────────────────────────────

  /**
   * Returns the retained NotificationMessage identified by
   * `retransmitSequenceNumber` from the subscription's retransmission queue
   * (Part 4 §5.14.6). Returns `Bad_SubscriptionIdInvalid` if the subscription
   * is unknown or not owned by this session, and `Bad_MessageNotAvailable` if
   * the message has already been discarded or acknowledged.
   */
  republish(request: RepublishRequest, authToken: NodeId): RepublishResponse {
    const requestHandle = request.requestHeader?.requestHandle ?? 0
    const sub = this.subscriptionManager.getOwned(request.subscriptionId, authToken)
    const message = sub?.republish(request.retransmitSequenceNumber)

    let result = StatusCode.Good
    if (sub === undefined) {
      result = StatusCode.BadSubscriptionIdInvalid
    } else if (message === undefined) {
      result = StatusCode.BadMessageNotAvailable
    }
    const response = new RepublishResponse()
    response.responseHeader = makeResponseHeader(requestHandle, result)
    // The binary encoder needs a message even if there is none.
    response.notificationMessage = message ?? makeEmptyMessage()
    return response
  }
}
