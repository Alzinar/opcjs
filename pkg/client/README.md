# opcjs-client

An OPC UA client library for TypeScript targeting the browser and Node.js, built on top of `opcjs-base`.

## Installation

```sh
npm install opcjs-client opcjs-base
```

## Quick Start

```ts
import { Client, ConfigurationClient, UserIdentity } from 'opcjs-client'
import { NodeId } from 'opcjs-base'

const config = ConfigurationClient.getSimple('MyApp', 'MyCompany')
const client = new Client('opc.tcp://localhost:4840', config, UserIdentity.newAnonymous())

await client.connect()

// Read a node value
const results = await client.read([NodeId.newNumeric(0, 2258)]) // CurrentTime
console.log(results[0].value)

await client.disconnect()
```

## API

### `new Client(endpointUrl, configuration, identity)`

Creates a new client instance. Does not connect until `connect()` is called.

| Parameter | Type | Description |
|-----------|------|-------------|
| `endpointUrl` | `string` | OPC UA server endpoint, see [Transports](#transports) (e.g. `opc.tcp://host:4840`) |
| `configuration` | `ConfigurationClient` | Application description, encoder/decoder, and security settings |
| `identity` | `UserIdentity` | Credentials used for `ActivateSession` |

### Transports

The scheme of the `endpointUrl` selects the transport:

| URL | Transport | Runs in |
|-----|-----------|---------|
| `opc.tcp://` | TCP; the default port is 4840 | Node.js 20.16, 22.3 or later |
| `opc.wss://`, `wss://` | WebSocket with TLS | Browsers, and Node.js with a global `WebSocket` |

In a browser, connecting to an `opc.tcp://` URL fails, because browsers have no TCP sockets.

### `client.getEndpoints(): Promise<EndpointDescription[]>`

Opens a transient SecureChannel to the configured `endpointUrl`, sends `GetEndpoints` (OPC UA Part 4 §5.4.4), and returns the advertised `EndpointDescription`s without creating a Session. Use this to let an operator or configuration pick a `SecurityPolicy`/`MessageSecurityMode` before calling `connect()` (Discovery Client Configure Endpoint conformance unit).

```ts
const endpoints = await client.getEndpoints()
const chosen = endpoints.find(e => e.securityPolicyUri?.endsWith('#None'))
await client.connect(chosen)
```

### `client.connect(endpoint?: EndpointDescription): Promise<void>`

Opens the TCP connection or WebSocket, establishes a SecureChannel, creates an OPC UA session, and starts the keep-alive timer.

When `endpoint` is provided (e.g. from `getEndpoints()` or a config file), its `endpointUrl` is used directly, bypassing the endpoint selection normally performed during connect. Omit it to use the `endpointUrl` passed to the `Client` constructor, as before.

Reconnects automatically on channel drops (Session Auto Reconnect, OPC UA Part 4 §5.7.1):
1. Attempts `ActivateSession` on the new channel to reuse the existing session.
2. Falls back to a full `CreateSession` + `ActivateSession` if reactivation fails.

If the server rejects the connection itself (it answers the Hello message with an Error, e.g. because it does not know the endpoint URL or is too busy), the client tries again every 2 seconds and gives up after 10 rejections in a row. `connect()`, `getEndpoints()` and all requests waiting for a reconnect then reject with a `HelloRejectedError`, whose `statusCode` is the one sent by the server. After giving up, later requests reject immediately until `connect()` is called again. If the server cannot be reached at all, `connect()` rejects after the first attempt.

If the login is rejected, the client closes the session it created before `connect()` throws the error.

Requests such as `read()` that are sent while `connect()` is under way wait for it, and fail if it fails. Before `connect()`, and after one that failed, they reject at once.

### Request timeout

If the server does not answer a request within `configuration.requestTimeoutMs` (default: 60 000 ms), the request rejects with a `RequestTimeoutError` (`statusCode` = `BadRequestTimeout`, exported by `opcjs-base`). The same limit applies to `connect()` for each of its steps, including the answer to the Hello message, and to `getEndpoints()`. Only opening the connection has a fixed limit of 10 seconds. The server receives it as `timeoutHint` of the request (OPC UA Part 4 §7.32).

```ts
const config = ConfigurationClient.getSimple('MyApp', 'MyCompany')
config.requestTimeoutMs = 10_000 // 0 = no limit
```

- **The client does not repeat the request**, because the server may have processed it. Choose a timeout that is long enough for the slowest method you call; it cannot be set for a single call.
- A timeout alone does not cause a reconnect, see [Lost connections](#lost-connections).
- Publish requests have no timeout, since the server only answers them when there is something to report.

### Lost connections

The client reconnects on its own and activates its session again (OPC UA Part 4 §6.7). It notices a lost connection as follows:

- With a subscription: at once if the connection is closed or reset, otherwise when no subscription has reported anything for the shortest keep-alive interval (`revisedPublishingInterval` × `revisedMaxKeepAliveCount`) plus the request timeout.
- Without a subscription, or if the subscriptions report less often than every `keepAliveIntervalMs`: when it reads the server status, which it does at that interval (default: 25 000 ms), and the connection is closed or the server does not answer in time.
- With `requestTimeoutMs = 0`, it only notices connections that are closed or reset.
- In any case with the next request, if the connection is closed or reset.

If the reconnect fails because the server cannot be reached or refuses the client only temporarily, for example with `BadTooManySessions`, `BadServerTooBusy`, `BadResourceUnavailable` or `BadShutdown`, the client repeats it until it succeeds: after `minReconnectDelayMs` (default: 1 000 ms), and then with a delay that doubles with each failure up to `maxReconnectDelayMs` (default: 30 000 ms). The same goes for a connection that is lost again and again. A request always tries to reconnect at once.

The client stops reconnecting on its own if repeating it would be pointless: the server refuses the login or the certificate, its endpoints have changed, it answers with any other error that is not known to be temporary, or it rejects the connection 10 times in a row. It then calls `onRecoveryFailed`.

#### `client.onRecoveryFailed?: (failure: RecoveryFailure) => void`

Called when something is lost that the client does not restore on its own:

```ts
client.onRecoveryFailed = (failure) => {
  if (failure.affected === 'connection') {
    // The client has stopped reconnecting. Call connect() to start again. This drops
    // the subscriptions without another report, so call subscribe() again as well.
    showError(failure.error)
  } else {
    // The connection works or is being restored, but the client could not restore these subscriptions.
    console.warn(failure.subscriptionIds, failure.error)
    void subscribeAgain()
  }
}
```

- With `affected: 'connection'`, it is called once each time the client stops. The next request still tries to connect, except after 10 rejections in a row; if it succeeds, the client monitors the connection again.
- With `affected: 'subscriptions'`, the subscriptions are gone for good: the server had lost them and refused to [create them again](#restored-subscriptions), it ended them for a reason of its own, or it refuses to report anything for them.
  **Breaking change:** Subscriptions that the client restores are not reported here any more. Do not call `subscribe()` for them, otherwise you get every value twice.
- It is not called after `disconnect()`, nor if `connect()` itself fails.
- `connect()` and `subscribe()` can be called from within the callback, and errors it throws do not affect the client. If no callback is set, the client logs an error.

#### Restored subscriptions

A server loses the subscriptions of the client when it restarts, when their lifetime ends, or when it ends the session and does not transfer them to the new one. The client then creates them again with the same nodes, options and callback. `client.onSubscriptionRestored?: (subscription: Subscription) => void` tells you about each of them:

```ts
const alarms = await client.subscribeEvent([NodeId.newNumeric(0, 2253)], showEvents)

client.onSubscriptionRestored = (subscription) => {
  if (subscription.failedItems.length > 0) console.warn(subscription.failedItems)
  // Events that occurred in the meantime are missing. Ask for the current alarms.
  if (subscription === alarms) void alarms.conditionRefresh()
}
```

- The object that `subscribe()` returned stays valid, but its `subscriptionId`, revised values and `failedItems` change.
- Value changes and events between the loss and the new subscription are missing. The callback gets the current value of each node first, even if it has not changed.
- If the namespaces of the server have changed, the client monitors the same nodes with their new NodeIds, which the callback then gets as well. Nodes whose namespace does not exist any more are in `failedItems`. A subscription with its own `eventFilter` is only created again if the previous namespaces have kept their indexes.
- If the connection is lost meanwhile or the server is busy, the client continues on the next connection. If the server refuses the subscription for another reason, the client calls `onRecoveryFailed`.
- A subscription is not created again after `delete()`, if another client has taken it over, or if the server loses it once more before it has reported anything for it.

#### Requests that are interrupted

A request that may change something on the server is never sent a second time once it may have reached the server:

| Request | If the connection is lost before the answer | If it was not sent yet |
|---------|---------------------------------------------|------------------------|
| `read()`, `browse()`, `getSelectionList()`, `getPermissions()` | Repeated once on the new connection; `browse()` starts from the beginning | Sent once there is a new connection |
| `write()`, `callMethod()`, `subscribe()`, `subscribeEvent()` | Rejects with a `RequestAbandonedError`, the client reconnects in the background | Sent once there is a new connection |
| `cancel()`, `subscription.delete()`, `subscription.conditionRefresh()` | Rejects with a `RequestAbandonedError` | Rejects |

After a `RequestAbandonedError` the outcome is unknown: the server may have executed the request or not. Read the value, for example, before you decide to write it again. The `cause` is the original error. If `disconnect()` interrupts the request, it is the error `The client was disconnected.`

If the server answers that it has not executed a request because there is no valid session (`BadSessionIdInvalid`, `BadSessionNotActivated`) or channel (`BadSecureChannelIdInvalid`), the client creates or activates a session and sends it once more. All other answers are passed on. `subscribe()` and `subscribeEvent()` need two requests: once the first has created the subscription, they are not repeated for any reason, but reject with a `RequestAbandonedError` if the second one finds no connection or session.

If there is no new connection, requests reject with a `ChannelClosedError`, whose `cause` is the original error, or with a `SecureChannelError` if the server gave the reason. A `write()` or `callMethod()` that rejects this way was not sent. `opcjs-base` exports these errors.

The first `connect()` is not repeated: it rejects at once if there is no connection.

### Large requests

Servers limit how many operations one request may contain, and refuse larger ones with `BadTooManyOperations`. The client therefore splits the requests of `read()`, `subscribe()` and `subscribeEvent()` according to `MaxNodesPerRead` and `MaxMonitoredItemsPerCall` of the server (OPC UA Part 5 §6.3.11), and returns the results as if it was one request:

- It reads the limit once per session, before the first request with more than one operation. If the server does not report a limit, nothing is split.
- The requests are sent one after another, so the values of a large `read()` are not all from the same moment.
- If one of them fails, the whole call fails. `subscribe()` then deletes the subscription again.
- All requests of a `read()` have the same `requestHandle`. `cancel()` ends the one that the server is working on; the rest is not sent.
- Other limits still apply: nodes beyond the number of monitored items that the server allows in a subscription are listed in `failedItems`, and `subscribeEvent()` rejects.

### Server shutdown detection

The client monitors for a pending server shutdown (Session Client Detect Shutdown, OPC UA Part 4 §5.13.6.2 / Part 5 §12.6) via two paths: the keep-alive read seeing `ServerStatus/State = Shutdown`, and a subscription `StatusChangeNotification` carrying `BadShutdown` / `BadServerHalted`. Either path fires `onServerShutdown`, then reads `Server/EstimatedReturnTime` and reconnects at that time (Base Info Client Estimated Return Time, OPC UA Part 5 §6.3.1). If the server knows no estimate (`MinDateTime`), or the time cannot be read, the client waits for `shutdownReconnectDelayMs` instead (default: 5 000 ms). Until then, only a request makes it connect.

```ts
client.onServerShutdown = () => {
  console.warn('Server is shutting down; a reconnect will be attempted automatically.')
}
```

### `client.disconnect(options?: DisconnectOptions): Promise<void>`

Ends any connection attempt still under way, sends `CloseSession` (with `deleteSubscriptions=true`), closes the SecureChannel, and closes the connection. If the server does not answer, it closes the connection after about 10 seconds at the latest.

If the connection is lost at that moment, the session cannot be closed and stays open on the server until it times out. The same applies to a session that the server refuses to reactivate after a reconnect.

`disconnect({ force: true })` drops the connection at once instead, without telling the server:

```ts
await client.disconnect({ force: true })
```

- The socket, the channel with its keys, the session, the subscriptions and all timers are gone immediately, whatever the client is doing: it also ends a running `connect()`, `getEndpoints()`, reconnect or normal `disconnect()`, and a login that the user has not completed.
- Everything that was pending rejects with the error `The client was disconnected.`, or with a `RequestAbandonedError` that has it as `cause` if the server may have executed the request. Later requests reject with it as well, until `connect()` is called again.
- The session and its subscriptions stay open on the server until the session times out, since closing them would need a request. Prefer the normal `disconnect()` if the server still answers.
- The WebSocket API has no way to close a socket without the closing handshake. The client does not wait for it, but if the other side has stopped answering altogether, the built-in `WebSocket` of Node.js can keep the process alive for a while; call `process.exit()` if it has to end. The WebSocket of the `ws` package is terminated at once.

Calling `connect()` on a connected client closes the existing connection first, including its subscriptions; call `subscribe()` again afterwards.

### `client.read(ids, options?): Promise<ReadValueResult[]>`

Reads the `Value` attribute of one or more nodes.

```ts
const [result] = await client.read([NodeId.newNumeric(0, 2258)])
// result.value          — the read value
// result.statusCode     — OPC UA StatusCode
// result.diagnosticInfo — populated when returnDiagnostics > 0
// result.diagnostics    — the same with its texts, e.g. diagnostics?.localizedText
```

Any number of nodes can be passed, see [Large requests](#large-requests).

### `client.getSelectionList(nodeId): Promise<SelectionList | null>`

Reads `SelectionListType` metadata (OPC UA Part 5 §7.18) from a variable and exposes it to application code.

The method reads the variable's `HasProperty` references for:
- `Selections` (mandatory)
- `SelectionDescriptions` (optional)
- `RestrictToList` (optional)

It returns `null` when the variable does not expose a `Selections` property.

```ts
const list = await client.getSelectionList(nodeId)
if (list) {
  console.log(list.selections)
  console.log(list.selectionDescriptions.map(d => d.text))
  console.log('restrictToList:', list.restrictToList)
}
```

### `client.browse(nodeId, recursive?, options?): Promise<BrowseNodeResult[]>`

Browses the `HierarchicalReferences` of a node. Set `recursive` to `true` to traverse the full sub-tree.

Continuation points are handled automatically: all pages are fetched and merged before the promise resolves.

The promise rejects with a `ServiceError` if the node cannot be browsed, e.g. with `BadNodeIdUnknown` or `BadUserAccessDenied`. With `recursive`, nodes below it that cannot be browsed are only listed. Servers leave out nodes that the user may not see.

Each `BrowseNodeResult.isRemote()` reports whether the reference points to a Node on a different OPC UA server (`ExpandedNodeId.serverIndex > 0` or a `namespaceUri` set — Base Info Client Remote Nodes conformance unit). This client has no multi-server discovery registry, so recursive browse skips remote nodes rather than mis-resolving them as local; `resolveLocalNodeId()` (from `opcjs-client`) throws a `RemoteNodeError` if you attempt to resolve one directly. To access a remote Node, connect to its server with a separate, pre-configured `Client`.

### `client.getPermissions(nodeId): Promise<NodePermissions>`

Reads what the current user may do with a node, for example to disable a button:

```ts
import { AccessRestrictionFlags, PermissionFlags } from 'opcjs-base'

const { userPermissions, accessRestrictions = 0 } = await client.getPermissions(nodeId)
const canWrite = userPermissions === undefined || (userPermissions & PermissionFlags.Write) !== 0
const needsEncryption = (accessRestrictions & AccessRestrictionFlags.EncryptionRequired) !== 0
```

| Property | Content |
|----------|---------|
| `userPermissions` | `PermissionFlags` of the user, i.e. of all their Roles together |
| `rolePermissions` | Permissions of every Role; usually only administrators may read them |
| `accessRestrictions` | `AccessRestrictionFlags`: the security that the channel needs |
| `userAccessLevel` | `AccessLevelFlags` of a Variable for the user |
| `isUserExecutable` | Whether the user may call a Method |

A property is `undefined` if the server does not publish it or the user may not read it. If the node has no own permissions, the result contains the defaults of its namespace. The permissions can change with the user, see `impersonate()`; only the result of a request tells for sure whether it is allowed. The promise rejects with a `ServiceError` if the node is unknown or hidden from the user.

### `client.callMethod(objectId, methodId, inputArguments?, options?): Promise<CallMethodResult>`

Calls an OPC UA method.

```ts
import { CallMethodArgument } from 'opcjs-client'

const result = await client.callMethod(
  NodeId.newNumeric(0, 1000),  // Object that owns the method
  NodeId.newNumeric(0, 1001),  // Method node
  [42, 'hello'] as CallMethodArgument[],
)
// result.values         — output argument values
// result.statusCode     — OPC UA StatusCode
// result.diagnosticInfo — populated when returnDiagnostics > 0
// result.diagnostics    — the same with its texts, e.g. diagnostics?.localizedText
```

### `client.subscribe(ids, callback, options?): Promise<Subscription>`

Creates an OPC UA subscription and monitored items, then starts (or joins) the Publish pipeline.
**Breaking change:** This returns a handle instead of a number. Use `subscription.subscriptionId` for the server-assigned ID.

Can be called more than once per session: each call creates an independent Subscription with its own `publishingInterval`/`priority` (Subscription Client Multiple conformance unit) — e.g. a fast subscription for high-priority data and a slow one for the rest. All Subscriptions on a session share a single Publish pipeline that keeps multiple `Publish` requests outstanding at once (default 2) so the server is never blocked waiting for the next request (Subscription Client Publish Multiple conformance unit).

```ts
const subscription = await client.subscribe(
  [NodeId.newNumeric(0, 2258)],
  (notifications) => {
    for (const { id, value, statusCode } of notifications) {
      if (StatusCodeIs(statusCode, StatusCode.Good)) {
        console.log(id, value)
      }
    }
  },
  { requestedPublishingInterval: 1000 },
)

// Nodes that the server refuses to monitor, e.g. because they do not exist.
for (const { id, statusCode } of subscription.failedItems) {
  console.warn(id, StatusCodeToString(statusCode))
}

// A second, independent subscription with a slower publishing interval.
await client.subscribe(
  [NodeId.newNumeric(0, 2259)],
  (notifications) => { /* ... */ },
  { requestedPublishingInterval: 5000, priority: 0 },
)

// When monitoring is no longer needed:
await subscription.delete()
```

If a queue was full, `StatusCodeGetFlagBits(statusCode).Overflow` is `true` for the value next to the lost ones.

`SubscriptionOptions` (all optional, server may revise):

| Field | Default | Description |
|-------|---------|-------------|
| `requestedPublishingInterval` | `2000` ms | Publishing interval |
| `requestedLifetimeCount` | `360000` | Subscription lifetime in publishing intervals |
| `requestedMaxKeepAliveCount` | `60000` | Keep-alive count |
| `maxNotificationsPerPublish` | `200` | `0` = no limit |
| `priority` | `1` | Priority relative to other subscriptions |
| `samplingInterval` | `1000` ms | Value monitored-item sampling interval |
| `queueSize` | `100` | Per-item notification queue |

### `client.subscribeEvent(ids, callback, options?): Promise<Subscription>`

Creates one subscription for EventNotifier nodes and delivers selected event fields in the
order specified by the event filter.

```ts
const subscription = await client.subscribeEvent(
  [NodeId.newNumeric(0, 2253)],
  (events) => {
    for (const { id, eventFields } of events) {
      console.log(id, eventFields)
    }
  },
  { requestedPublishingInterval: 1000 },
)

await subscription.conditionRefresh()
```

`EventSubscriptionOptions` extends `SubscriptionOptions` with:

| Field | Default | Description |
|-------|---------|-------------|
| `eventFilter` | Standard fields | An OPC UA `EventFilter`. By default, fields are selected in this order: `EventId`, `EventType`, `SourceNode`, `SourceName`, `Time`, `ReceiveTime`, `Message`, `Severity` |
| `samplingInterval` | `0` ms | Event monitored-item sampling interval |

Value and event subscriptions can coexist on one client. Calling methods on
a stale handle does not affect a newer subscription; `conditionRefresh()` rejects and repeated
`delete()` calls are safe no-ops.

`Subscription` is a public handle with these readonly properties:

| Property | Description |
|----------|-------------|
| `subscriptionId` | Server-assigned subscription ID. It changes when the client [creates the subscription again](#restored-subscriptions), and so may the other values |
| `revisedPublishingInterval` | Publishing interval accepted by the server |
| `revisedLifetimeCount` | Lifetime count accepted by the server |
| `revisedMaxKeepAliveCount` | Maximum keep-alive count accepted by the server |
| `failedItems` | Nodes that the server does not monitor, with the reason |

`conditionRefresh()` calls the `ConditionType.ConditionRefresh` method (`ns=0;i=3875`) through
the current session with this subscription ID as a UInt32 input. Use it only on event
subscriptions. The method returns when the server accepts the request; the callback receives
`RefreshStartEventType`, any matching retained conditions, then `RefreshEndEventType`.

`delete()` uses `DeleteSubscriptions`, verifies both the service status and the per-subscription
result, and stops the Publish pipeline after the last subscription. If deletion fails, the handle remains usable and deletion can
be retried.

### Subscription limits

- Subscriptions survive a reconnect. If the client has to create a new session, it transfers them to it (`TransferSubscriptions`, OPC UA Part 4 §6.7). This only works as long as the server still has them, i.e. until their lifetime ends, and usually only for users with a name or on secured channels: servers must refuse it to anonymous users without security.
- If the server does not transfer a subscription, or reports that it has none any more, the client [creates it again](#restored-subscriptions). Only if that fails, it calls [`onRecoveryFailed`](#lost-connections), and the callback of the subscription is not called any more.
- After such a reconnect, the client first requests the notifications that were lost with the connection (`Republish`, OPC UA Part 4 §6.7), so none are missing unless the queues of the server overflow meanwhile. If some are lost for good, it logs a warning.
- A subscription is created for the batch of NodeIds supplied to either method.
- Value and event monitoring are mutually exclusive on the same subscription.
- The client currently does not expose modify. It transfers subscriptions and requests lost notifications on its own only.

## Authentication

```ts
// Anonymous (default)
const identity = UserIdentity.newAnonymous()

// Username / password
const identity = UserIdentity.newWithUserName('user', 'pass')

// Issued token (e.g. OAuth / JWT)
const identity = UserIdentity.newWithIssuerToken(async (config) => {
  return new IssuerToken(await fetchJwt(config))
})
```

## Security Configuration

Attach a `SecurityConfiguration` to the `ConfigurationClient` to restrict which security options are accepted:

```ts
import { UserTokenTypeEnum } from 'opcjs-base'

const config = ConfigurationClient.getSimple('MyApp', 'MyCompany')
config.securityConfiguration = {
  // Require authentication — reject anonymous connections
  allowedUserTokenTypes: [UserTokenTypeEnum.UserName],
  // Require a secured channel; the best endpoint is discovered automatically
  allowSecurityPolicyNone: false,
}
```

| Field | Default | Description |
|-------|---------|-------------|
| `allowedUserTokenTypes` | all types | Token types the client will accept |
| `allowSecurityPolicyNone` | `true` | Allow unencrypted SecurityPolicy None channels. When `false`, `connect()` uses the most secure endpoint offered |
| `allowUnencryptedUserTokens` | `false` | Send passwords and issued tokens in clear text, if the server demands it on a channel without security. Otherwise `connect()` throws |
| `messageSecurityMode` | any | Required `MessageSecurityMode`. `Sign` and `SignAndEncrypt` also select a matching endpoint automatically |
| `applicationInstanceCertificate` | — | DER-encoded site-specific ApplicationInstanceCertificate (Security Certificate Administration conformance unit). Sent proactively as `clientCertificate` on every `CreateSession`; also used as the OPC UA 1.0 fallback when a server rejects an uncertified session. |
| `privateKey` | — | DER-encoded PKCS#8 private key matching `applicationInstanceCertificate`. Both are used for secured channels instead of the own certificate of the store |
| `additionalCertificates` | — | Further `{ certificate, privateKey }` pairs, for security policies that require another kind of key, see [Secured channels](#secured-channels) |
| `certificateStore` | lazily created default | An `ICertificateStore` managing this client's own certificate and trusted/rejected CA lists (Security Admin – Certificate Management conformance unit) |
| `validateServerCertificate` | `store.validate(cert, uri)` | Overridable hook to validate the server certificate, before a secured channel is opened and from `CreateSessionResponse` |

> **Security note:** `allowSecurityPolicyNone: true` (the default) allows cleartext communication. Set it to `false` whenever the server offers a secured endpoint.

### Secured channels

The client supports the following security policies with the modes `Sign` and `SignAndEncrypt`. Each requires a client certificate with a certain kind of key:

| SecurityPolicy | Kind of key |
|----------------|-------------|
| Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss, RSA_DH_AesGcm | `'rsa'` (2048 to 4096 bits) |
| ECC_nistP256_AesGcm | `'nistP256'` |
| ECC_nistP384_AesGcm | `'nistP384'` |
| ECC_curve25519_AesGcm | `'curve25519'` |

If the client selects the endpoint, it only considers those that it has a certificate for. Pass an endpoint to choose it explicitly:

```ts
import { MessageSecurityModeEnum } from 'opcjs-base'
import { SECURITY_POLICY_ECC_NISTP256_AESGCM_URI } from 'opcjs-client'

const endpoint = (await client.getEndpoints()).find(e =>
  e.securityPolicyUri === SECURITY_POLICY_ECC_NISTP256_AESGCM_URI &&
  e.securityMode === MessageSecurityModeEnum.SignAndEncrypt)
await client.connect(endpoint)
```

The key exchange of RSA_DH_AesGcm is calculated with BigInt, because Web Crypto does not offer it. Its duration is not independent of the ephemeral private key, so prefer one of the ECC policies where an attacker could measure it.

Both applications have to trust each other's certificate: add the server certificate with `certificateStore.addTrusted()`, otherwise `connect()` throws `ServerCertificateRejectedError` before a channel is opened, and make the client certificate known to the server. Passwords and issued tokens are encrypted as demanded by the server, also on channels without security. If they cannot be protected as demanded, `connect()` throws instead of sending them. The same applies if the server demands clear text on a channel without security, unless you set `allowUnencryptedUserTokens`.

With the policies whose name ends with `AesGcm`, passwords and issued tokens are sent as `EccEncryptedSecret` (OPC UA Part 4, §7.40.2.5). With the others, issued tokens and passwords of more than 64 bytes are sent as `RsaEncryptedSecret` (OPC UA Part 4, §7.40.2.4), which not every server can decrypt: UA-.NETStandard supports it since version 2.0. That stack deviates from the specification by expecting no `encryptionAlgorithm` for such passwords. If a server answers `BadIdentityTokenInvalid`, the client therefore repeats the login once without the algorithm. The password remains encrypted.

## Certificate Management

`opcjs-base` provides an isomorphic `ICertificateStore` (OPC UA Part 6, §6.2) that persists application instance certificates and trusted/rejected CA lists in the standard OPC UA PKI directory layout:

```ts
import { createDefaultCertificateStore } from 'opcjs-base'

// Picks FileSystemCertificateStore under Node.js, IndexedDbCertificateStore in a browser.
const store = await createDefaultCertificateStore({ pkiBaseDir: './pki' })
await store.generateOwn({ applicationUri: config.applicationUri, commonName: 'MyApp' })
await store.addTrusted(caCertDer)
```

When `securityConfiguration.certificateStore` is not set, `Client` lazily creates and reuses a default store on first connect. If that default store has no own certificate yet, `connect()` automatically generates a self-signed `ApplicationInstanceCertificate` (subject taken from `ConfigurationClient.applicationUri` / `applicationName`) so every deployed instance has a valid default identity without any manual installation step (Security Default ApplicationInstance Certificate conformance unit). It contains an RSA key. A certificate with another kind of key is generated when an endpoint that requires it is passed to `connect()`. A certificate in the store that cannot be read is logged and only prevents the use of the policies that need it; it is never replaced automatically. A caller-supplied `certificateStore` is assumed to already be provisioned and is left untouched. `securityConfiguration.validateServerCertificate` lets you override how the server's certificate (received in `CreateSessionResponse`) is validated — e.g. for pinning or extra OCSP checks — without reimplementing the store; it defaults to delegating to `ICertificateStore.validate()`. On rejection, `connect()` throws `ServerCertificateRejectedError`.

## Changes

See the [changelog](https://github.com/Alzinar/opcjs/blob/main/CHANGELOG.md), which also lists the breaking changes of each version.

## License

MIT
