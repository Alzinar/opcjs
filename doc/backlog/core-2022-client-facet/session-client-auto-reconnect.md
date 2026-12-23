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

Key method: `withSessionRefresh()` — wraps every service call and catches:
- `SessionInvalidError` → creates a new session on the same channel
- Transport-level errors (WebSocket close/error) → calls `reconnectAndReactivate()`

Requests that fail at the same time share one recovery, so that no surplus session stays open on the server. `connect()` and `disconnect()` end a recovery that is under way; it then closes the session and channel it has opened.

`reconnectAndReactivate()`:
1. Closes the old connection and opens a new one with a new SecureChannel.
2. Attempts `sessionHandler.tryActivateExistingSession()` with the existing `authenticationToken`.
3. Falls back to `sessionHandler.createNewSession()` if step 2 fails.

If the server rejects the Hello message (OPC 10000-6 §7.1.2.5), the attempt is repeated after 2 seconds. After 10 rejections in a row the client gives up: waiting and later requests fail with a `HelloRejectedError` until `connect()` is called. Network failures are not repeated by the reconnect itself, but by the next request.

## Backlog

- [ ] Configurable reconnect backoff strategy (currently a fixed delay of 2 seconds after a rejection).
- [ ] Notify the application when the client gives up; only requests report it so far.
- [ ] Restore MonitoredItems after a full session re-creation.

## Related Conformance Units

- [Session Client Base](./session-client-base.md)
- [Session Client KeepAlive](./session-client-keepalive.md)
- [UA Secure Conversation](../ua-tcp-ua-sc-ua-binary/ua-secure-conversation.md)
