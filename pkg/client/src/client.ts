import {
  NodeId,
  ISecureChannel,
  SecureChannelFacade,
  initLoggerProvider,
  getLogger,
  CallMethodRequest,
  Variant,
  BrowseDescription,
  BrowseDirectionEnum,
  BrowseResultMaskEnum,
  ReferenceDescription,
  LocalizedText,
  ILogger,
  ServerStateEnum,
  type ServerStatusDataType,
  type EndpointDescription,
  type CertificateKeyType,
  type ICertificateStore,
  ChannelSecurity,
  createDefaultCertificateStore,
  type ExtensionObject,
  findSecurityPolicy,
  MAX_TIMER_DELAY_MS,
  type MessageTransport,
  ServiceError,
  StatusCode,
  StatusCodeToString,
} from 'opcjs-base'

import { ConnectionAttempts } from './connectionAttempts.js'
import type { DisconnectOptions } from './disconnectOptions.js'
import {
  isConnectionLost,
  isOutcomeUnknown,
  isServerHalted,
  isSessionInvalid,
  isTemporary,
  needsNewConnection,
  toUnknownOutcome,
} from './failures.js'
import { HelloRejectedError } from './helloRejectedError.js'
import { ReconnectDelay } from './reconnectDelay.js'
import {
  callApplication,
  type RecoveryFailure,
  RecoveryFailureReporter,
} from './recoveryFailure.js'
import { SharedOperation } from './sharedOperation.js'
import {
  closeTransportConnection,
  openTransportConnection,
  type TransportConnection,
} from './transportConnection.js'
import { waitAtMost } from './waitAtMost.js'
import { SessionHandler } from './sessions/sessionHandler.js'
import { Session } from './sessions/session.js'
import { SessionInvalidError } from './sessions/sessionInvalidError.js'
import {
  createChannelSecurity,
  isSecurityRequired,
  isUnsecured,
  selectSecuredEndpoint,
} from './endpointSecurity.js'
import { hasConfiguredCertificates, OwnIdentities } from './ownIdentities.js'
import { SECURITY_POLICY_NONE_URI } from './securityConfiguration.js'
import { AttributeService } from './services/attributeService.js'
import { ReadValueResult } from './readValueResult.js'
import { SubscriptionHandler } from './subscription/subscriptionHandler.js'
import { SubscriptionService } from './services/subscriptionService.js'
import type { Subscription } from './subscription/subscription.js'
import type { ValueSubscriptionCallback } from './subscription/subscriptionHandlerEntry.js'
import type { EventSubscriptionOptions, SubscriptionOptions } from './subscription/subscriptionOptions.js'
import { MonitoredItemService } from './services/monitoredItemService.js'
import { UserIdentity } from './userIdentity.js'
import { ConfigurationClient } from './configuration/configurationClient.js'
import { MethodService } from './services/methodService.js'
import { CallMethodResult } from './method/callMethodResult.js'
import { BrowseService } from './services/browseService.js'
import { PermissionReader } from './services/permissionReader.js'
import type { NodePermissions } from './nodePermissions.js'
import { BrowseNodeResult } from './browseNodeResult.js'
import { CallMethodArgument } from './method/callMethodArgument.js'
import type { RequestOptions } from './requestOptions.js'
import { lastAssignedHandle, nextRequestHandle } from './services/serviceBase.js'
import { NamespaceTable } from './namespaceTable.js'
import type { SelectionList } from './selectionList.js'
import { DiscoveryService } from './services/discoveryService.js'
import { isRemoteNode } from './remoteNode.js'

/** NodeId of Server_ServerStatus (ns=0, i=2256) — a cheap server-side read used for session keep-alive. */
const SERVER_STATUS_NODE_ID = NodeId.newNumeric(0, 2256)
/** NodeId of Server.NamespaceArray (ns=0, i=2255) — tracked to implement Session Client Renew NodeIds. */
const NAMESPACE_ARRAY_NODE_ID = NodeId.newNumeric(0, 2255)
/** NodeId of Server/EstimatedReturnTime. */
const ESTIMATED_RETURN_TIME_NODE_ID = NodeId.newNumeric(0, 12885)
/** OPC UA HasProperty reference type (ns=0, i=46). Used to find property nodes. */
const HAS_PROPERTY_REF_TYPE_ID = NodeId.newNumeric(0, 46)
/**
 * OPC UA MinDateTime decoded as a JS Date timestamp (ms since Unix epoch).
 * As EstimatedReturnTime, it means that the server knows no estimate (OPC UA Part 5, Section 9.4).
 */
const OPC_UA_MIN_DATE_TIME_MS = -11_644_473_600_000
/** How long closing a connection may wait for the server, in milliseconds. */
const CLOSE_TIMEOUT_MS = 5_000

export class Client {
  private endpointUrl: string
  private attributeService?: AttributeService
  private methodService?: MethodService
  private browseService?: BrowseService
  private session?: Session
  private subscriptionHandler?: SubscriptionHandler
  private logger: ILogger
  // Stored after connect() so that refreshSession() and disconnect() can use them.
  private secureChannel?: ISecureChannel
  private secureChannelFacade?: SecureChannelFacade
  private transport?: MessageTransport
  private sessionHandler?: SessionHandler
  private keepAliveTimer?: ReturnType<typeof setInterval>
  // Resolved once on first connect() ("checked on startup") and reused across reconnects;
  // see resolveCertificateStore().
  private certificateStore?: ICertificateStore
  /** Endpoint passed to connect(); reused when the channel is opened again. */
  private selectedEndpoint?: EndpointDescription
  /** Result of the last getEndpoints() call, compared with the endpoints of the session. */
  private discoveredEndpoints?: EndpointDescription[]
  /** Set to true from a shutdown announcement until its reconnect begins, to avoid duplicates. */
  private shutdownReconnectPending = false
  /** Runs until the next reconnect that the client makes on its own. */
  private reconnectTimer?: ReturnType<typeof setTimeout>
  private reconnectDelay: ReconnectDelay
  /**
   * Attempts to connect since the last connect(). Stopped by disconnect(), so that a reconnect still
   * under way does not open a new session, and when the server keeps rejecting the connection.
   */
  private connectionAttempts = new ConnectionAttempts()
  /**
   * End operations that do not belong to the current connection: calls of `getEndpoints()`, and the
   * closing of earlier connections. Only a forced disconnect calls them.
   */
  private readonly aborts = new Set<(reason: Error) => void>()
  /** Several reconnects at a time would take the Session away from each other's channel. */
  private readonly sharedReconnect = new SharedOperation()
  /** Several new Sessions at a time would stay open on the server, except for the last one. */
  private readonly sharedSessionRefresh = new SharedOperation()
  /** The connect() call under way. Requests wait for it instead of opening their own connection. */
  private connecting?: Promise<void>
  /**
   * Creation or activation of a Session under way. If the attempts are stopped, it ends within a
   * limited time and closes what is not needed any more.
   */
  private establishingSession?: Promise<void>
  /** Closing of all connections so far. */
  private closing?: Promise<void>
  /**
   * The client makes no more reconnects on its own, as the server refused it for good or announced
   * that it will not come back. Reset when connect() or a request of the application has opened a new
   * connection after all.
   */
  private hasGivenUp = false
  private readonly recoveryFailures = new RecoveryFailureReporter(() => this.onRecoveryFailed)
  /** Most recently read NamespaceArray from the server (Session Client Renew NodeIds). */
  private namespaceTable?: NamespaceTable

  /**
   * Called whenever the server's NamespaceArray changes after a session (re-)establishment
   * (OPC UA Part 4, Section 5.7.1 — Session Client Renew NodeIds conformance unit).
   *
   * Use `oldTable.remapNodeId(nodeId, newTable)` to recalculate cached NodeIds.
   *
   * @example
   * ```ts
   * client.onNamespaceTableChanged = (oldTable, newTable) => {
   *   cachedNodeId = oldTable.remapNodeId(cachedNodeId, newTable)
   * }
   * ```
   */
  onNamespaceTableChanged?: (oldTable: NamespaceTable, newTable: NamespaceTable) => void

  /**
   * Called as soon as a server shutdown announcement is detected — via the keep-alive read
   * seeing `ServerStatus/State = Shutdown` or a subscription `StatusChangeNotification` with
   * `BadShutdown` / `BadServerHalted` (OPC UA Part 4, §5.13.6.2 — Session Client Detect
   * Shutdown conformance unit).
   *
   * Fires once per shutdown announcement, before `EstimatedReturnTime` is read and a
   * reconnect is scheduled.
   *
   * @example
   * ```ts
   * client.onServerShutdown = () => {
   *   console.warn('Server is shutting down; a reconnect will be attempted automatically.')
   * }
   * ```
   */
  onServerShutdown?: () => void

  /**
   * Called when something is lost that the client does not restore on its own:
   *
   * - `affected: 'connection'`: the client has stopped reconnecting, because the server refused it
   *   for good (e.g. the login or the certificate), or rejected the connection 10 times in a row.
   *   Refusals that may be temporary, e.g. `BadTooManySessions`, do not end the reconnects. Called
   *   once each time the client stops; the next request still tries to connect once.
   * - `affected: 'subscriptions'`: the server does not have these subscriptions any more, did not
   *   transfer them to a new Session of the client, or does not report anything for them. The
   *   connection itself works, or is being restored.
   *
   * It is not called after `disconnect()`, nor if `connect()` itself fails. `connect()` and
   * `subscribe()` may be called from within the callback. Without a callback, the client logs an
   * error.
   *
   * @example
   * ```ts
   * client.onRecoveryFailed = (failure) => {
   *   if (failure.affected === 'connection') showError(failure.error)
   *   else void subscribeAgain()
   * }
   * ```
   */
  onRecoveryFailed?: (failure: RecoveryFailure) => void

  /**
   * Called when the client has created a subscription again because the server had lost it, e.g. after a
   * restart. `subscription` is the object that `subscribe()` has returned, with a new `subscriptionId`.
   *
   * The values are reported again, but events that occurred in the meantime are missing. Nodes that the
   * server does not monitor any more are in `failedItems`.
   *
   * @example
   * ```ts
   * client.onSubscriptionRestored = (subscription) => {
   *   if (subscription === alarms) void alarms.conditionRefresh()
   * }
   * ```
   */
  onSubscriptionRestored?: (subscription: Subscription) => void

  getSession(): Session {
    if (!this.session) {
      throw new Error('No session available')
    }
    return this.session
  }

  /**
   * (Re-)initialises all session-scoped services from the current `this.session`.
   * Called both after the initial `connect()` and after a session refresh.
   */
  private initServices(): void {
    const authToken = this.session!.getAuthToken()
    const sc = this.secureChannel!
    this.attributeService = new AttributeService(authToken, sc)
    this.methodService = new MethodService(authToken, sc)
    this.browseService = new BrowseService(authToken, sc)

    const newSubService = new SubscriptionService(authToken, sc)
    const newMonService = new MonitoredItemService(authToken, sc)

    if (this.subscriptionHandler?.hasEntries()) {
      // Reuse the existing handler so registered callbacks, server-assigned subscription IDs,
      // and monitored-item handles are preserved across a channel reconnect.  Only replace
      // the underlying service objects that are bound to the (now-dead) old channel.
      this.subscriptionHandler.updateServices(newSubService, newMonService, this.methodService)
    } else {
      this.subscriptionHandler = new SubscriptionHandler(
        newSubService,
        newMonService,
        undefined,
        this.methodService,
        this.configuration.requestTimeoutMs,
      )
    }

    // Wire callbacks on the handler (fresh or reused).
    this.subscriptionHandler.onShutdown = () => this.handleServerShutdownDetected()
    // Wire the publish-error callback so a dead publish loop triggers a reconnect.
    this.subscriptionHandler.onPublishError = () => this.handlePublishLoopError()
    this.subscriptionHandler.onSubscriptionsLost = (subscriptionIds, error) =>
      this.recoveryFailures.report({ affected: 'subscriptions', subscriptionIds, error })
    this.subscriptionHandler.onSubscriptionRestored = (subscription) => this.onSubscriptionRestored?.(subscription)

    // Refresh the NamespaceArray after every session (re-)establishment. Only restoring
    // subscriptions waits for it.
    const refresh = this.refreshNamespaceTable()
    this.subscriptionHandler.getNamespaceTable = async () => {
      await refresh
      return this.namespaceTable
    }
  }

  /**
   * Reads `Server.NamespaceArray` (ns=0, i=2255) and updates the stored
   * `NamespaceTable`. When the table changes compared to the previous read the
   * `onNamespaceTableChanged` callback is fired so the application can remap
   * any cached NodeIds (OPC UA Part 4, Section 5.7.1 — Session Client Renew
   * NodeIds conformance unit).
   *
   * Errors are logged as warnings and do not propagate to the caller.
   */
  private async refreshNamespaceTable(): Promise<void> {
    if (!this.attributeService) return
    try {
      const results = await this.attributeService.ReadValue([NAMESPACE_ARRAY_NODE_ID])
      // AttributeService returns DataValue.value which is a Variant; the actual
      // namespace URI array lives one level deeper inside Variant.value.
      const variant = results[0]?.value as { value?: unknown } | undefined
      const uris = variant?.value
      if (!Array.isArray(uris)) {
        this.logger.warn('NamespaceArray read returned an unexpected value; skipping table update.')
        return
      }
      const newTable = new NamespaceTable(uris as string[])
      const oldTable = this.namespaceTable
      this.namespaceTable = newTable
      if (oldTable !== undefined && !oldTable.equals(newTable)) {
        this.logger.info('NamespaceArray changed; notifying application to renew NodeIds.')
        this.onNamespaceTableChanged?.(oldTable, newTable)
      }
    } catch (err) {
      this.logger.warn('NamespaceArray read failed; namespace table not updated:', err)
    }
  }

  /**
   * Returns the most recently read `NamespaceTable` for this session.
   *
   * Available after `connect()` completes (the table is read as part of session
   * establishment). Returns `undefined` before the first successful read.
   */
  getNamespaceTable(): NamespaceTable | undefined {
    return this.namespaceTable
  }

  /**
   * Executes `fn`. If that fails because the connection was lost or the Session has expired, it
   * restores both and executes `fn` once more: it activates the Session again on a new channel, or
   * creates a new one if the server does not know it any more (OPC UA Part 4, Section 6.7).
   *
   * A request that changes something must not be executed twice, though. Unless `isRepeatable` is
   * set, `fn` is only executed again if the first request provably had no effect: it was never sent,
   * or the server answered that there is no Session for it. If the outcome is unknown, this method
   * fails with a `RequestAbandonedError`, and the client reconnects in the background.
   *
   * A request that the server does not answer in time is never executed again: it may still be
   * processed. The same goes for one that the server refused, since it would do so again.
   *
   * While `connect()` is under way, `fn` is only executed after it; if it fails, so does this method.
   * Without a `connect()` that was successful, it fails at once.
   *
   * @param isRepeatable - Whether executing `fn` twice does no harm. Only set it for services that
   *   the specification defines without any effect on the server.
   */
  private async withSessionRefresh<T>(
    fn: () => Promise<T>,
    { isRepeatable = false } = {},
  ): Promise<T> {
    if (this.connecting) await this.connecting
    const attempts = this.connectionAttempts
    attempts.throwIfStopped()
    // All services exist from connect() to disconnect(), also while the connection is replaced.
    if (!this.attributeService) {
      throw new Error('Not connected: call connect() before sending requests')
    }
    try {
      return await this.runWithRecovery(attempts, fn, isRepeatable)
    } catch (error) {
      // If the application disconnected, or the client gave up, any other error only follows from it.
      const reason = attempts.stopReason ?? error
      throw !isRepeatable && isOutcomeUnknown(error) ? toUnknownOutcome(reason as Error) : reason
    }
  }

  private async runWithRecovery<T>(
    attempts: ConnectionAttempts,
    fn: () => Promise<T>,
    isRepeatable: boolean,
  ): Promise<T> {
    const session = this.session
    try {
      return await this.runOnce(fn, isRepeatable)
    } catch (error) {
      if (!isRepeatable && isOutcomeUnknown(error)) throw error
      attempts.throwIfStopped()
      if (!needsNewConnection(error)) throw error

      // Another request may have noticed the same problem and solved it in the meantime. Replacing
      // the Session once more would leave the current one open on the server.
      const isRecovered = this.session !== undefined && this.session !== session
      if (!isRecovered) await this.recoverFrom(error)
    }
    // Only once: if it fails again, the error propagates.
    attempts.throwIfStopped()
    this.logger.info('Retrying operation.')
    return this.runOnce(fn, isRepeatable)
  }

  /** Executes `fn`, and restores the connection in the background if nobody else does. */
  private async runOnce<T>(fn: () => Promise<T>, isRepeatable: boolean): Promise<T> {
    const session = this.session
    try {
      return await fn()
    } catch (error) {
      if (!isRepeatable && isOutcomeUnknown(error) && this.session === session) {
        this.reconnectInBackground('a request was interrupted')
      }
      throw error
    }
  }

  /** Continues with everything the client does on its own, on a connection that was replaced. */
  private resumeWork(): void {
    this.stopTimers()
    this.hasGivenUp = false
    this.reconnectDelay.start()
    this.initServices()
    // initServices() preserves entries and updates service references.
    // Restart the loop so notifications resume on the re-established channel.
    this.subscriptionHandler?.restartPublishLoop()
    this.startKeepAlive()
  }

  /** Establishes a usable Session after a request failed with `error`. */
  private async recoverFrom(error: unknown): Promise<void> {
    // Without a session handler, the channel is gone as well.
    if (error instanceof SessionInvalidError && this.sessionHandler) {
      this.logger.info(`Session invalid (${error.statusCode.toString(16)}), refreshing session...`)
      const { sessionHandler, connectionAttempts } = this
      await this.sharedSessionRefresh.run(() =>
        this.trackSession(this.refreshSession(sessionHandler, connectionAttempts)),
      )
      return
    }

    this.logger.info('Service call failed, attempting channel reconnect and session reactivation...')
    try {
      await this.recoverConnection()
    } catch (reconnectError) {
      // The original error is more meaningful to the caller, unless the client gave up for good.
      throw reconnectError instanceof HelloRejectedError ? reconnectError : error
    }
  }

  /**
   * Replaces a Session that the server no longer knows, on the same channel. If the attempts are
   * stopped in the meantime, `closeConnection()` closes the new Session as well.
   */
  private async refreshSession(
    sessionHandler: SessionHandler,
    attempts: ConnectionAttempts,
  ): Promise<void> {
    const session = await attempts.waitFor(
      sessionHandler.createNewSession(this.identity),
      CLOSE_TIMEOUT_MS,
    )
    attempts.throwIfStopped()
    this.session = session
    this.subscriptionHandler?.handleSessionReplaced()
    this.initServices()
    this.subscriptionHandler?.restartPublishLoop()
    this.logger.info('Session refreshed.')
  }

  /** Remembers the creation or activation of a Session until it has ended. */
  private async trackSession(operation: Promise<void>): Promise<void> {
    this.establishingSession = operation
    try {
      await operation
    } finally {
      if (this.establishingSession === operation) this.establishingSession = undefined
    }
  }

  /**
   * Starts a periodic keep-alive timer that reads Server_ServerStatus, unless a subscription
   * already makes the server send something at least as often. OPC UA Part 4, Section 5.7.1 requires
   * clients to keep the session alive; when no subscription Publish loop is running this is the only
   * mechanism that does so.
   *
   * If the server does not answer in time, if the connection is closed, or if the Session has
   * expired, the client reconnects (OPC UA Part 4, Section 6.7).
   *
   * The keep-alive read also serves as the **Detect Shutdown** mechanism (Session Client Detect
   * Shutdown conformance unit): when the returned `ServerStatusDataType.state` equals
   * `ServerStateEnum.Shutdown` the client schedules a reconnect after
   * `shutdownReconnectDelayMs` to let the server finish its shutdown sequence.
   */
  private startKeepAlive(): void {
    this.stopKeepAlive()
    const attempts = this.connectionAttempts
    this.keepAliveTimer = setInterval(() => {
      if (this.subscriptionHandler?.reportsWithin(this.configuration.keepAliveIntervalMs)) {
        // The subscription publish loop is already keeping the session alive.
        return
      }
      if (this.attributeService) {
        const { session } = this
        void this.attributeService.ReadValue([SERVER_STATUS_NODE_ID]).then((results) => {
          // The answer may belong to a connection that disconnect() or connect() has ended.
          if (attempts.stopReason) return
          // Navigate through the Variant/ExtensionObject wrappers: results[0].value is a
          // Variant whose .value is an ExtensionObject whose .data is the ServerStatusDataType.
          const variant = results[0]?.value as { value?: ExtensionObject } | undefined
          const statusData = variant?.value?.data as ServerStatusDataType | undefined
          if (statusData?.state === ServerStateEnum.Shutdown) {
            this.handleServerShutdownDetected()
          }
        }).catch((err) => {
          // disconnect() or connect() may have been called in the meantime, or a request may have
          // replaced the Session.
          if (attempts.stopReason || this.session !== session) return
          this.logger.warn('Keep-alive read failed:', err)
          // A spec-conformant server (OPC UA Part 4, §5.13.5) may reject any in-flight
          // service request — including this keep-alive read itself — with a
          // Bad_ServerHalted/Bad_Shutdown ServiceFault once it starts shutting down,
          // instead of (or in addition to) reporting Shutdown via a successful read.
          if (isServerHalted(err)) {
            this.handleServerShutdownDetected()
          } else if (isConnectionLost(err) || isSessionInvalid(err)) {
            this.reconnectInBackground('the keep-alive failed')
          }
        })
      }
    }, this.configuration.keepAliveIntervalMs)
  }

  private stopKeepAlive(): void {
    clearInterval(this.keepAliveTimer)
    this.keepAliveTimer = undefined
  }

  /** Cancels everything the client does on its own while it is connected. */
  private stopTimers(): void {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = undefined
    this.shutdownReconnectPending = false
    this.stopKeepAlive()
  }

  /**
   * Called when a server-shutdown announcement is detected — either via the keep-alive read
   * returning `ServerStateEnum.Shutdown` or via a subscription `StatusChangeNotification`
   * with status `BadShutdown` / `BadServerHalted`.
   *
   * Reads `Server/EstimatedReturnTime` to decide how long to wait before reconnecting (Base Info
   * Client Estimated Return Time conformance unit), see {@link computeReconnectDelayMs}.
   *
   * Until then, the client only connects if the application sends a request (OPC UA Part 5,
   * Section 12.6). A second detection while the reconnect is pending is silently ignored —
   * `onServerShutdown` fires only for the first one.
   */
  private handleServerShutdownDetected(): void {
    if (this.shutdownReconnectPending) {
      return
    }
    this.shutdownReconnectPending = true
    this.stopKeepAlive()
    this.logger.warn('Server shutdown detected; reading EstimatedReturnTime...')
    callApplication('onServerShutdown', () => this.onServerShutdown?.())
    const attempts = this.connectionAttempts
    void this.computeReconnectDelayMs().then((delayMs) => {
      // In the meantime, disconnect() or connect() may have been called, or a request may have
      // restored the connection.
      if (attempts.stopReason || !this.shutdownReconnectPending) return
      this.logger.warn(`Scheduling reconnect in ${delayMs} ms...`)
      this.scheduleReconnect(delayMs)
    })
  }

  /**
   * Called when the subscription publish loop terminates due to a transport or service error
   * (e.g. `Bad_NoCommunication`).  The loop has already stopped; this method reconnects the
   * channel, reinitialises services (preserving the existing subscription entries), and
   * restarts the loop so notifications resume transparently.
   *
   * Not called for errors that would occur again and again, see `SubscriptionHandler`.
   */
  private handlePublishLoopError(): void {
    this.reconnectInBackground('the publish loop failed')
  }

  /**
   * Replaces a connection that does not work any more, unless that is already planned or pointless.
   * Repeated until it succeeds, see `handleFailedReconnect()`.
   */
  private reconnectInBackground(cause: string): void {
    const isPlanned =
      this.sharedReconnect.isRunning ||
      this.reconnectTimer !== undefined ||
      this.shutdownReconnectPending
    if (isPlanned || this.hasGivenUp || this.connectionAttempts.stopReason) return

    this.stopKeepAlive()
    const delayMs = this.reconnectDelay.afterLoss()
    this.logger.warn(`Reconnecting in ${delayMs} ms, because ${cause}...`)
    if (delayMs === 0) this.startReconnect()
    else this.scheduleReconnect(delayMs)
  }

  private scheduleReconnect(delayMs: number): void {
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(
      () => {
        this.reconnectTimer = undefined
        this.shutdownReconnectPending = false
        this.startReconnect()
      },
      // Longer times would let the timer expire at once.
      Math.min(delayMs, MAX_TIMER_DELAY_MS),
    )
  }

  private startReconnect(): void {
    // Nobody waits for the result; handleFailedReconnect() takes care of errors.
    this.recoverConnection().catch(() => undefined)
  }

  /**
   * Replaces the connection and continues with everything the client does on its own. Callers that
   * need this at the same time share a single run.
   */
  private recoverConnection(): Promise<void> {
    const attempts = this.connectionAttempts
    return this.sharedReconnect.run(async () => {
      this.stopKeepAlive()
      try {
        await this.reconnectAndReactivate()
        attempts.throwIfStopped()
      } catch (error) {
        this.handleFailedReconnect(attempts, error as Error)
        throw error
      }
      this.resumeWork()
      this.logger.info('Reconnected successfully.')
    })
  }

  /** Plans the next attempt, or gives up if the server would only refuse the client again. */
  private handleFailedReconnect(attempts: ConnectionAttempts, error: Error): void {
    // After disconnect() or connect() there is nothing left to restore.
    const { stopReason } = attempts
    if (stopReason && !(stopReason instanceof HelloRejectedError)) return
    if (attempts !== this.connectionAttempts) return

    this.logger.warn('Reconnect failed:', error)
    if (stopReason || !isTemporary(error)) {
      this.giveUp(error)
      return
    }
    // This may have been an additional attempt for a request of the application.
    const isPlanned = this.reconnectTimer !== undefined || this.shutdownReconnectPending
    if (!isPlanned && !this.hasGivenUp) {
      this.scheduleReconnect(this.reconnectDelay.afterFailure())
    }
  }

  /**
   * Stops everything the client does on its own, and tells the application why. The next request
   * still tries to connect, unless the server rejected the connection too often.
   */
  private giveUp(error: Error): void {
    this.stopTimers()
    if (this.hasGivenUp) return
    this.hasGivenUp = true
    this.recoveryFailures.report({ affected: 'connection', error })
  }

  /**
   * Reads `Server/EstimatedReturnTime` and returns the reconnect delay in milliseconds (Base Info
   * Client Estimated Return Time — OPC UA Part 5, §6.3.1):
   *
   * - Future time → the time until then.
   * - Past time (the server should already be available) → `configuration.minReconnectDelayMs`.
   * - `MinDateTime` (the server knows no estimate, §9.4), or the property cannot be read →
   *   `configuration.shutdownReconnectDelayMs`.
   */
  private async computeReconnectDelayMs(): Promise<number> {
    if (!this.attributeService) {
      return this.configuration.shutdownReconnectDelayMs
    }
    try {
      const results = await this.attributeService.ReadValue([ESTIMATED_RETURN_TIME_NODE_ID])
      // Navigate through the Variant wrapper: results[0].value is a Variant whose .value is the Date.
      const variant = results[0]?.value as { value?: unknown } | undefined
      const estimatedReturnTime = variant?.value
      if (estimatedReturnTime instanceof Date && !isNaN(estimatedReturnTime.getTime())) {
        if (estimatedReturnTime.getTime() <= OPC_UA_MIN_DATE_TIME_MS) {
          return this.configuration.shutdownReconnectDelayMs
        }
        const delayMs = estimatedReturnTime.getTime() - Date.now()
        if (delayMs > 0) {
          this.logger.info(
            `EstimatedReturnTime: ${estimatedReturnTime.toISOString()} (reconnect in ${delayMs} ms).`,
          )
          return delayMs
        }
        // EstimatedReturnTime is already in the past — server should be back, retry quickly.
        this.logger.info('EstimatedReturnTime is in the past; reconnecting immediately.')
        return this.configuration.minReconnectDelayMs
      }
    } catch (err) {
      this.logger.debug('Failed to read EstimatedReturnTime; using configured delay:', err)
    }
    return this.configuration.shutdownReconnectDelayMs
  }

  /**
   * Retrieves the EndpointDescriptions supported by this client's configured
   * `endpointUrl` (OPC UA Part 4, Section 5.4.4 — GetEndpoints Service).
   *
   * Implements the Discovery Client Configure Endpoint conformance unit: the caller
   * can inspect the returned SecurityPolicy / MessageSecurityMode combinations and
   * pick one to pass to `connect()` (as an `EndpointDescription`) instead of relying
   * on the endpoint automatically selected during `CreateSession`.
   *
   * Opens and closes a temporary SecureChannel — no Session is created and any
   * existing session/channel on this `Client` instance is left untouched.
   *
   * @example
   * ```ts
   * const endpoints = await client.getEndpoints()
   * const chosen = endpoints.find(e =>
   *   e.securityPolicyUri === SECURITY_POLICY_BASIC256SHA256_URI &&
   *   e.securityMode === MessageSecurityModeEnum.SignAndEncrypt)
   * await client.connect(chosen)
   * ```
   */
  async getEndpoints(): Promise<EndpointDescription[]> {
    // Independent of the connection of this client, so that it also works after disconnect() and
    // after the client gave up connecting.
    const attempts = new ConnectionAttempts()
    return this.makeAbortable(attempts, this.discoverEndpoints(attempts))
  }

  /** Lets a forced disconnect end `operation`, which has to react when `attempts` are aborted. */
  private async makeAbortable<T>(attempts: ConnectionAttempts, operation: Promise<T>): Promise<T> {
    const abort = (reason: Error): void => attempts.abort(reason)
    this.aborts.add(abort)
    try {
      return await operation
    } finally {
      this.aborts.delete(abort)
    }
  }

  private async discoverEndpoints(attempts: ConnectionAttempts): Promise<EndpointDescription[]> {
    const connection = await this.openTransportAndChannel(attempts)
    try {
      const discoveryService = new DiscoveryService(connection.sc)
      this.discoveredEndpoints = await attempts.waitFor(
        discoveryService.getEndpoints(this.endpointUrl),
      )
      return this.discoveredEndpoints
    } finally {
      closeTransportConnection(connection, attempts)
    }
  }

  /**
   * Connects to the OPC UA server and establishes a Session.
   *
   * @param endpoint - Optional pre-selected `EndpointDescription` (e.g. obtained from
   *   `getEndpoints()` or a configuration file). When provided, its `endpointUrl` is
   *   used to open the SecureChannel, bypassing an internal `GetEndpoints` round-trip
   *   (Discovery Client Configure Endpoint conformance unit — OPC UA Part 4, §5.4.3).
   *   The channel is secured with the SecurityPolicy and MessageSecurityMode of the endpoint.
   *   When omitted, the `endpointUrl` passed to the `Client` constructor is used without
   *   security, unless the `SecurityConfiguration` demands security (see
   *   `allowSecurityPolicyNone` and `messageSecurityMode`).
   */
  async connect(endpoint?: EndpointDescription): Promise<void> {
    const connecting = this.openConnection(endpoint)
    this.connecting = connecting
    try {
      await connecting
    } finally {
      if (this.connecting === connecting) this.connecting = undefined
    }
  }

  private async openConnection(endpoint?: EndpointDescription): Promise<void> {
    // Also ends a reconnect that is still under way, since it would replace the new Session.
    const previousConnectionClosed = this.closeConnection(new Error('connect() was called again.'))
    const attempts = new ConnectionAttempts()
    this.connectionAttempts = attempts
    this.reconnectDelay = new ReconnectDelay(this.configuration)
    this.selectedEndpoint = endpoint
    if (endpoint && !this.discoveredEndpoints?.includes(endpoint)) {
      // The endpoint was obtained elsewhere, so the known list may belong to another server.
      this.discoveredEndpoints = undefined
    }
    if (endpoint?.endpointUrl) {
      this.endpointUrl = endpoint.endpointUrl
    }

    await previousConnectionClosed
    attempts.throwIfStopped()
    await this.establishSession(attempts, await this.openSessionChannel(attempts))
    attempts.throwIfStopped()

    this.logger.debug('Initializing services...')
    this.resumeWork()
  }

  /**
   * Obtains a Session on a new channel and makes both the current ones. If that fails, or if
   * `attempts` were stopped in the meantime, it closes both and changes nothing.
   *
   * @param previous - Session to activate again. A new one is only created if that is not possible.
   */
  private establishSession(
    attempts: ConnectionAttempts,
    { transport, sc }: TransportConnection,
    previous?: Session,
  ): Promise<void> {
    return this.trackSession(
      (async () => {
        // Without a channel, everything below fails at once instead of waiting for the server.
        const ignoreAbort = attempts.onAbort(() => closeTransportConnection({ transport, sc }, attempts))
        try {
          const sessionHandler = new SessionHandler(
            sc,
            this.configuration,
            await attempts.waitFor(this.resolveCertificateStore()),
            this.discoveredEndpoints,
          )
          attempts.throwIfStopped()
          const session = await this.obtainSession(attempts, sessionHandler, previous)
          this.sessionHandler = sessionHandler
          this.session = session
          this.secureChannel = sc
          this.secureChannelFacade = sc
          this.transport = transport
          if (session.getAuthToken() !== previous?.getAuthToken()) {
            this.subscriptionHandler?.handleSessionReplaced()
          }
        } catch (error) {
          // Do not keep a channel to a server whose identity could not be verified.
          closeTransportConnection({ transport, sc }, attempts)
          throw error
        } finally {
          ignoreAbort()
        }
      })(),
    )
  }

  /**
   * Obtains a Session, or closes it if the attempts were stopped in the meantime. After a forced
   * disconnect, there is nothing left to close it with.
   */
  private async obtainSession(
    attempts: ConnectionAttempts,
    sessionHandler: SessionHandler,
    previous?: Session,
  ): Promise<Session> {
    try {
      const session = await attempts.waitFor(
        this.activateOrCreateSession(attempts, sessionHandler, previous),
        CLOSE_TIMEOUT_MS,
      )
      attempts.throwIfStopped()
      return session
    } catch (error) {
      if (attempts.stopReason && !attempts.isAborted) await sessionHandler.closeUnusedSession()
      throw error
    }
  }

  private async activateOrCreateSession(
    attempts: ConnectionAttempts,
    sessionHandler: SessionHandler,
    previous?: Session,
  ): Promise<Session> {
    if (previous) {
      const reactivated = await sessionHandler.tryActivateExistingSession(
        previous.getAuthToken(),
        previous.getSessionId(),
        previous.getEndpoint(),
        this.identity,
        previous.getActivationData(),
      )
      if (reactivated) {
        this.logger.info('Existing session successfully reactivated on new channel.')
        return reactivated
      }
      attempts.throwIfStopped()
      this.logger.info('ActivateSession for existing session failed; creating a fresh session...')
    }

    const session = await sessionHandler.createNewSession(this.identity)
    this.logger.debug('Session created.')
    return session
  }

  /**
   * Resolves the `ICertificateStore` to use (Security Admin – Certificate Management):
   * the one configured in `securityConfiguration.certificateStore`, or a default created
   * for the current environment (Node vs browser) on first use and cached for the
   * lifetime of this `Client` instance.
   *
   * Called once at startup (`connect()`) rather than lazily inside `SessionHandler`, so
   * store-creation failures (e.g. PKI directory permission errors) surface immediately.
   */
  private async resolveCertificateStore(): Promise<ICertificateStore> {
    const configured = this.configuration.securityConfiguration?.certificateStore
    if (configured) return configured

    if (!this.certificateStore) {
      this.certificateStore = await createDefaultCertificateStore()
      await this.ensureDefaultOwnCertificate(this.certificateStore)
    }
    return this.certificateStore
  }

  /**
   * Security Default ApplicationInstance Certificate (OPC 10000-6 §6.2): ensures the
   * default certificate store always holds a valid own `ApplicationInstanceCertificate`,
   * generating a self-signed one on first use when none exists yet — so every deployed
   * instance has a unique certificate identity without requiring manual installation steps.
   * Every kind of key needs its own certificate (OPC 10000-6 §6.8.1).
   *
   * Only applied to the client's own default store (Node `FileSystemCertificateStore` /
   * browser `IndexedDbCertificateStore`); a caller-supplied `securityConfiguration.certificateStore`
   * is assumed to already be provisioned by its owner.
   */
  private async ensureDefaultOwnCertificate(
    store: ICertificateStore,
    keyType: CertificateKeyType = 'rsa',
  ): Promise<void> {
    try {
      if (await store.getOwn(keyType)) return
    } catch (error) {
      // Not replaced, as servers may already trust it. Policies that need it report the failure.
      this.logger.warn(`The own certificate of the type ${keyType} cannot be read:`, error)
      return
    }
    this.logger.info(
      `No ApplicationInstanceCertificate with a key of the type ${keyType} found in the default certificate store; generating one.`,
    )
    await store.generateOwn(
      {
        applicationUri: this.configuration.applicationUri,
        commonName: this.configuration.applicationName,
      },
      keyType,
    )
  }

  /** Opens a channel with the security demanded by the selected endpoint and the configuration. */
  private async openSessionChannel(attempts: ConnectionAttempts): Promise<TransportConnection> {
    const security = await this.resolveChannelSecurity(attempts)
    const channel = await this.openTransportAndChannel(attempts, security)
    try {
      this.enforceChannelSecurityConfig(channel.sc)
    } catch (error) {
      closeTransportConnection(channel, attempts)
      throw error
    }
    return channel
  }

  /** Determines policy, mode and certificates, discovering a suitable endpoint if necessary. */
  private async resolveChannelSecurity(attempts: ConnectionAttempts): Promise<ChannelSecurity> {
    const securityConfiguration = this.configuration.securityConfiguration
    const selected = this.selectedEndpoint
    if (selected ? isUnsecured(selected) : !isSecurityRequired(securityConfiguration)) {
      return ChannelSecurity.none
    }
    const store = await attempts.waitFor(this.resolveCertificateStore())
    if (selected) {
      await attempts.waitFor(this.ensureCertificateFor(selected, store))
    }
    const identities = await attempts.waitFor(OwnIdentities.load(securityConfiguration, store))
    const endpoint =
      selected ??
      selectSecuredEndpoint(
        await this.discoverEndpoints(attempts),
        this.endpointUrl,
        securityConfiguration?.messageSecurityMode,
        identities,
      )
    return attempts.waitFor(
      createChannelSecurity(endpoint, this.endpointUrl, securityConfiguration, store, identities),
    )
  }

  /**
   * Generates the kind of certificate that the SecurityPolicy of `endpoint` requires, if the default
   * certificate store is used and has none. The owner of any other store has to provide it.
   */
  private async ensureCertificateFor(
    endpoint: EndpointDescription,
    store: ICertificateStore,
  ): Promise<void> {
    const keyType = findSecurityPolicy(endpoint.securityPolicyUri)?.certificateKeyType
    const { securityConfiguration } = this.configuration
    const isDefaultUsed =
      store === this.certificateStore && !hasConfiguredCertificates(securityConfiguration)
    if (isDefaultUsed && keyType) {
      await this.ensureDefaultOwnCertificate(store, keyType)
    }
  }

  /**
   * Builds the full transport → SecureChannel pipeline and returns the
   * two objects needed to drive it: the transport (for teardown)
   * and the SecureChannelFacade (for service requests/session management).
   *
   * @param attempts - Limits the attempts if the server rejects the Hello message.
   * @param security - Security of the channel. Default: none, which is what discovery uses.
   */
  private async openTransportAndChannel(
    attempts: ConnectionAttempts,
    security = ChannelSecurity.none,
  ): Promise<TransportConnection> {
    const { transport, sc } = await attempts.run(() =>
      openTransportConnection(this.endpointUrl, this.configuration, security, attempts),
    )

    this.logger.debug("Opening secure channel...");
    try {
      await attempts.waitFor(sc.openSecureChannel());
      attempts.throwIfStopped();
    } catch (error) {
      closeTransportConnection({ transport, sc }, attempts);
      throw error;
    }
    this.logger.debug("Secure channel established.");

    return { transport, sc };
  }

  /**
   * Validates the negotiated channel's security policy and mode against the
   * client's `SecurityConfiguration` (OPC UA Part 2, Security Administration).
   *
   * Throws if:
   * - `allowSecurityPolicyNone` is `false` and the channel uses SecurityPolicy None.
   * - `messageSecurityMode` is set and does not match the channel's actual mode.
   */
  private enforceChannelSecurityConfig(sc: SecureChannelFacade): void {
    const config = this.configuration.securityConfiguration
    if (!config) return

    const negotiatedPolicy = sc.getSecurityPolicy()
    const negotiatedMode = sc.getSecurityMode()

    if (config.allowSecurityPolicyNone === false && negotiatedPolicy === SECURITY_POLICY_NONE_URI) {
      throw new Error(
        'Connection refused: SecurityPolicy None is disabled by the client security configuration.',
      )
    }

    if (config.messageSecurityMode !== undefined && config.messageSecurityMode !== negotiatedMode) {
      throw new Error(
        `Connection refused: negotiated MessageSecurityMode ${negotiatedMode} does not match ` +
        `the required mode ${config.messageSecurityMode} from the security configuration.`,
      )
    }
  }

  /**
   * Tears down the current (dead) channel and establishes a fresh one, then
   * attempts to recover the existing OPC UA session via ActivateSession before
   * falling back to a full CreateSession + ActivateSession.
   *
   * OPC UA Part 4, Section 5.7.1 / Session Client Auto Reconnect conformance unit:
   * When the SecureChannel drops but the server-side session has not yet timed
   * out, the client SHOULD reuse the existing session by calling ActivateSession
   * on the new channel.  Only if that fails should the client create a new session.
   */
  private async reconnectAndReactivate(): Promise<void> {
    const attempts = this.connectionAttempts
    attempts.throwIfStopped()
    // The Session that is being created on the old channel is the one to activate on the new one.
    await waitAtMost(CLOSE_TIMEOUT_MS, this.establishingSession)
    attempts.throwIfStopped()

    this.logger.info('Tearing down dead channel before reconnect...')
    const previous = this.session
    this.detachChannel(attempts)()
    this.sharedSessionRefresh.abandon()

    await this.establishSession(attempts, await this.openSessionChannel(attempts), previous)
  }

  /**
   * Makes the client forget its channel.
   *
   * @returns Closes the channel and the connection, which may already be dead.
   */
  private detachChannel(attempts: ConnectionAttempts): () => void {
    const { secureChannelFacade: sc, transport } = this
    this.sessionHandler = undefined
    this.secureChannelFacade = undefined
    this.secureChannel = undefined
    this.transport = undefined
    return () => {
      if (sc && transport) closeTransportConnection({ transport, sc }, attempts)
    }
  }

  /**
   * Disconnects from the OPC UA server.
   *
   * Sequence per OPC UA Part 4, Section 5.7.4:
   * 1. CloseSession (deleteSubscriptions=true) so the server frees all resources.
   * 2. Close the SecureChannel, which cancels the pending token-renewal timer.
   * 3. Close the transport.
   *
   * CloseSession errors are swallowed so transport teardown always completes even
   * when the session has already expired on the server side.
   *
   * A connect or reconnect that is still under way fails, and closes what it has opened so far.
   *
   * With `force`, the client drops all of this at once instead: the socket, the channel with its
   * keys, the Session, the Subscriptions and all timers are gone when this method returns, and
   * operations that are still under way fail, including `getEndpoints()` and an earlier
   * `disconnect()`. The server is not told, so the Session stays open there until it times out.
   *
   * Afterwards, all requests fail until `connect()` is called again.
   *
   * @example
   * ```ts
   * await client.disconnect({ force: true })
   * ```
   */
  async disconnect({ force = false }: DisconnectOptions = {}): Promise<void> {
    this.logger.info(force ? 'Dropping the connection...' : 'Disconnecting from OPC UA server...')
    const reason = new Error('The client was disconnected.')
    if (force) {
      this.connectionAttempts.abort(reason)
      for (const abort of [...this.aborts]) abort(reason)
    }
    // After a forced disconnect, it only waits until the operations that were ended have noticed it.
    await this.closeConnection(reason)
    this.logger.info('Disconnected.')
  }

  /**
   * Ends everything that is under way, closes the Session and its channel. The client has no
   * connection any more as soon as this method is called; the returned promise is only needed to
   * wait until the server knows it. That includes connections whose closing began earlier.
   *
   * @param reason - Error for the operations that are ended.
   */
  private closeConnection(reason: Error): Promise<void> {
    const closing = Promise.all([
      this.closing,
      this.makeAbortable(this.connectionAttempts, this.closeCurrentConnection(reason)),
    ]).then(() => undefined)
    this.closing = closing
    return closing
  }

  private async closeCurrentConnection(reason: Error): Promise<void> {
    const attempts = this.connectionAttempts
    attempts.stop(reason)
    this.connecting = undefined
    this.sharedReconnect.abandon()
    this.sharedSessionRefresh.abandon()
    this.stopTimers()
    this.recoveryFailures.cancel()
    this.hasGivenUp = false
    // Detach reconnect callbacks before tearing down the channel below: closing it
    // rejects any in-flight Publish request, which would otherwise trigger an
    // unwanted auto-reconnect right after an intentional disconnect.
    this.subscriptionHandler?.stop()

    const { session, sessionHandler, establishingSession } = this
    this.session = undefined
    this.clearServices()
    const closeChannel = this.detachChannel(attempts)

    // A forced disconnect may follow while this method waits for the server.
    const ignoreAbort = attempts.onAbort(closeChannel)
    // It may be creating a new Session with the same handler, which then is the one to close.
    await establishingSession?.catch(() => undefined)
    if (session && sessionHandler && !attempts.isAborted) {
      const sessionClosed = sessionHandler.closeSession(true).catch((err: unknown) => {
        // Session may already be gone on the server; log and continue teardown.
        this.logger.warn('CloseSession failed (continuing teardown):', err)
      })
      await waitAtMost(CLOSE_TIMEOUT_MS, sessionClosed)
    }
    ignoreAbort()
    closeChannel()
  }

  /** Drops the services of a Session, as they keep its secret `authenticationToken`. */
  private clearServices(): void {
    this.attributeService = undefined
    this.methodService = undefined
    this.browseService = undefined
    this.subscriptionHandler = undefined
  }

  /**
   * Reads the Value attribute of one or more Nodes.
   *
   * The returned object is a `Promise` that also exposes `requestHandle` — the
   * OPC UA `requestHandle` assigned to the underlying `ReadRequest`.  The handle
   * is available synchronously (before `await`) so it can be passed to
   * `cancel()` to abort the in-flight request.
   *
   * @example
   * ```ts
   * const req = client.read([nodeId])
   * await client.cancel(req.requestHandle) // abort before response
   * const results = await req              // ReadValueResult[]
   * ```
   */
  read(ids: NodeId[], options?: RequestOptions): Promise<ReadValueResult[]> & { requestHandle: number } {
    const requestHandle = nextRequestHandle()
    const promise = this.withSessionRefresh(async () => {
      const result = await this.attributeService!.ReadValue(ids, 0, undefined, options?.returnDiagnostics, requestHandle)
      return result.map(r => new ReadValueResult(r.value, r.statusCode, r.diagnosticInfo, r.diagnostics))
    }, { isRepeatable: true })
    return Object.assign(promise, { requestHandle })
  }

  /**
   * Writes the Value attribute of a single Node.
   *
   * The returned object is a `Promise` that also exposes `requestHandle` — the
   * OPC UA `requestHandle` assigned to the underlying `WriteRequest`.
   *
   * @example
   * ```ts
   * const statusCode = await client.write(nodeId, [uaInt64(1n), uaInt64(2n)])
   * ```
   *
   * @param nodeId - NodeId of the Variable to write.
   * @param value - Scalar, or homogeneous non-empty array, of OPC UA values.
   * @param options - Request options (e.g. `returnDiagnostics`).
   * @returns A promise resolving to the OPC UA StatusCode of the write.
   * @throws {RequestAbandonedError} If the connection was lost before the server answered. The client
   *   does not repeat the write, as the server may have executed it.
   */
  write(
    nodeId: NodeId,
    value: CallMethodArgument,
    options?: RequestOptions,
  ): Promise<number> & { requestHandle: number } {
    const requestHandle = nextRequestHandle()
    const promise = this.withSessionRefresh(async () => {
      const results = await this.attributeService!.WriteValue(
        [{ nodeId, value: Variant.newFrom(value as Parameters<typeof Variant.newFrom>[0]) }],
        options?.returnDiagnostics,
        requestHandle,
      )
      return results[0]?.statusCode ?? StatusCode.BadUnexpectedError
    })
    return Object.assign(promise, { requestHandle })
  }

  /**
   * Method for calling a single method on the server.
   *
   * The returned object is a `Promise` that also exposes `requestHandle` — the
   * OPC UA `requestHandle` assigned to the underlying `CallRequest`. The handle
   * is available synchronously (before `await`) so it can be passed to
   * `cancel()` to abort the in-flight request.
   *
   * @param objectId - NodeId of the Object that owns the method.
   * @param methodId - NodeId of the Method to invoke.
   * @param inputArguments - Input argument Variants (default: empty).
   * @param options - Request options (e.g. `returnDiagnostics`).
   * @returns A promise resolving to the CallMethodResult, with `requestHandle` available synchronously.
   * @throws {RequestAbandonedError} If the connection was lost before the server answered. The client
   *   does not repeat the call, as the server may have executed it.
   */
  callMethod(
    objectId: NodeId,
    methodId: NodeId,
    inputArguments: CallMethodArgument[] = [],
    options?: RequestOptions,
  ): Promise<CallMethodResult> & { requestHandle: number } {
    const requestHandle = nextRequestHandle()
    const promise = this.withSessionRefresh(async () => {
      const request = new CallMethodRequest()
      request.objectId = objectId
      request.methodId = methodId
      request.inputArguments = inputArguments.map(arg => Variant.newFrom(arg as Parameters<typeof Variant.newFrom>[0]))

      const responses = await this.methodService!.call([request], options?.returnDiagnostics, requestHandle)
      const response = responses[0]
      return new CallMethodResult(response.value, response.statusCode, response.diagnosticInfo, response.diagnostics)
    })
    return Object.assign(promise, { requestHandle })
  }

  /**
   * Browses the Address Space starting from `nodeId`.
   *
   * The returned object is a `Promise` that also exposes `requestHandle` — the
   * OPC UA `requestHandle` assigned to the initial `BrowseRequest`. The handle
   * is available synchronously (before `await`) so it can be passed to
   * `cancel()` to abort the in-flight request.
   *
   * @param nodeId - Starting node.
   * @param recursive - When true, recursively follows HierarchicalReferences.
   * @param options - Request options (e.g. `returnDiagnostics`).
   * @returns A promise resolving to the list of referenced nodes, with `requestHandle` available synchronously.
   *   Servers leave out nodes that the user may not see.
   * @throws {ServiceError} If the starting node cannot be browsed, e.g. with `BadNodeIdUnknown` or
   *   `BadUserAccessDenied`. Nodes below it that cannot be browsed are only listed.
   */
  browse(
    nodeId: NodeId,
    recursive: boolean = false,
    options?: RequestOptions,
  ): Promise<BrowseNodeResult[]> & { requestHandle: number } {
    const requestHandle = nextRequestHandle()
    const promise = this.withSessionRefresh(() => {
      const visited = new Set<string>()
      return this.browseRecursive(nodeId, recursive, visited, options?.returnDiagnostics ?? 0, requestHandle)
    }, { isRepeatable: true })
    return Object.assign(promise, { requestHandle })
  }

  /**
   * Reads what the current user may do with a Node, to adapt a user interface for example. It can
   * change after {@link impersonate}. Only the result of a request tells for sure if it is allowed.
   *
   * If the Node has no own permissions, the result contains the defaults of its namespace.
   *
   * @example
   * ```ts
   * const { userPermissions } = await client.getPermissions(nodeId)
   * // Servers without permissions do not publish any.
   * const canWrite = userPermissions === undefined || (userPermissions & PermissionFlags.Write) !== 0
   * ```
   *
   * @throws {ServiceError} If the Node is unknown, or the user may not see it
   * @see OPC UA Part 3 §5.2.9 to §5.2.11
   */
  getPermissions(nodeId: NodeId): Promise<NodePermissions> {
    return this.withSessionRefresh(
      () => new PermissionReader(this.attributeService!, this.browseService!).read(nodeId),
      { isRepeatable: true },
    )
  }

  private async browseRecursive(
    nodeId: NodeId,
    recursive: boolean,
    visited: Set<string>,
    returnDiagnostics: number,
    requestHandle?: number,
  ): Promise<BrowseNodeResult[]> {
    const nodeKey = `${nodeId.namespace}:${nodeId.identifier}`;
    if (visited.has(nodeKey)) {
      return [];
    }
    visited.add(nodeKey);

    const description = new BrowseDescription();
    description.nodeId = nodeId;
    description.browseDirection = BrowseDirectionEnum.Forward;
    description.referenceTypeId = NodeId.newNumeric(0, 33); // HierarchicalReferences
    description.includeSubtypes = true;
    description.nodeClassMask = 0; // all node classes
    description.resultMask = BrowseResultMaskEnum.All;

    const browseResults = await this.browseService!.browse([description], returnDiagnostics, requestHandle);
    const browseResult = browseResults[0];
    if (isBad(browseResult?.statusCode) && visited.size > 1) {
      this.logger.debug(`Skipping ${nodeId.toString()}: ${StatusCodeToString(browseResult.statusCode)}`)
      return []
    }
    checkBrowseResult(nodeId, browseResult?.statusCode)
    const allReferences = [...(browseResult.references ?? [])];

    let continuationPoint = browseResult.continuationPoint;
    while (continuationPoint && continuationPoint.byteLength > 0) {
      const nextResults = await this.browseService!
        .browseNext([continuationPoint], false, returnDiagnostics);
      const nextResult = nextResults[0];
      // Otherwise, the list would look complete.
      checkBrowseResult(nodeId, nextResult?.statusCode)
      allReferences.push(...(nextResult.references ?? []));
      continuationPoint = nextResult.continuationPoint;
    }

    const results = allReferences.map((ref: ReferenceDescription) =>
      new BrowseNodeResult(
        ref.referenceTypeId,
        ref.isForward,
        ref.nodeId,
        ref.browseName,
        ref.displayName,
        ref.nodeClass,
        ref.typeDefinition,
      )
    );

    if (recursive) {
      for (const ref of allReferences) {
        if (isRemoteNode(ref.nodeId)) {
          // Base Info Client Remote Nodes: this client has no multi-server registry and
          // cannot browse a Node belonging to another server. Skip it rather than
          // constructing a NodeId that silently drops the serverIndex/namespaceUri.
          this.logger.debug(
            `Skipping recursive browse of remote node ${ref.nodeId.toString()}; ` +
            'pre-configure a separate Client for the target server to access it.',
          )
          continue
        }
        const childNodeId = NodeId.newNumeric(
          ref.nodeId.nodeId.namespace,
          ref.nodeId.nodeId.identifier as number,
        );
        const childResults = await this.browseRecursive(
          childNodeId, true, visited, returnDiagnostics,
        );
        results.push(...childResults);
      }
    }

    return results;
  }

  /**
   * Creates a Subscription and MonitoredItems for `ids` (OPC UA Part 4, §5.13).
   *
   * Can be called multiple times on the same session to create independent
   * Subscriptions, each with its own `publishingInterval`/`priority` (Subscription
   * Client Multiple conformance unit). All Subscriptions on a session share a single
   * Publish pipeline (Publish is a per-Session service, not per-Subscription).
   *
   * Nodes that the server refuses to monitor do not make the call fail. They are listed in
   * `failedItems` of the returned handle.
   *
   * @returns A handle with the server-assigned ID and revised settings.
   * @throws {RequestAbandonedError} If the connection was lost before the server answered. The client
   *   does not repeat the request, as the server may have created the Subscription.
   */
  async subscribe(
    ids: NodeId[],
    callback: ValueSubscriptionCallback,
    options?: SubscriptionOptions
  ): Promise<Subscription> {
    if (!this.subscriptionHandler) {
      throw new Error('Not connected: call connect() before subscribe()')
    }
    return this.withSessionRefresh(() => this.subscriptionHandler!.subscribe(ids, callback, options))
  }

  /** Monitors EventNotifier nodes and delivers event fields in filter select order. */
  async subscribeEvent(
    ids: NodeId[],
    callback: (events: { id: NodeId; eventFields: Variant[] }[]) => void,
    options?: EventSubscriptionOptions,
  ): Promise<Subscription> {
    if (!this.subscriptionHandler) {
      throw new Error('Client is not connected')
    }
    return this.withSessionRefresh(() =>
      this.subscriptionHandler!.subscribeEvent(ids, callback, options),
    )
  }

  /**
   * Asks the server to cancel a pending service request
   * (OPC UA Part 4, Section 5.7.5 — Session Client Cancel conformance unit).
   *
   * The `requestHandle` uniquely identifies the pending request. It is the value
   * assigned to `RequestHeader.requestHandle` when the request was initially sent.
   * Service calls made through this client automatically assign monotonically
   * increasing handles, so the caller can capture the handle before or after issuing
   * Each method (`read`, `browse`, `callMethod`) returns a `Promise` with a
   * `requestHandle` property that is available synchronously.  Pass that handle
   * here to abort the corresponding in-flight request.
   *
   * The server makes a best-effort attempt to cancel the matching request. Cancelled
   * requests complete with status `BadRequestCancelledByClient`. Not all servers
   * guarantee that a request in flight can be cancelled.
   *
   * @param requestHandle - Handle of the pending request to cancel.
   * @returns The number of pending requests the server actually cancelled.
   * @throws If no session is active or the server returns a non-Good status.
   *
   * @example
   * ```ts
   * // Issue a potentially slow operation and immediately cancel it.
   * const req = client.read([nodeId])
   * const cancelled = await client.cancel(req.requestHandle)
   * console.log(`Cancelled ${cancelled} request(s)`)
   * const results = await req  // resolves with BadRequestCancelledByClient
   * ```
   */
  async cancel(requestHandle: number): Promise<number> {
    if (!this.sessionHandler) {
      throw new Error('Not connected: call connect() before cancel()')
    }
    return this.sessionHandler.cancel(requestHandle)
  }

  /**
   * Switches the active user identity for the current session by calling ActivateSession
   * with a new identity token (OPC UA Part 4, Section 5.7.3 — Session Client Impersonate
   * conformance unit).
   *
   * The server re-evaluates authorisation under the new identity while keeping all existing
   * Subscriptions and MonitoredItems intact. The new identity is also stored so that any
   * subsequent auto-reconnect or session refresh uses it instead of the original identity.
   *
   * @param identity - The new user identity to apply to the session.
   * @throws {Error} When not connected (call `connect()` first).
   * @throws {Error} When the server rejects the identity (e.g. `BadIdentityTokenRejected`
   *   or `BadUserAccessDenied`).
   *
   * @example
   * ```ts
   * await client.connect()
   * // ... work as the original user ...
   * await client.impersonate(UserIdentity.newWithUserName('admin', 'secret'))
   * // ... subsequent calls run under the admin identity ...
   * ```
   */
  async impersonate(identity: UserIdentity): Promise<void> {
    if (!this.session) {
      throw new Error('Not connected: call connect() before impersonate()')
    }
    await this.connectionAttempts.waitFor(this.session.impersonate(identity))
    // Store the new identity so that reconnect / session refresh uses it.
    this.identity = identity
  }

  /**
   * Reads the `SelectionListType` metadata for a Variable
   * (OPC UA Part 5, §7.18 — Base Info Client Selection List conformance unit).
   *
   * The client browses the node's `HasProperty` references for `Selections`,
   * `SelectionDescriptions`, and `RestrictToList`, then reads their values in a
   * single batch Read request.
   *
   * Works transparently for instances of `SelectionListType` (ns=0; i=19726) and
   * any of its subtypes, because all subtypes inherit the `Selections` mandatory
   * property.
   *
   * @param nodeId - NodeId of the Variable to inspect.
   * @returns `SelectionList` when the node has a `Selections` property, `null` otherwise.
   * @throws When not connected or if the server returns a non-Good service status.
   *
   * @example
   * ```ts
   * const list = await client.getSelectionList(nodeId)
   * if (list) {
   *   list.selectionDescriptions.forEach((desc, i) =>
   *     console.log(`[${i}] ${desc.text}:`, list.selections[i])
   *   )
   * }
   * ```
   */
  getSelectionList(nodeId: NodeId): Promise<SelectionList | null> {
    return this.withSessionRefresh(() => this.fetchSelectionList(nodeId), { isRepeatable: true })
  }

  /**
   * Internal implementation of `getSelectionList`. Browses the node's
   * HasProperty references to locate Selections/SelectionDescriptions/RestrictToList,
   * then batch-reads their values.
   */
  private async fetchSelectionList(nodeId: NodeId): Promise<SelectionList | null> {
    if (!this.browseService || !this.attributeService) {
      throw new Error('Not connected: call connect() before getSelectionList()')
    }

    // Browse forward HasProperty (i=46) references to find the property nodes.
    // SelectionListType mandates a Selections property; subtypes inherit it.
    const description = new BrowseDescription()
    description.nodeId = nodeId
    description.browseDirection = BrowseDirectionEnum.Forward
    description.referenceTypeId = HAS_PROPERTY_REF_TYPE_ID
    description.includeSubtypes = false
    description.nodeClassMask = 0
    description.resultMask = BrowseResultMaskEnum.All

    const browseResults = await this.browseService.browse([description])
    const refs = browseResults[0]?.references ?? []

    let selectionsNodeId: NodeId | undefined
    let selectionsDescNodeId: NodeId | undefined
    let restrictToListNodeId: NodeId | undefined

    for (const ref of refs) {
      const name = ref.browseName?.name
      if (name === 'Selections') {
        selectionsNodeId = ref.nodeId.nodeId
      } else if (name === 'SelectionDescriptions') {
        selectionsDescNodeId = ref.nodeId.nodeId
      } else if (name === 'RestrictToList') {
        restrictToListNodeId = ref.nodeId.nodeId
      }
    }

    // Selections is mandatory on SelectionListType; if absent, this is not a SelectionListType variable.
    if (!selectionsNodeId) {
      return null
    }

    // Batch-read all found property nodes in a single request.
    const nodeIdsToRead: NodeId[] = [selectionsNodeId]
    if (selectionsDescNodeId) nodeIdsToRead.push(selectionsDescNodeId)
    if (restrictToListNodeId) nodeIdsToRead.push(restrictToListNodeId)

    const readResults = await this.attributeService.ReadValue(nodeIdsToRead)

    // Navigate the Variant wrapper: ReadValue returns DataValue.value which is a Variant;
    // the actual property value lives one level deeper in Variant.value.
    const selectionsVariant = readResults[0]?.value as { value?: unknown } | undefined
    const selections: unknown[] = Array.isArray(selectionsVariant?.value)
      ? (selectionsVariant.value as unknown[])
      : []

    let selectionDescriptions: LocalizedText[] = []
    let descReadIdx = 1
    if (selectionsDescNodeId) {
      const descVariant = readResults[descReadIdx]?.value as { value?: unknown } | undefined
      if (Array.isArray(descVariant?.value)) {
        selectionDescriptions = descVariant.value as LocalizedText[]
      }
      descReadIdx++
    }

    let restrictToList = false
    if (restrictToListNodeId) {
      const rtlVariant = readResults[descReadIdx]?.value as { value?: unknown } | undefined
      if (typeof rtlVariant?.value === 'boolean') {
        restrictToList = rtlVariant.value
      }
    }

    return { nodeId, selections, selectionDescriptions, restrictToList }
  }

  /**
   * The `requestHandle` value that was assigned to the most recently issued
   * service request in this session.
   *
   * @deprecated Prefer accessing `requestHandle` directly on the promise returned
   *   by `read()`, `browse()`, or `callMethod()`, which is available synchronously
   *   before `await` and avoids relying on shared module state.
   *
   * Returns `0` before any request has been sent.
   */
  get lastRequestHandle(): number {
    return lastAssignedHandle()
  }

  constructor(
    endpointUrl: string,
    private configuration: ConfigurationClient,
    private identity: UserIdentity,
  ) {
    this.endpointUrl = endpointUrl;
    this.reconnectDelay = new ReconnectDelay(configuration);
    initLoggerProvider(configuration.loggerFactory);
    this.logger = getLogger("Client");
  }
}

function isBad(statusCode: number | undefined): boolean {
  return statusCode !== undefined && (statusCode & 0x8000_0000) !== 0
}

function checkBrowseResult(nodeId: NodeId, statusCode: number | undefined): void {
  if (statusCode !== undefined && isBad(statusCode)) {
    throw new ServiceError(`Browsing ${nodeId.toString()} failed: ${StatusCodeToString(statusCode)}`, statusCode)
  }
}
