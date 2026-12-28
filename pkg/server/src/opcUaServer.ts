
import { getLogger, initLoggerProvider } from 'opcjs-base'
import type { ILogger } from 'opcjs-base'

import type { IAddressSpace } from './addressSpace/iAddressSpace.js'
import { AddressSpace } from './addressSpace/addressSpace.js'
import { ConfigurationServer, type ServerOptions } from './configuration/configurationServer.js'
import type { EventDescription } from './events/eventDescription.js'
import { EventDispatcher } from './events/eventDispatcher.js'
import { AttributeService } from './services/attributeService.js'
import { DiscoveryService } from './services/discoveryService.js'
import { MethodService } from './services/methodService.js'
import { MonitoredItemService } from './services/monitoredItemService.js'
import { ServiceDispatcher } from './services/serviceDispatcher.js'
import { SessionService } from './services/sessionService.js'
import { SubscriptionService } from './services/subscriptionService.js'
import { ViewService } from './services/viewService.js'
import { SessionManager } from './sessions/sessionManager.js'
import { SubscriptionManager } from './subscription/subscriptionManager.js'
import { ConnectionHandler } from './transport/connectionHandler.js'
import { WebSocketListener } from './transport/webSocketListener.js'

/**
 * Entry point for an OPC UA server.
 *
 * Accepts a {@link ConfigurationServer} for full control, or a plain
 * {@link ServerOptions} bag which is converted via
 * {@link ConfigurationServer.fromOptions}.
 *
 * Uses WebSocket transport. Users are anonymous or, with
 * {@link ServerOptions.authenticateUser}, log in with a password. Offers SecurityPolicy
 * None and, when a certificate store is configured, those that its certificates
 * allow.  Start with {@link start} and stop cleanly with {@link stop}.
 *
 * The address space can be replaced before calling {@link start} by assigning
 * to the {@link addressSpace} property.  Defaults to {@link AddressSpace}
 * which pre-populates the four standard OPC UA server nodes.
 */
export class OpcUaServer {
  private readonly config: ConfigurationServer
  private readonly logger: ILogger
  private running = false
  private listener?: WebSocketListener
  private sessionManager?: SessionManager
  private subscriptionManager?: SubscriptionManager
  private eventDispatcher?: EventDispatcher

  /** Address space used by the Attribute service. Replace before {@link start}. */
  public addressSpace: IAddressSpace = new AddressSpace()

  constructor(optionsOrConfig: ServerOptions | ConfigurationServer) {
    this.config =
      optionsOrConfig instanceof ConfigurationServer
        ? optionsOrConfig
        : ConfigurationServer.fromOptions(optionsOrConfig)

    initLoggerProvider(this.config.loggerFactory)
    this.logger = getLogger('OpcUaServer')
  }

  /** Whether the server is currently running. */
  get isRunning(): boolean {
    return this.running
  }

  /** Application URI from the configuration. */
  get applicationUri(): string {
    return this.config.applicationUri
  }

  /** The OPC UA endpoint URL (available after {@link start} completes). */
  get endpointUrl(): string {
    const cfg = this.config
    const port = this.listener?.boundPort ?? cfg.port
    return `opc.wss://${cfg.hostname}:${port}${cfg.endpointPath}`
  }

  /** Number of sessions currently held by the server. */
  get sessionCount(): number {
    return this.sessionManager?.sessionCount ?? 0
  }

  /** Closes every session (and its subscriptions) without notifying the clients. */
  closeAllSessions(): void {
    for (const token of this.sessionManager?.getAuthenticationTokens() ?? []) {
      this.subscriptionManager?.deleteSubscriptionsOfSession(token)
      this.sessionManager?.closeSession(token)
    }
  }

  /** Abruptly terminates every open transport connection; sessions stay alive so clients can reconnect to them. */
  dropAllConnections(): void {
    this.listener?.dropAllConnections()
  }

  /**
   * Raises an Event, which is sent to all clients that subscribed to its source and whose filter it
   * passes. The Server object reports the Events of all sources.
   *
   * If the Event belongs to a Condition that is retained, the server remembers it until the Condition
   * reports another state or the server stops, and sends it again on ConditionRefresh.
   *
   * @returns The `EventId`
   * @throws If the server is not running, or the Event does not match its type
   */
  raiseEvent(event: EventDescription): Uint8Array {
    if (this.eventDispatcher === undefined) {
      throw new Error('Events can only be raised while the server is running')
    }
    return this.eventDispatcher.raise(event)
  }

  /** Starts the server. Resolves when the listener is bound and ready. */
  async start(): Promise<void> {
    if (this.running) {
      return
    }
    if (!this.config.allowAnonymous && !this.config.authenticateUser) {
      throw new Error('Nobody could log in: allow anonymous users, or set authenticateUser.')
    }
    this.logger.info(
      `Starting OPC UA server "${this.config.productName}" (${this.config.applicationUri})`,
    )

    const sessionManager = new SessionManager(this.config)
    this.sessionManager = sessionManager
    const subscriptionManager = new SubscriptionManager(this.addressSpace)
    this.subscriptionManager = subscriptionManager
    const subscriptionSvc = new SubscriptionService(subscriptionManager)
    const monitoredItemSvc = new MonitoredItemService(subscriptionManager)
    const sessionSvc = new SessionService(
      sessionManager,
      this.config,
      this.config.endpointPath,
      subscriptionManager,
    )
    const attributeSvc = new AttributeService(this.addressSpace, subscriptionManager)
    const discoverySvc = new DiscoveryService(this.config, this.config.endpointPath)
    const viewSvc = new ViewService(this.addressSpace)
    const methodSvc = new MethodService(this.addressSpace)
    const eventDispatcher = new EventDispatcher(this.addressSpace, subscriptionManager)
    this.eventDispatcher = eventDispatcher
    if (this.addressSpace instanceof AddressSpace) {
      this.addressSpace.wireConditionRefresh(eventDispatcher.refreshConditions)
      this.addressSpace.wireSubscriptionDiagnostics(() => subscriptionManager.getSamplingIntervalDiagnostics())
    }
    const dispatcher = new ServiceDispatcher(
      sessionManager,
      sessionSvc,
      attributeSvc,
      discoverySvc,
      subscriptionSvc,
      monitoredItemSvc,
      viewSvc,
      methodSvc,
    )

    this.listener = new WebSocketListener(this.config.port, this.config.endpointPath, (ws, clientAddress) => {
      // endpointUrl is evaluated lazily here — the listener is already bound so
      // this.listener.boundPort returns the actual OS-assigned port.
      const url = this.endpointUrl
      new ConnectionHandler(ws, url, this.config, (req, channelId, security) =>
        dispatcher.dispatch(req, channelId, security, clientAddress))
    })

    await this.listener.start()

    // Re-evaluate after start() so the actual bound port is used for services.
    const url = this.endpointUrl
    sessionSvc.updateEndpointUrl(url)
    discoverySvc.updateEndpointUrl(url)

    this.running = true
    this.logger.info(`OPC UA server started at ${url}`)
  }

  /** Stops the server and releases all resources. */
  async stop(): Promise<void> {
    if (!this.running) {
      return
    }
    this.logger.info('Stopping OPC UA server')

    this.subscriptionManager?.disposeAll()
    this.subscriptionManager = undefined
    this.eventDispatcher = undefined
    this.sessionManager?.closeAllSessions()
    this.sessionManager = undefined

    await this.listener?.stop()
    this.listener = undefined

    this.running = false
    this.logger.info('OPC UA server stopped')
  }
}

