# Base Info Diagnostics

**Facet**: Core 2022 Server Facet  
**Type**: Optional  
**Status**: ✅ Implemented  

## Description

The server must support the collection of diagnostic information and expose it under the `ServerDiagnostics` Object of the `Server` Object.

**Server responsibilities**:
- Expose `Server.ServerDiagnostics` (`ServerDiagnosticsType`) always present in the AddressSpace.
- Expose `EnabledFlag` (writable Boolean) on `ServerDiagnostics`.
- When `EnabledFlag = true`, expose and populate:
  - `ServerDiagnosticsSummary` — aggregate counters (sessions, subscriptions, requests, errors)
  - `SubscriptionDiagnosticsArray` — per-subscription diagnostic data
  - `SessionsDiagnosticsSummary` — per-session diagnostic data including `SessionDiagnosticsArray` and `SessionSecurityDiagnosticsArray`

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-5 | §6.3.3 | ServerDiagnosticsType |
| profiles.opcfoundation.org | [CU 3192](https://profiles.opcfoundation.org/conformanceunit/3192) | Base Info Diagnostics |

## Implementation

- `pkg/server/src/diagnostics/` counts requests, Sessions and Subscriptions while the collection is enabled.
- `pkg/server/src/addressSpace/diagnosticsNodes.ts` publishes them. The nodes of single Sessions and Subscriptions only exist while the collection is enabled; the `SessionId` is the NodeId of the diagnostics of the Session.
- `ServerOptions.enableDiagnostics` (default `false`) enables the collection from the start. Clients can change it with `EnabledFlag`; enabling it resets the counters.
- `SessionSecurityDiagnosticsArray`, `SessionSecurityDiagnostics` and `CurrentRoleIds` are only visible for the Role `SecurityAdmin` on an encrypted channel.
- `SessionAbortCount` is always 0, because the server never closes a Session due to an error.

**Tests**: `pkg/server/tests/diagnostics.test.ts`, `tst/node/tests/diagnostics.ts`, `ref/uaNet{1,2}/RefClient/OpcjsDiagnosticsTests.cs`
