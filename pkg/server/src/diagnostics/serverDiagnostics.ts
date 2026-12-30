import {
  ActivateSessionRequest,
  ApplicationDescription,
  ApplicationTypeEnum,
  CreateSessionRequest,
  type IOpcType,
  LocalizedText,
  type NodeId,
  ServerDiagnosticsSummaryDataType,
  SessionDiagnosticsDataType,
  SessionSecurityDiagnosticsDataType,
  type StatusCode,
  type SubscriptionDiagnosticsDataType,
  type UaString,
} from 'opcjs-base'

import type { Session } from '../sessions/session.js'
import type { SessionManager } from '../sessions/sessionManager.js'
import type { Subscription } from '../subscription/subscription.js'
import type { SubscriptionManager } from '../subscription/subscriptionManager.js'
import type {
  DiagnosticsSource, SessionDiagnosticsSource, SubscriptionDiagnosticsSource,
} from './diagnosticsSource.js'
import { isBad, isSecurityStatus } from './securityStatus.js'
import { SessionCounters } from './sessionCounters.js'

/** Users of a Session that are remembered. OPC UA Part 5 §12.12 requires at least 2. */
const MAX_USER_HISTORY_LENGTH = 10

const TRANSPORT_WITHOUT_URL = 'opc.wss'

type SummaryCounter =
  | 'cumulatedSessionCount'
  | 'securityRejectedSessionCount'
  | 'rejectedSessionCount'
  | 'sessionTimeoutCount'
  | 'cumulatedSubscriptionCount'
  | 'securityRejectedRequestsCount'
  | 'rejectedRequestsCount'

/** What the client told when it created the Session, and what has happened since then. */
type SessionRecord = {
  readonly request: CreateSessionRequest
  localeIds: UaString[]
  /** Names of the users, the current one last. Anonymous ones have no name. */
  readonly userNames: UaString[]
  counters: SessionCounters
}

/** Is told about changes that concern the nodes of the diagnostics. */
export type DiagnosticsObserver = {
  onSessionCreated(session: SessionDiagnosticsSource): void
  onSessionEnded(sessionId: NodeId): void
  onSubscriptionCreated(subscription: SubscriptionDiagnosticsSource): void
  onSubscriptionTransferred(subscription: SubscriptionDiagnosticsSource, previousSessionId: NodeId): void
  onSubscriptionDeleted(subscriptionId: number): void
}

/**
 * Collects diagnostics of a running server: counters of requests, Sessions and Subscriptions.
 *
 * Counters stay as they are while the collection is disabled, and start again when it is enabled
 * (OPC UA Part 5 §6.3.3).
 */
export class ServerDiagnostics implements DiagnosticsSource {
  observer?: DiagnosticsObserver
  private enabled = false
  private readonly counts = new Map<SummaryCounter, number>()
  /** Exists for every Session, also while the collection is disabled, because it may be enabled later. */
  private readonly records = new WeakMap<Session, SessionRecord>()

  constructor(
    private readonly sessionManager: SessionManager,
    private readonly subscriptionManager: SubscriptionManager,
    /** Counts the Views of the server. */
    private readonly getViewCount: () => number = () => 0,
  ) {
    sessionManager.onSessionEnded = (session, isTimeout) => {
      if (isTimeout) {
        this.count('sessionTimeoutCount')
      }
      this.observer?.onSessionEnded(session.sessionId)
    }
    subscriptionManager.isCounting = () => this.enabled
    subscriptionManager.observer = {
      onCreated: subscription => {
        this.count('cumulatedSubscriptionCount')
        this.observer?.onSubscriptionCreated(toSubscriptionSource(subscription))
      },
      onTransferred: (subscription, previousSessionId) =>
        this.observer?.onSubscriptionTransferred(toSubscriptionSource(subscription), previousSessionId),
      onDeleted: subscription => this.observer?.onSubscriptionDeleted(subscription.subscriptionId),
    }
  }

  get isEnabled(): boolean {
    return this.enabled
  }

  /** Enabling resets all counters, even if the collection was enabled before. */
  setEnabled(isEnabled: boolean): void {
    this.enabled = isEnabled
    if (!isEnabled) {
      return
    }
    this.counts.clear()
    // These include the current ones (OPC UA Part 5 §12.9).
    this.count('cumulatedSessionCount', this.sessionManager.sessionCount)
    this.count('cumulatedSubscriptionCount', this.subscriptionManager.count)
    this.subscriptionManager.getSubscriptions().forEach(({ counters }) => counters.reset())
    this.sessionManager.getSessions().forEach(session => {
      this.getRecord(session).counters = new SessionCounters()
    })
  }

  /** To be called for a new Session. */
  onSessionCreated(session: Session, request: CreateSessionRequest): void {
    this.records.set(session, { request, localeIds: [], userNames: [], counters: new SessionCounters() })
    this.count('cumulatedSessionCount')
    this.observer?.onSessionCreated(this.toSessionSource(session))
  }

  /** To be called for each successful activation of a Session. */
  onSessionActivated(session: Session, { localeIds }: ActivateSessionRequest): void {
    const record = this.getRecord(session)
    if (localeIds && localeIds.length > 0) {
      // An empty list keeps the previous one (OPC UA Part 4 §5.7.3.2).
      record.localeIds = [...localeIds]
    }
    const userName = session.userName ?? null
    if (record.userNames.length === 0 || record.userNames.at(-1) !== userName) {
      record.userNames.push(userName)
    }
    if (record.userNames.length > MAX_USER_HISTORY_LENGTH) {
      // The first one created the Session, so it stays.
      record.userNames.splice(1, 1)
    }
  }

  /**
   * Counts a request.
   *
   * @param session - Session of the request, if there is one
   * @returns Has to be called with the service result, as soon as it is known.
   */
  startRequest(request: IOpcType, session: Session | undefined): (serviceResult: StatusCode) => void {
    if (this.enabled && session !== undefined) {
      this.getRecord(session).counters.addRequest(request)
    }
    return serviceResult => {
      if (!this.enabled || !isBad(serviceResult)) {
        return
      }
      const isSecurityError = isSecurityStatus(serviceResult)
      if (session !== undefined) {
        this.getRecord(session).counters.addError(request, isSecurityError)
      }
      this.count('rejectedRequestsCount')
      this.count('securityRejectedRequestsCount', Number(isSecurityError))
      if (request instanceof CreateSessionRequest || request instanceof ActivateSessionRequest) {
        this.count('rejectedSessionCount')
        this.count('securityRejectedSessionCount', Number(isSecurityError))
      }
    }
  }

  getSummary(): ServerDiagnosticsSummaryDataType {
    const get = (counter: SummaryCounter): number => this.counts.get(counter) ?? 0
    const intervals = this.subscriptionManager.getSubscriptions().map(sub => sub.revisedPublishingInterval)
    return Object.assign(new ServerDiagnosticsSummaryDataType(), {
      serverViewCount: this.getViewCount(),
      currentSessionCount: this.sessionManager.sessionCount,
      cumulatedSessionCount: get('cumulatedSessionCount'),
      securityRejectedSessionCount: get('securityRejectedSessionCount'),
      rejectedSessionCount: get('rejectedSessionCount'),
      sessionTimeoutCount: get('sessionTimeoutCount'),
      // The server never closes a Session because of an error.
      sessionAbortCount: 0,
      currentSubscriptionCount: this.subscriptionManager.count,
      cumulatedSubscriptionCount: get('cumulatedSubscriptionCount'),
      publishingIntervalCount: new Set(intervals).size,
      securityRejectedRequestsCount: get('securityRejectedRequestsCount'),
      rejectedRequestsCount: get('rejectedRequestsCount'),
    })
  }

  getSessions(): SessionDiagnosticsSource[] {
    return this.sessionManager.getSessions().map(session => this.toSessionSource(session))
  }

  getSubscriptions(): SubscriptionDiagnosticsSource[] {
    return this.subscriptionManager.getSubscriptions().map(toSubscriptionSource)
  }

  private toSessionSource(session: Session): SessionDiagnosticsSource {
    return {
      sessionId: session.sessionId,
      name: this.getRecord(session).request.sessionName || session.sessionId.toString(),
      getDiagnostics: () => this.getSessionDiagnostics(session),
      getSecurityDiagnostics: () => this.getSessionSecurityDiagnostics(session),
      getSubscriptions: () => this.getSubscriptionsOf(session).map(sub => sub.getDiagnostics()),
      getRoleIds: () => session.roles,
    }
  }

  private getSubscriptionsOf(session: Session): Subscription[] {
    return this.subscriptionManager.getSubscriptions(session.authenticationToken)
  }

  private getSessionDiagnostics(session: Session): SessionDiagnosticsDataType {
    const { request, localeIds, counters } = this.getRecord(session)
    const subscriptions = this.getSubscriptionsOf(session)
    return Object.assign(new SessionDiagnosticsDataType(), {
      sessionId: session.sessionId,
      sessionName: request.sessionName ?? null,
      clientDescription: request.clientDescription ?? makeEmptyDescription(),
      serverUri: request.serverUri ?? null,
      endpointUrl: request.endpointUrl ?? null,
      localeIds,
      actualSessionTimeout: session.revisedTimeoutMs,
      maxResponseMessageSize: request.maxResponseMessageSize ?? 0,
      clientConnectionTime: session.createdAt,
      clientLastContactTime: session.lastActivityAt,
      currentSubscriptionsCount: subscriptions.length,
      currentMonitoredItemsCount: subscriptions.reduce((sum, sub) => sum + sub.monitoredItemCount, 0),
      currentPublishRequestsInQueue: this.subscriptionManager.getPublishRequestCount(session.authenticationToken),
      unauthorizedRequestCount: counters.unauthorizedRequestCount,
      ...counters.toRecord(),
    })
  }

  private getSessionSecurityDiagnostics(session: Session): SessionSecurityDiagnosticsDataType {
    const { sessionId, userName, isActivated, security } = session
    const { request, userNames } = this.getRecord(session)
    return Object.assign(new SessionSecurityDiagnosticsDataType(), {
      sessionId,
      clientUserIdOfSession: userNames[0] ?? null,
      clientUserIdHistory: [...userNames],
      // Names of the UserTokenType enumeration.
      authenticationMechanism: !isActivated ? null : userName === undefined ? 'Anonymous' : 'UserName',
      encoding: 'UA Binary',
      transportProtocol: getScheme(request.endpointUrl),
      securityMode: security.mode,
      securityPolicyUri: security.policy.uri,
      clientCertificate: security.certificates?.remoteCertificate ?? request.clientCertificate ?? null,
    })
  }

  private getRecord(session: Session): SessionRecord {
    let record = this.records.get(session)
    if (record === undefined) {
      record = { request: new CreateSessionRequest(), localeIds: [], userNames: [], counters: new SessionCounters() }
      this.records.set(session, record)
    }
    return record
  }

  private count(counter: SummaryCounter, by = 1): void {
    if (this.enabled) {
      this.counts.set(counter, (this.counts.get(counter) ?? 0) + by)
    }
  }
}

function toSubscriptionSource(subscription: Subscription): SubscriptionDiagnosticsSource {
  return {
    subscriptionId: subscription.subscriptionId,
    get sessionId() {
      return subscription.owner.sessionId
    },
    getDiagnostics: (): SubscriptionDiagnosticsDataType => subscription.getDiagnostics(),
  }
}

function getScheme(endpointUrl: UaString | undefined): string {
  return /^([a-z][a-z0-9+.-]*):/i.exec(endpointUrl ?? '')?.[1].toLowerCase() ?? TRANSPORT_WITHOUT_URL
}

function makeEmptyDescription(): ApplicationDescription {
  return Object.assign(new ApplicationDescription(), {
    applicationUri: null,
    productUri: null,
    applicationName: new LocalizedText(undefined, ''),
    applicationType: ApplicationTypeEnum.Client,
    gatewayServerUri: null,
    discoveryProfileUri: null,
    discoveryUrls: [],
  })
}
