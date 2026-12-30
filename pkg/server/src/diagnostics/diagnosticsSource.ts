import type {
  NodeId,
  ServerDiagnosticsSummaryDataType,
  SessionDiagnosticsDataType,
  SessionSecurityDiagnosticsDataType,
  SubscriptionDiagnosticsDataType,
} from 'opcjs-base'

/** Current diagnostics of a Session. */
export type SessionDiagnosticsSource = {
  readonly sessionId: NodeId
  readonly name: string
  getDiagnostics(): SessionDiagnosticsDataType
  getSecurityDiagnostics(): SessionSecurityDiagnosticsDataType
  getSubscriptions(): SubscriptionDiagnosticsDataType[]
  getRoleIds(): readonly NodeId[]
}

/** Current diagnostics of a Subscription. */
export type SubscriptionDiagnosticsSource = {
  readonly subscriptionId: number
  /** Session that the Subscription belongs to, or belonged to if it has ended. */
  readonly sessionId: NodeId
  getDiagnostics(): SubscriptionDiagnosticsDataType
}

/** What the running server tells about itself in `Server/ServerDiagnostics` (OPC UA Part 5 §6.3.3). */
export type DiagnosticsSource = {
  getSummary(): ServerDiagnosticsSummaryDataType
  getSessions(): SessionDiagnosticsSource[]
  getSubscriptions(): SubscriptionDiagnosticsSource[]
}
