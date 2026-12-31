# Base Info Client Estimated Return Time

**Facet**: Core 2022 Client Facet  
**Type**: Optional  
**Status**: ✅ Implemented  

## Description

When a server is about to shut down, it publishes an `EstimatedReturnTime` property under the `Server` object.  
A client claiming this conformance unit uses that timestamp to schedule reconnect attempts intelligently, rather than polling at a fixed rate.

### EstimatedReturnTime node

| Attribute | Value |
|-----------|-------|
| NodeId | `ns=0; i=12885` |
| BrowseName | `EstimatedReturnTime` |
| DataType | `DateTime` |
| Description | UTC time when the server is expected to become available again. `MinDateTime` means that no estimate is known (§9.4). |

### Client behaviour

When the server announces a shutdown (`ServerStatus/State = Shutdown`) the client should:
1. Read `Server/EstimatedReturnTime` (NodeId `ns=0; i=12885`).
2. If the value is a valid future timestamp, schedule the first reconnect attempt at that time.
3. If the value is `MinDateTime`, reconnect after a configured delay, as without the property.
4. Apply exponential backoff for subsequent retries if the server is not yet available at the estimated time.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-5 §6.3.1 | ServerType | Property `EstimatedReturnTime` |
| OPC 10000-5 §9.4 | RequestServerStateChange | Null value of `EstimatedReturnTime`: no estimate is known, or the server is running |
| OPC 10000-5 §12.6.3 | ServerState | Enumeration: Running, Failed, NoConfiguration, Suspended, Shutdown, Test, CommunicationFault, Unknown |
| OPC 10000-4 §5.7.3 | ActivateSession | Used during reconnect to reactivate an existing session |

Online: https://reference.opcfoundation.org/Core/Part5/v105/docs/12.6

## Implementation

✅ Implemented.

### `Client.computeReconnectDelayMs()` (private, `src/client.ts`)

Reads `Server/EstimatedReturnTime` (ns=0, i=12885) after shutdown is detected and
returns the reconnect delay:

| Server response | Client behaviour |
|---|---|
| Valid future `DateTime` | delay = `EstimatedReturnTime − now` |
| Past `DateTime` | delay = `configuration.minReconnectDelayMs` (server should already be back) |
| OPC UA `MinDateTime` (1601-01-01, no estimate) / `null` / non-Date / read error | fall back to `configuration.shutdownReconnectDelayMs` |

### `Client.handleServerShutdownDetected()` (private)

Now calls `computeReconnectDelayMs()` before scheduling the reconnect `setTimeout`.
Until then, a lost connection does not start a reconnect; only a request of the application does.
If the server is not back at the estimated time, the client repeats the reconnect with a growing delay,
see [Session Client Auto Reconnect](./session-client-auto-reconnect.md).

### Constants added

| Constant | Value | Purpose |
|---|---|---|
| `ESTIMATED_RETURN_TIME_NODE_ID` | `ns=0; i=12885` | Node to read |
| `OPC_UA_MIN_DATE_TIME_MS` | `-11_644_473_600_000` | MinDateTime in JS epoch ms |

### Tests

`tests/estimatedReturnTime.test.ts` — covers `computeReconnectDelayMs` and the
full `handleServerShutdownDetected` integration path.  
`tests/reconnectRetries.test.ts` — no reconnect before the estimated time, retries after it.  
`tst/node/tests/shared.ts` — `verifyReconnectAfterShutdown` against the opcjs RefServer.

## Related Conformance Units

- [Session Client Auto Reconnect](./session-client-auto-reconnect.md)
- [Session Client Detect Shutdown](./session-client-detect-shutdown.md)
