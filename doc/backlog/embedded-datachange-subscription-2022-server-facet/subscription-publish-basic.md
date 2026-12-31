# Subscription Publish Basic

**Facet**: Embedded DataChange Subscription 2022 Server Facet  
**Type**: Required  
**Status**: ✅ Implemented

## Description

> Support at least 2 Publish Service requests per Session.

Publish requests are parked on a session-scoped `PublishRequestQueue` (`pkg/server/src/subscription/publishRequestQueue.ts`), shared by every Subscription owned by the same session, rather than being bound to a single Subscription. Any number of Publish requests (up to the queue cap — see [subscription-publish-request-queue-overflow.md](./subscription-publish-request-queue-overflow.md)) may be parked concurrently and are served FIFO as notifications or keep-alives become available on any owned Subscription.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 §5.14.5 | Publish | Service definition |
| OPC 10000-4 §5.14.1.3 | Publish request queue | Recommended depth |

Online: https://reference.opcfoundation.org/Core/Part4/v105/docs/5.14.5

## Implementation

- `pkg/server/src/subscription/publishRequestQueue.ts` — `PublishRequestQueue`, one instance per Session, shared by its Subscriptions. Holds the waiting Publish requests, the late Subscriptions (highest priority first, then longest waiting) and status changes that are still to be sent. Requests of a closed SecureChannel are discarded.
- `pkg/server/src/subscription/subscription.ts` — implements the state table of §5.14.1.2: `onPublishingTick` samples the items and, if a message is due, answers a queued request or becomes late.
- `pkg/server/src/subscription/subscriptionManager.ts` — owns the queues and passes each Publish request to the queue of its Session.
- `pkg/server/src/services/subscriptionService.ts` — processes the acknowledgements and hands the request to the manager.
