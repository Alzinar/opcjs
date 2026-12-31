# Base Info Server Capabilities Subscriptions

**Facet**: Embedded DataChange Subscription 2022 Server Facet  
**Type**: Required  
**Status**: ✅ Implemented

## Description

> Exposes AggregateFunctions, MaxSubscriptions, MaxMonitoredItems, MaxSubscriptionsPerSession and MaxMonitoredItemsPerSubscription of the ServerCapabilities Object as well as MaxMonitoredItemsPerCall of the OperationLimits Object.

These nodes live under `Server/ServerCapabilities` and `Server/ServerCapabilities/OperationLimits` (Part 5 §6.3.2 / §6.3.11). The server enforces the values. The option `limits` changes them (`pkg/server/src/configuration/serverLimits.ts`).

| BrowseName | NodeId | Type | Value |
|------------|--------|------|-------|
| `MaxSubscriptions` | i=24096 | UInt32 | 1000 |
| `MaxMonitoredItems` | i=24097 | UInt32 | 10000 |
| `MaxSubscriptionsPerSession` | i=24098 | UInt32 | 100 |
| `MaxMonitoredItemsPerSubscription` | i=24104 | UInt32 | 1000 |
| `MaxMonitoredItemsPerCall` (OperationLimits) | i=11714 | UInt32 | 1000 |
| `AggregateFunctions` (folder) | i=2997 | Folder of `AggregateFunctionType` | empty (no HistoryRead aggregates implemented) |

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-5 §6.3.2 | ServerCapabilitiesType | Capability variables |
| OPC 10000-5 §6.3.11 | OperationLimitsType | Per-service limits |

Online: https://reference.opcfoundation.org/Core/Part5/v105/docs/6.3.2

## Implementation

- `pkg/server/src/addressSpace/wellKnownIds.ts` — `ObjectIds.ServerCapabilities_MaxSubscriptions` etc.
- `pkg/server/src/addressSpace/addressSpace.ts` — `populateServerObject()` creates the variables/folder and links them via `HasProperty` / `HasComponent`.
- Tested in `pkg/server/tests/addressSpace.test.ts`.
