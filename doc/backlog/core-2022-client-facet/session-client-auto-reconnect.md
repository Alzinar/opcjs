# Session Client Auto Reconnect

**Facet**: Core 2022 Client Facet  
**Type**: Required  
**Status**: ✅ Implemented  

## Description

The Session Client Auto Reconnect conformance unit requires that a client is able to recover its session after a transport-level disconnect without requiring application-level intervention.

The recovery procedure has two tiers:

### Tier 1 — Reuse the existing session (recommended)

When the SecureChannel drops but the session timeout has **not** expired:

1. Re-open the WebSocket / TCP connection.
2. Re-open the SecureChannel (`OpenSecureChannel` with `RequestType = Renew`).
3. Send `ActivateSession` on the **new** SecureChannel, referencing the **existing** `sessionId` and `authenticationToken`.
4. If the server accepts, the session is reactivated and the client continues as if nothing happened.

### Tier 2 — Create a new session

When the existing session has expired, or the server returns `Bad_SessionIdInvalid` / `Bad_SessionNotActivated`:

1. Send `CloseSession` if feasible (best-effort; may fail).
2. Re-open the SecureChannel.
3. Send `CreateSession` followed by `ActivateSession`.
4. Re-establish any subscriptions and monitored items.

### Error conditions that trigger reconnect

| Condition | Source |
|-----------|--------|
| WebSocket `close` event | Transport |
| WebSocket `error` event | Transport |
| `Bad_SecureChannelIdInvalid` | SecureChannel layer |
| `Bad_SecureChannelClosed` | SecureChannel layer |
| `Bad_SessionIdInvalid` | Session layer |
| `Bad_SessionNotActivated` | Session layer |
| `Bad_TcpEndpointUrlInvalid` | TCP layer |

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 §5.6.2 | OpenSecureChannel | `RequestType`: Issue vs Renew |
| OPC 10000-4 §5.7.2 | CreateSession | Initial session establishment |
| OPC 10000-4 §5.7.3 | ActivateSession | Reactivation on a new SecureChannel |
| OPC 10000-4 §5.7.4 | CloseSession | Graceful session teardown |
| OPC 10000-4 §6 | Service Behaviours | Reconnect and re-subscription behaviors |
| OPC 10000-6 §7.1.5 | Error handling | Error messages of the server |

Online: https://reference.opcfoundation.org/Core/Part4/v105/docs/5.6.2  
Online: https://reference.opcfoundation.org/Core/Part4/v105/docs/5.7.3

## Implementation

**Files**:
- `src/client.ts` — recovery of the session
- `src/transportConnection.ts` — opens one connection (WebSocket and Hello/Acknowledge)
- `src/connectionAttempts.ts` — repeats rejected connection attempts and gives up
- `src/reconnectDelay.ts` — time between two reconnects
- `src/failures.ts` — decides which errors are temporary, and which requests may be repeated
- `src/recoveryFailure.ts` — tells the application what the client does not restore

Key method: `withSessionRefresh()` — wraps the service calls of the application and catches:
- `SessionInvalidError` → creates a new session on the same channel
- Transport-level errors (WebSocket close/error) and `Bad_SessionIdInvalid`, `Bad_SessionNotActivated`, `Bad_SecureChannelIdInvalid` → calls `recoverConnection()`

Other answers of the server are passed on. A request that times out is neither repeated nor does it start a reconnect, as the server may still process it. The [keep-alive](./session-client-keepalive.md) detects a dead connection.

### Which requests are repeated

A request is only repeated if that does no harm. The default is not to repeat it.

| Service | Interrupted before the answer | Reason |
|---------|-------------------------------|--------|
| Read | repeated once | Has no effect on the server (OPC 10000-4 §5.11.2) |
| Browse, BrowseNext | started again from the beginning | Continuation points belong to the session and may be gone (§7.9) |
| GetEndpoints | not repeated | Has its own channel; the application calls it again |
| Write, Call | not repeated | May have been executed (§5.11.4, §5.12.2) |
| CreateSubscription, CreateMonitoredItems, DeleteSubscriptions, Cancel | not repeated | Change the state of the server |
| Publish | not repeated | The publish loop starts again on the new connection |
| CreateSession, ActivateSession | only as part of a reconnect | §6.7 |

`ServiceBase.issueOnce()` sends the requests that are not repeated. If the channel is lost before the answer, they fail with a `RequestAbandonedError`: the outcome is unknown. `Bad_SessionClosed` means the same, since the server answers all outstanding requests of a terminated session with it (§5.7.2.1). A request that was never sent because the channel was already closed, or that the server did not execute for lack of a session, is sent after the reconnect.

The SecureChannel reports every lost connection as a `ChannelClosedError` with the original error as `cause`, or as a `SecureChannelError` if the server sent an Error message. It does not matter whether the WebSocket reports an `error` event before `close`, as in browsers and Node.js, or not, as the `ws` package.

Requests that fail at the same time share one recovery, so that no surplus session stays open on the server. `connect()` and `disconnect()` end a recovery that is under way; it then closes the session and channel it has opened.

`recoverConnection()` calls `reconnectAndReactivate()`:
1. Closes the old connection and opens a new one with a new SecureChannel.
2. Attempts `sessionHandler.tryActivateExistingSession()` with the existing `authenticationToken`.
3. Falls back to `sessionHandler.createNewSession()` if step 2 fails, but not if the server does not answer or refuses it only temporarily.

If that fails, `handleFailedReconnect()` either plans the next attempt or gives up:

| Failure | Consequence |
|---------|-------------|
| No connection, no answer in time, connection lost again | retried |
| `Bad_TooManySessions`, `Bad_ServerTooBusy`, `Bad_TcpServerTooBusy`, `Bad_TcpNotEnoughResources`, `Bad_ResourceUnavailable`, `Bad_OutOfMemory`, `Bad_CommunicationError`, `Bad_ServerHalted`, `Bad_Shutdown`, `Bad_Timeout`, `Bad_RequestTimeout`, `Bad_RequestInterrupted` | retried |
| Session or channel not valid (any more), e.g. `Bad_SessionClosed`, `Bad_TcpSecureChannelUnknown` | retried |
| Everything else: login refused, certificate rejected, `Bad_SecurityChecksFailed`, endpoints changed, `Bad_InternalError`, errors of the client itself | gives up |
| Hello message rejected 10 times in a row | gives up, until `connect()` is called |
| Server announces that it will not restart | gives up |

Retries begin after `minReconnectDelayMs`; the delay doubles up to `maxReconnectDelayMs` (§6.7: "delay the retry for a configurable time"). It starts over once a connection has lasted at least as long as the last delay. When the client gives up, it calls `onRecoveryFailed` once. A request of the application still tries to connect, and the client continues if that succeeds.

If the server rejects the Hello message (OPC 10000-6 §7.1.2.5), the attempt is repeated after 2 seconds. After 10 rejections in a row the client gives up: waiting and later requests fail with a `HelloRejectedError` until `connect()` is called.

A new session has no subscriptions, so the client transfers the previous ones to it (`TransferSubscriptions` with `sendInitialValues = false`, §5.14.7). Then, as after every reconnect, it requests lost messages (`Republish`) before it publishes again (§6.7). If the server does not transfer a subscription, the client forgets it and calls `onRecoveryFailed`, instead of sending Publish requests that can only fail. It does the same if a `StatusChangeNotification` ends a subscription, and if the server answers Publish with `Bad_NoSubscription` or another error that is not temporary, e.g. `Bad_ServiceUnsupported`. After `Bad_TooManyPublishRequests` it continues with fewer Publish requests at a time (§5.14.5.3).

## Backlog

- [ ] Configurable delay after a rejected Hello message (currently 2 seconds).
- [x] Call `Republish` after a reconnect, and `TransferSubscriptions` for a new session (OPC 10000-4 §6.7).
- [ ] Restore MonitoredItems after a full session re-creation.

## Related Conformance Units

- [Session Client Base](./session-client-base.md)
- [Session Client KeepAlive](./session-client-keepalive.md)
- [UA Secure Conversation](../ua-tcp-ua-sc-ua-binary/ua-secure-conversation.md)
