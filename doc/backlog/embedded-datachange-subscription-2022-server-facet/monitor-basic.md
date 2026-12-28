# Monitor Basic

**Facet**: Embedded DataChange Subscription 2022 Server Facet  
**Type**: Required  
**Status**: ✅ Implemented

## Description

> Support the following MonitoredItem Services: `CreateMonitoredItems`, `ModifyMonitoredItems`, `DeleteMonitoredItems` and `SetMonitoringMode`.

| Service | Spec § | Status | Notes |
|---------|--------|--------|-------|
| CreateMonitoredItems | 5.13.2 | ✅ | Returns the errors of Part 4 §5.13.2.3 and §5.13.2.4, e.g. `BadNodeIdUnknown` and `BadNothingToDo`. |
| ModifyMonitoredItems | 5.13.3 | ✅ | Replaces all parameters. Revises `queueSize` (clamped to `MaxMonitoredItemsQueueSize`) and `samplingInterval` (never shorter than requested, 50 ms to 1 hour). |
| SetMonitoringMode | 5.13.4 | ✅ | Wired through `ServiceDispatcher` → `MonitoredItemService.setMonitoringMode` → `Subscription.setMonitoringMode`. |
| DeleteMonitoredItems | 5.13.6 | ✅ | Returns `BadMonitoredItemIdInvalid` for unknown items. |

`SetTriggering` (§5.13.5) is supported as well, although this unit does not require it.

Items in the mode `Sampling` queue values without reporting them. `Disabled` deletes the queue, and the first sample after it is always reported.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 §5.13 | Monitored Items service set | Overview |
| OPC 10000-4 §5.13.2 | CreateMonitoredItems | Service definition |
| OPC 10000-4 §5.13.3 | ModifyMonitoredItems | Service definition |
| OPC 10000-4 §5.13.4 | SetMonitoringMode | Service definition |
| OPC 10000-4 §5.13.6 | DeleteMonitoredItems | Service definition |

Online: https://reference.opcfoundation.org/Core/Part4/v105/docs/5.13

## Implementation

- `pkg/server/src/subscription/monitoredItem.ts` — samples, queue with discard policy and Overflow bit.
- `pkg/server/src/subscription/subscription.ts` — sampling timers, monitoring modes and triggering links of the items owned by the Subscription.
- `pkg/server/src/services/monitoredItemService.ts` — `CreateMonitoredItems` / `ModifyMonitoredItems` / `DeleteMonitoredItems` / `SetMonitoringMode` / `SetTriggering`.
- `pkg/server/src/services/serviceDispatcher.ts` — routes all of them to `MonitoredItemService`.
