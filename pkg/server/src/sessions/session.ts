import type { ChannelSecurity, EphemeralKeyPair, NodeId } from 'opcjs-base'

import type { ContinuationPointEntry } from '../services/viewService.js'

/**
 * Represents a single server-side OPC UA session.
 *
 * Created by {@link SessionManager.createSession} and activated by
 * {@link SessionManager.activateSession}.  All fields are set at creation
 * time; `isActivated` and `lastActivityAt` are mutated as the session
 * progresses through its lifecycle.
 *
 * @see OPC UA Part 4 §5.6.2 CreateSession / §5.6.3 ActivateSession
 */
export type Session = {
  /** NodeId that uniquely identifies this session within the server. */
  readonly sessionId: NodeId
  /**
   * Token carried in every request header to look up the session.
   * Generated independently of `sessionId` — clients must keep it secret.
   */
  readonly authenticationToken: NodeId
  /** Nonce of the client's CreateSession request; empty without security. */
  readonly clientNonce: Uint8Array
  /** Random nonce last sent to the client in a CreateSession or ActivateSession response. */
  serverNonce: Uint8Array
  /**
   * Last ephemeral key sent to the client, which encrypts its next password with it (OPC UA Part 6
   * §6.8.2). It is replaced after a successful login.
   */
  ephemeralKey?: EphemeralKeyPair
  /** Name of the user; undefined if the user is anonymous or has not logged in yet. */
  userName?: string
  /**
   * Roles of the user and the client application, which decide about their permissions. Empty until the
   * session is activated, and determined again with every activation.
   */
  roles: readonly NodeId[]
  /** URI of the client application as it was stated, verified with its certificate on a secured channel. */
  readonly clientApplicationUri: string
  /** Policy, mode and certificates of the secure channel that created this session. */
  readonly security: ChannelSecurity
  /** Negotiated session timeout in milliseconds. */
  readonly revisedTimeoutMs: number
  /** channelId of the only secure channel that may currently use this session. */
  boundChannelId: number
  /** True once `ActivateSession` has succeeded at least once. */
  isActivated: boolean
  /** When the session was created. */
  readonly createdAt: Date
  /** Timestamp of the most recent service request on this session. */
  lastActivityAt: Date
  /**
   * Outstanding `Browse` / `BrowseNext` continuation points for this
   * session, keyed by a hex token. Session-scoped: discarded when the
   * session ends (OPC UA Part 4 §5.8.2/§5.8.3).
   */
  readonly continuationPoints: Map<string, ContinuationPointEntry>
  /**
   * NodeIds registered via `RegisterNodes` for this session, keyed by their
   * string form. Session-scoped: discarded when the session ends
   * (OPC UA Part 4 §5.8.5).
   */
  readonly registeredNodes: Set<string>
}

