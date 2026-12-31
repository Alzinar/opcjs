# Changelog

Changes of `opcjs-base`, `opcjs-client` and `opcjs-server`, which are released together.

## 0.3 (2026-12-31)

Compared with 0.2. Version 0.2 of `opcjs-base` and `opcjs-client` was never published on npm, so an update from 0.1 brings further changes that are not listed here.

### Breaking changes in opcjs-client

- **`opc.tcp://` URLs connect over TCP.** They used to be opened as WebSockets. Use `opc.wss://` for a WebSocket. TCP needs Node.js 20.16, 22.3 or later, and does not work in browsers.
- **Lost subscriptions are created again by the client**, so `onRecoveryFailed` does not report them any more. If you call `subscribe()` there, only do it for the subscriptions it still reports, which are gone for good. Otherwise, you get every value twice. The `subscriptionId` of a subscription can change now.
- **`onPermanentShutdown` is removed.** Use `onServerShutdown` to learn that the server shuts down, and `onRecoveryFailed` to learn that the client has stopped reconnecting.
- **`browse()` rejects with a `ServiceError`** if the node cannot be browsed. It used to return an empty list.

### Breaking changes in opcjs-server

For all applications:

- **Limits are enforced.** Clients get an error if they exceed them, for example with more than 1000 operations per request or 1000 monitored items per subscription. Raise them with the option `limits` if necessary.
- **The URI of namespace 1 is the `applicationUri`** instead of `urn:opcjs-server:default-namespace`. Clients that have saved NodeIds with the old URI have to replace it. NodeIds with the namespace index still work.
- **Standard nodes have their official NodeIds.** Some had wrong ones, or were in namespace 1. If you use `ObjectIds` or `VariableTypeIds`, some values and names have changed. `EstimatedReturnTime` is now `i=12885`.
- **`AddressSpace` contains no demo nodes any more**, such as `Ping`, `ServerView`, `FullArrayOnlyArray` or the temperature variable.
- **Variables without `CurrentRead`** in their access level cannot be read: clients get `BadNotReadable`.
- **Sampling intervals are respected.** Values used to be sampled at the publishing interval. `opcjs-client` requests 1000 ms unless you set `samplingInterval`, so updates can arrive less often than before.
- **Requests without any operation are refused** with `BadNothingToDo`, for example `client.read([])`.

For applications that use the classes behind `OpcUaServer`:

- `Session` has the new required properties `roles` and `clientApplicationUri`. The SessionId is now the NodeId of the session's diagnostics, e.g. `ns=1;s=ServerDiagnostics.Session.1`.
- `ConnectionHandler` takes a `MessageTransport` instead of a WebSocket. Create it with `createWebSocketTransport()` of `opcjs-base`.
- The constructor of `MonitoredItem` and the type `MonitoredItemArgs` have changed, and `takeNotifications()` replaces `drainNotifications()`.
- `SubscriptionManager.endSession()` replaces `deleteSubscriptionsOfSession()`.
- The type `PublishCallback` is not exported any more.

### New in opcjs-client

- [TCP](pkg/client/README.md#transports) in Node.js, in addition to WebSockets.
- [Subscriptions survive more problems](pkg/client/README.md#restored-subscriptions): after a reconnect, the client requests the values it has missed and moves its subscriptions to a new session if necessary. It creates them again if the server has lost them, and tells you with `onSubscriptionRestored`.
- `subscribe()` lists the nodes that the server does not monitor in `failedItems`, and its callback gets the `statusCode` of each value.
- [Large requests](pkg/client/README.md#large-requests) of `read()`, `subscribe()` and `subscribeEvent()` are split according to the limits of the server.
- `getPermissions()` tells what the current user may do with a node.
- `diagnostics` contains the explanations of the server for errors, in the results of `read()` and `callMethod()` and in `ServiceError`. Request them with `returnDiagnostics`.

### New in opcjs-server

- [TCP](pkg/server/README.md#transports) with the option `tcpPort`, in addition to WebSockets or instead of them.
- [TLS](pkg/server/README.md#tls) for WebSockets with the option `tls`. `setTlsCertificate()` replaces the certificate while the server is running.
- [Methods](pkg/server/README.md#methods) that clients can call, with `addressSpace.implementMethod()`.
- [Events](pkg/server/README.md#events) with `raiseEvent()`, including event filters and `ConditionRefresh`. Other parts of Alarms & Conditions are not supported.
- [Roles and permissions](pkg/server/README.md#roles-and-permissions) for nodes and namespaces, and the option `assignRoles`. Without any rules, everyone may still do everything.
- [Diagnostics](pkg/server/README.md#diagnostics) of the server, its sessions and subscriptions with the option `enableDiagnostics`, and explanations for errors if clients request them.
- Subscriptions support `TransferSubscriptions`, `SetTriggering`, and the triggers and deadbands of a `DataChangeFilter`. The server used to accept such filters, but ignored them.
- [Build information](pkg/server/README.md#build-information) with the options `productUri`, `softwareVersion`, `buildNumber` and `buildDate`, instead of placeholders.
- All components of `ServerStatus`, such as `CurrentTime` and `SecondsTillShutdown`. `setServerState()` can announce the time and the reason of a shutdown.
- Connections without a Hello message are closed after 10 seconds, see the option `helloTimeoutMs`.

### Fixed

opcjs-client:

- Values were lost on every reconnect.
- The client stopped publishing if the callback of a subscription threw an error.
- The client stopped reconnecting after the shutdown of a server that announced no return time, such as those with UA-.NETStandard.

opcjs-server:

- `stop()` never finished while a WebSocket client was connected.
- Idle subscriptions expired although their client was active, and notifications beyond `maxNotificationsPerPublish` were lost.
- Monitored items with 64 bit integers did not work.
- `ServerArray` and the `productUri` contained wrong URIs, and the endpoints a wrong transport profile for WebSockets.

opcjs-base:

- A message with the size 0 caused an endless loop in the receiver, even before a login.
- The sizes of the send and receive buffers were swapped in the handshake.
- `StatusCodeGetFlagBits()` read `Overflow` and the limit bits from the wrong positions.
- `Variant.equals()` threw an error for 64 bit integers, and took `NaN` and the infinities for equal.
- The locale and the text of a `DiagnosticInfo` were swapped.
- Processes that created certificates in the same directory at once could mix them up. Servers then refused every secured connection.
