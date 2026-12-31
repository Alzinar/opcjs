
import { createWebSocketTransport, getLogger, initLoggerProvider, TcpTransport } from 'opcjs-base'
import type { ILogger, MessageTransport } from 'opcjs-base'

import type { IAddressSpace } from './addressSpace/iAddressSpace.js'
import { checkServerLimits } from './configuration/serverLimits.js'
import { AddressSpace } from './addressSpace/addressSpace.js'
import { ConfigurationServer, type ServerOptions } from './configuration/configurationServer.js'
import { ServerDiagnostics } from './diagnostics/serverDiagnostics.js'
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
import type { Listener } from './transport/listener.js'
import { NodeWebSocketAdapter } from './transport/nodeWebSocketAdapter.js'
import { TcpListener } from './transport/tcpListener.js'
import type { TlsOptions } from './transport/tlsOptions.js'
import { WebSocketListener } from './transport/webSocketListener.js'

/**
 * Entry point for an OPC UA server.
 *
 * Accepts a {@link ConfigurationServer} for full control, or a plain
 * {@link ServerOptions} bag which is converted via
 * {@link ConfigurationServer.fromOptions}.
 *
 * Accepts connections over WebSockets, encrypted with {@link ServerOptions.tls}, and over TCP with
 * {@link ServerOptions.tcpPort}. Users are anonymous or, with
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
  private webSocketListener?: WebSocketListener
  private tcpListener?: Listener
  private sessionManager?: SessionManager
  private subscriptionManager?: SubscriptionManager
  private eventDispatcher?: EventDispatcher
  private removeDiagnostics?: () => void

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

  /**
   * The first of the {@link endpointUrls}: the one for WebSockets, unless the server does not accept
   * them.
   */
  get endpointUrl(): string {
    return this.endpointUrls[0]
  }

  /** The endpoint URL of every transport (available after {@link start} completes). */
  get endpointUrls(): string[] {
    const { allowWebSocket, tcpPort, port, hostname, endpointPath } = this.config
    const makeUrl = (scheme: string, urlPort: number): string =>
      `${scheme}://${hostname}:${urlPort}${endpointPath}`
    return [
      ...(allowWebSocket ? [makeUrl('opc.wss', this.webSocketListener?.boundPort ?? port)] : []),
      ...(tcpPort !== undefined ? [makeUrl('opc.tcp', this.tcpListener?.boundPort ?? tcpPort)] : []),
    ]
  }

  /** Number of sessions currently held by the server. */
  get sessionCount(): number {
    return this.sessionManager?.sessionCount ?? 0
  }

  /**
   * Closes every session without notifying the clients.
   *
   * @param options.deleteSubscriptions - `false` keeps the subscriptions until their lifetime ends, as
   *   if the sessions had timed out. The clients can transfer them to a new session until then.
   */
  closeAllSessions({ deleteSubscriptions = true } = {}): void {
    for (const token of this.sessionManager?.getAuthenticationTokens() ?? []) {
      this.subscriptionManager?.endSession(token, { deleteSubscriptions })
      this.sessionManager?.closeSession(token)
    }
  }

  /** Abruptly terminates every open transport connection; sessions stay alive so clients can reconnect to them. */
  dropAllConnections(): void {
    for (const listener of this.listeners) {
      listener.dropAllConnections()
    }
  }

  /**
   * Replaces the TLS certificate of the WebSocket port, for example before it expires. New connections
   * use it at once; existing ones and their sessions are not affected.
   *
   * @throws If the server was created without {@link ServerOptions.tls}, or is running and cannot use
   *   the certificate. It keeps the previous one then.
   */
  setTlsCertificate(tls: TlsOptions): void {
    if (!this.config.tls) {
      throw new Error('The server does not use TLS: set the option tls.')
    }
    this.webSocketListener?.setTlsCertificate(tls)
    this.config.tls = tls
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

  /** Starts the server. Resolves when its listeners are bound and ready. */
  async start(): Promise<void> {
    if (this.running) {
      return
    }
    if (!this.config.allowAnonymous && !this.config.authenticateUser) {
      throw new Error('Nobody could log in: allow anonymous users, or set authenticateUser.')
    }
    if (this.endpointUrls.length === 0) {
      throw new Error('Nobody could connect: allow WebSockets, or set tcpPort.')
    }
    if (this.config.tls && !this.config.allowWebSocket) {
      throw new Error('TLS is only available for WebSockets, but they are not allowed.')
    }
    const { limits } = this.config
    checkServerLimits(limits)
    this.logger.info(
      `Starting OPC UA server "${this.config.productName}" (${this.config.applicationUri})`,
    )

    const sessionManager = new SessionManager(this.config)
    this.sessionManager = sessionManager
    const subscriptionManager = new SubscriptionManager(this.addressSpace, limits)
    this.subscriptionManager = subscriptionManager
    sessionManager.onSessionExpired = (authToken) =>
      subscriptionManager.endSession(authToken, { deleteSubscriptions: false })
    const { addressSpace } = this
    const diagnostics = new ServerDiagnostics(sessionManager, subscriptionManager, () =>
      addressSpace instanceof AddressSpace ? addressSpace.getViewCount() : 0)
    const subscriptionSvc = new SubscriptionService(subscriptionManager)
    const monitoredItemSvc = new MonitoredItemService(subscriptionManager)
    const sessionSvc = new SessionService(
      sessionManager,
      this.config,
      this.endpointUrls,
      subscriptionManager,
      diagnostics,
    )
    const attributeSvc = new AttributeService(this.addressSpace, subscriptionManager)
    const discoverySvc = new DiscoveryService(this.config, this.endpointUrls)
    const viewSvc = new ViewService(this.addressSpace, limits)
    const methodSvc = new MethodService(this.addressSpace)
    const eventDispatcher = new EventDispatcher(this.addressSpace, subscriptionManager)
    this.eventDispatcher = eventDispatcher
    if (this.addressSpace instanceof AddressSpace) {
      this.addressSpace.setApplicationUri(this.config.applicationUri)
      this.addressSpace.setBuildInfo(this.config)
      this.addressSpace.wireLimits(() => ({ ...limits, maxSessions: this.config.maxSessions }))
      this.addressSpace.wireConditionRefresh(eventDispatcher.refreshConditions)
      this.removeDiagnostics = this.addressSpace.wireDiagnostics(diagnostics, this.config.enableDiagnostics)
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
      limits,
      diagnostics,
    )

    const accept = (transport: MessageTransport, endpointUrl: string, clientAddress?: string): void => {
      new ConnectionHandler(
        transport,
        endpointUrl,
        this.config,
        (req, channelId, security) => dispatcher.dispatch(req, channelId, security, clientAddress),
        (channelId) => subscriptionManager.onChannelClosed(channelId),
      )
    }
    // The URLs are read when a client connects, as the listeners only know their ports then.
    if (this.config.allowWebSocket) {
      this.webSocketListener = new WebSocketListener(
        this.config.port,
        this.config.endpointPath,
        (ws, clientAddress) =>
          accept(createWebSocketTransport(new NodeWebSocketAdapter(ws)), this.endpointUrls[0], clientAddress),
        { tls: this.config.tls, tlsHandshakeTimeoutMs: this.config.helloTimeoutMs },
      )
    }
    if (this.config.tcpPort !== undefined) {
      this.tcpListener = new TcpListener(this.config.tcpPort, (socket, clientAddress) =>
        accept(new TcpTransport(socket), this.endpointUrls.at(-1) ?? '', clientAddress))
    }
    await this.startListeners()

    // Re-evaluate after start() so the actual bound ports are used for services.
    const urls = this.endpointUrls
    sessionSvc.updateEndpointUrls(urls)
    discoverySvc.updateEndpointUrls(urls)

    this.running = true
    this.logger.info(`OPC UA server started at ${urls.join(' and ')}`)
  }

  private get listeners(): Listener[] {
    return [this.webSocketListener, this.tcpListener].filter((listener) => listener !== undefined)
  }

  /** Starts all listeners, or none if one of them fails, e.g. because its port is in use. */
  private async startListeners(): Promise<void> {
    const results = await Promise.allSettled(this.listeners.map((listener) => listener.start()))
    const failure = results.find((result) => result.status === 'rejected')
    if (failure) {
      const started = this.listeners.filter((_listener, index) => results[index].status === 'fulfilled')
      this.webSocketListener = undefined
      this.tcpListener = undefined
      await Promise.all(started.map((listener) => listener.stop()))
      throw failure.reason
    }
  }

  /** Stops the server and releases all resources. */
  async stop(): Promise<void> {
    if (!this.running) {
      return
    }
    this.logger.info('Stopping OPC UA server')

    this.removeDiagnostics?.()
    this.removeDiagnostics = undefined

    this.subscriptionManager?.disposeAll()
    this.subscriptionManager = undefined
    this.eventDispatcher = undefined
    this.sessionManager?.closeAllSessions()
    this.sessionManager = undefined

    const { listeners } = this
    this.webSocketListener = undefined
    this.tcpListener = undefined
    await Promise.all(listeners.map((listener) => listener.stop()))

    this.running = false
    this.logger.info('OPC UA server stopped')
  }
}

