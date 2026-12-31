# opcjs-server

OPC UA 1.05 server library for Node.js.

## Features

- Transports: [WebSocket](#transports) with [TLS](#tls) (`opc.wss://`) or without, and [TCP](#transports) (`opc.tcp://`)
- SecurityPolicy None, Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss, RSA_DH_AesGcm, ECC_nistP256_AesGcm, ECC_nistP384_AesGcm and ECC_curve25519_AesGcm (`Sign`, `SignAndEncrypt`)
- Anonymous users, and [logins with user name and password](#user-authentication). Any other user identity token is rejected with `BadIdentityTokenInvalid`, even if it cannot be decoded; the connection stays usable
- [Roles and permissions](#roles-and-permissions) for nodes and namespaces
- [Diagnostics](#diagnostics) of the server, its Sessions and Subscriptions
- Full in-memory address space: all eight NodeClasses (`Object`, `ObjectType`, `Variable`, `VariableType`, `ReferenceType`, `DataType`, `Method`, `View`), a forward/inverse `References` graph with the built-in ReferenceType hierarchy, `Root`/`Objects`/`Types`/`Views` entry points, and the standard `Server` object (`ServerStatus` with all its components, `ServiceLevel`, `Auditing`, `VendorServerInfo`, `ServerRedundancy`, `LocalTime`, `EstimatedReturnTime`, `ServerCapabilities`/`OperationLimits`, `ServerDiagnostics`, `Namespaces`)
- Service set support:
  - **Discovery**: `GetEndpoints`, `FindServers`
  - **Session**: `CreateSession`, `ActivateSession` (including re-activating with a new identity token), `CloseSession` (also before the activation)
  - **Attribute**: `Read` (with `TimestampsToReturn`, `IndexRange`, `maxAge`), `Write` (with `IndexRange`, `AccessLevelEx.WriteFullArrayOnly` enforcement, and conditional StatusCode/Timestamp write-through). A value that contains a DiagnosticInfo is not allowed in a Variant (OPC UA Part 6 §5.1.9): `Read` and subscriptions report `Bad_EncodingError` for it, `Write` refuses it with `Bad_TypeMismatch`
  - **View**: `Browse`, `BrowseNext` (with continuation points), `TranslateBrowsePathsToNodeIds`, `RegisterNodes`, `UnregisterNodes`
  - **Subscription**: `CreateSubscription`, `ModifySubscription`, `DeleteSubscriptions`, `SetPublishingMode`, `Publish`, `Republish`, `TransferSubscriptions` (between sessions of the same user; for anonymous users, between sessions of the same application on secured channels)
  - **MonitoredItem**: `CreateMonitoredItems`, `ModifyMonitoredItems`, `DeleteMonitoredItems`, `SetMonitoringMode`, `SetTriggering`, for values (with trigger, absolute and percent deadband of a `DataChangeFilter`) and for [events](#events)
  - **Method**: `Call` (see [Methods](#methods))

## Quick start

```ts
import { OpcUaServer, AddressSpace } from 'opcjs-server'
import { NodeId, Variant, uaInt32 } from 'opcjs-base'

const addressSpace = new AddressSpace()
addressSpace.addVariable(
  NodeId.newNumeric(1, 1001),
  'Counter',
  NodeId.newNumeric(0, 6), // Int32
  Variant.newFrom(uaInt32(0)),
)

const server = new OpcUaServer({
  productName: 'MyServer',
  company: 'example',
  port: 4840,
})
server.addressSpace = addressSpace
await server.start()
console.log(`OPC UA server listening at ${server.endpointUrl}`)
```

Namespace 0 (`http://opcfoundation.org/UA/`) and namespace 1 (the server's own namespace, whose URI is the `applicationUri`) are pre-registered. Call `addressSpace.addNamespace(uri)` to register additional namespaces — it appends `uri` to `Server/NamespaceArray` and returns the assigned index (starting at 2):

```ts
const myNamespaceIndex = addressSpace.addNamespace('http://example.com/UA/MyServer/')
addressSpace.addVariable(
  NodeId.newString(myNamespaceIndex, 'Counter'),
  'Counter',
  NodeId.newNumeric(0, 6), // Int32
  Variant.newFrom(uaInt32(0)),
)
```

## Build information

Clients can read what software the server is from `Server/ServerStatus/BuildInfo`. Its values come from the options:

```ts
const server = new OpcUaServer({
  productName: 'MyServer',
  company: 'example',
  softwareVersion: '1.2.0',
  buildNumber: '345',
  buildDate: new Date('2026-01-31T12:00:00Z'),
})
```

| Option | Field | If omitted |
|--------|-------|------------|
| `productName` | `ProductName` | required |
| `company` | `ManufacturerName` | empty |
| `productUri` | `ProductUri` | `urn:<company>:<productName>:product`, with `opcua` if `company` is omitted too |
| `softwareVersion` | `SoftwareVersion` | empty |
| `buildNumber` | `BuildNumber` | empty |
| `buildDate` | `BuildDate` | `1601-01-01`, which means not known in OPC UA |

## Transports

By default, the server only accepts WebSocket connections. Set `tcpPort` to accept connections over TCP as well, which most OPC UA clients use:

```ts
const server = new OpcUaServer({ productName: 'MyServer', port: 4843, tcpPort: 4840 })
await server.start()
console.log(server.endpointUrls) // ['opc.wss://localhost:4843/opcua', 'opc.tcp://localhost:4840/opcua']
```

| Option | Default | Description |
|--------|---------|-------------|
| `port` | 4840 | Port for WebSockets |
| `tls` | — | Certificate and private key for [TLS](#tls) on `port` |
| `tcpPort` | — | Port for TCP. 4840 is the registered one for `opc.tcp://`, but then `port` has to be another one |
| `allowWebSocket` | `true` | `false` makes the server accept TCP only |
| `helloTimeoutMs` | 10 000 | A connection is closed if the client has not sent the Hello message by then |

Both transports share the sessions, users and security policies, and `GetEndpoints` lists the endpoints of both. The server listens on all network interfaces; `hostname` is only used in its endpoint URLs. The server does not open connections to clients itself (ReverseHello). `stop()` ends all connections.

### TLS

Clients of `opc.wss://` expect a WebSocket with TLS, and browsers refuse any other one on pages that were loaded with `https://`. Set `tls` to provide it:

```ts
import { readFileSync } from 'node:fs'

const readCertificate = () => ({
  cert: readFileSync('/etc/opcua/fullchain.pem'), // PEM, including the intermediate certificates
  key: readFileSync('/etc/opcua/privkey.pem'),
})
const server = new OpcUaServer({ productName: 'MyServer', hostname: 'opcua.example.com', port: 443, tls: readCertificate() })
await server.start()

// Whenever the certificate was renewed. Connections and sessions stay open.
server.setTlsCertificate(readCertificate())
```

- Without `tls`, the server only accepts `ws://`, although its endpoint URL starts with `opc.wss://`. Clients then need a TLS proxy in front of it.
- Browsers only connect if they trust the issuer of the certificate, and it is valid for the hostname. It is independent of the certificates in the `certificateStore`, which OPC UA uses for secured channels and which are usually self-signed.
- `passphrase` decrypts the private key if necessary. `start()` rejects if the certificate and the key cannot be used.
- TLS only protects the WebSocket port. Clients on `tcpPort` need a secured channel.
- The server does not ask for TLS client certificates. Users log in as [described below](#user-authentication).

## Methods

Clients call a Method on an Object that has a HasComponent Reference to it, or on an instance of an ObjectType that has one:

```ts
import { AddressSpace, MethodError, ObjectIds, ReferenceTypeIds } from 'opcjs-server'
import { NodeId, StatusCode, Variant, uaDouble } from 'opcjs-base'

const double = NodeId.newNumeric(0, 11)
const divideId = NodeId.newString(1, 'Divide')

addressSpace.addMethod(divideId, 'Divide')
addressSpace.addReference(
  NodeId.newNumeric(0, ObjectIds.ObjectsFolder),
  NodeId.newNumeric(0, ReferenceTypeIds.HasComponent),
  divideId,
)
addressSpace.implementMethod(divideId, {
  inputArguments: [{ name: 'a', dataType: double }, { name: 'b', dataType: double }],
  outputArguments: [{ name: 'quotient', dataType: double }],
  execute: async ([a, b], { session }) => {
    if (b.value === 0) {
      throw new MethodError('division by zero', StatusCode.BadInvalidArgument, {
        inputArgumentResults: [StatusCode.Good, StatusCode.BadOutOfRange],
      })
    }
    return [Variant.newFrom(uaDouble(Number(a.value) / Number(b.value)))]
  },
})
```

- The server checks the number and the types of the arguments before it calls `execute`, and adds the Properties `InputArguments` and `OutputArguments`. Set `valueRank: 1` for an array.
- `session.userName` tells who calls the Method; it is undefined for anonymous users. [Permissions](#roles-and-permissions) decide who may call a Method. For a decision that depends on the arguments, throw a `MethodError` with `BadUserAccessDenied`.
- Throw a `MethodError` to answer with a certain StatusCode. Any other error is logged, and the client gets `BadInternalError`, as it does if the output arguments do not match their definition.
- The Methods of one request are executed one after the other. The `Cancel` service is not supported, so a Method always runs to its end.

## Events

Raise events while the server is running. Clients that subscribe to the `Server` object get all of them:

```ts
server.raiseEvent({ message: 'Batch finished', severity: 100 })
```

**Own types.** Fields that BaseEventType does not have need a type:

```ts
const batchEventType = NodeId.newString(1, 'BatchFinishedEventType')
addressSpace.addEventType(batchEventType, 'BatchFinishedEventType', NodeId.newNumeric(0, ObjectTypeIds.BaseEventType), {
  BatchId: { dataType: NodeId.newNumeric(0, 12) }, // String
})

server.raiseEvent({
  eventType: batchEventType,
  message: 'Batch finished',
  severity: 100,
  fields: { '1:BatchId': Variant.newFrom('B-17') }, // 1 is the namespace of the type
})
```

`raiseEvent()` throws if the event does not match its type.

**Sources.** `sourceNode` is the Server object by default. Clients can also subscribe to another Object if it was added with `EventNotifierFlags.SubscribeToEvents` as the `eventNotifier` of `addObject()`. It reports its own events, and those of the Nodes below it that are connected with `HasNotifier` or `HasEventSource` References.

**Filters.** Clients select fields and filter events with all operators that OPC UA allows for events, except `Cast`.

**Queue.** Every event monitored item holds up to 1000 events, whatever the client requests. If it is full, the client gets an `EventQueueOverflowEventType` event.

**Conditions.** Events of type ConditionType, or a subtype of it, need the state of their Condition. The server remembers the last event of each Condition while `isRetained` is true, until it stops, and sends it again when a client calls `ConditionRefresh` or `ConditionRefresh2`:

```ts
server.raiseEvent({
  eventType: NodeId.newNumeric(0, ObjectTypeIds.ConditionType),
  message: 'Temperature is too high',
  severity: 700,
  condition: { conditionId: NodeId.newString(1, 'HighTemperature'), conditionName: 'HighTemperature', isRetained: true },
})
```

There is no further support for Alarms & Conditions: Conditions are not Nodes in the address space, clients cannot enable, disable, comment, acknowledge or confirm them, and the alarm types of OPC UA Part 9 are not predefined.

## Certificate Management

`ConfigurationServer.certificateStore` accepts an `ICertificateStore` (from `opcjs-base`) with the application instance certificates of the server. They enable endpoints with security in addition to those with SecurityPolicy None:

```ts
import { ConfigurationServer } from 'opcjs-server'
import { createDefaultCertificateStore } from 'opcjs-base'

const certificateStore = await createDefaultCertificateStore({ pkiBaseDir: './pki' })
if (!(await certificateStore.getOwn())) {
  await certificateStore.generateOwn({ applicationUri: 'urn:example:MyServer', commonName: 'MyServer' })
}

// Clients have to be trusted before they can open a secured channel.
await certificateStore.addTrusted(clientCertificateDer)

const config = ConfigurationServer.fromOptions({
  productName: 'MyServer',
  company: 'example',
  applicationUri: 'urn:example:MyServer', // has to match the certificate
  certificateStore,
  allowSecurityPolicyNone: false, // optional: require a secured channel for Sessions
})
```

Each kind of key enables other security policies. `generateOwn()` creates an RSA certificate by default, and takes the kind of key as its second argument:

| Kind of key | SecurityPolicies |
|-------------|------------------|
| `'rsa'` (2048 to 4096 bits) | Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss, RSA_DH_AesGcm |
| `'nistP256'` | ECC_nistP256_AesGcm |
| `'nistP384'` | ECC_nistP384_AesGcm |
| `'curve25519'` | ECC_curve25519_AesGcm |

```ts
await certificateStore.generateOwn({ applicationUri: 'urn:example:MyServer', commonName: 'MyServer' }, 'nistP256')
```

The key exchange of RSA_DH_AesGcm is calculated with BigInt, because Web Crypto does not offer it. Its duration is not independent of the ephemeral private key, so prefer one of the ECC policies where an attacker could measure it.

Without an own certificate, only SecurityPolicy None is offered. The `serverCertificate` of that endpoint is `null`, unless passwords are encrypted for it (see [User authentication](#user-authentication)). Client certificates are validated with `ICertificateStore.validate()` when a secured channel is opened; the reason for a rejection is only logged.

## User authentication

Users are anonymous by default. Set `authenticateUser` to let them log in with a user name and password:

```ts
import { scrypt, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'

const config = ConfigurationServer.fromOptions({
  productName: 'MyServer',
  company: 'example',
  certificateStore,
  allowAnonymous: false, // optional: require a login
  authenticateUser: async ({ userName, password }) => {
    const user = await findUser(userName) // your own user database
    if (!user) return false
    const hash = await promisify(scrypt)(password, user.salt, user.hash.length) as Buffer
    return timingSafeEqual(hash, user.hash)
  },
})
```

Only the result `true` accepts the login. If the function throws, the client receives `BadUnexpectedError`, and the error is logged. The server itself never logs user names or passwords.

| Option | Default | Description |
|--------|---------|-------------|
| `authenticateUser` | — | Checks the credentials. Without it, user names are not offered |
| `allowAnonymous` | `true` | Whether users may stay anonymous. If `false`, `start()` throws without `authenticateUser` |
| `allowUnencryptedPasswords` | `false` | Offer clear-text passwords on an endpoint without security, if the server has no RSA certificate |
| `maxFailedLogins` | 5 | Failed logins after which a client is locked out |
| `loginLockoutMs` | 60 000 | How long it is locked out, and how long a failure counts |

**Encryption.** Clients always have to encrypt the password itself, whatever the channel is:

| Endpoint | Password |
|----------|----------|
| `Sign`, `SignAndEncrypt` | Encrypted with the SecurityPolicy of the endpoint |
| `None`, the server has an RSA certificate | Encrypted with Basic256Sha256 |
| `None`, no RSA certificate | User names are not offered, unless `allowUnencryptedPasswords` is set |

On an endpoint with `None`, only the password is protected: anyone in the network can still read and change everything else, and clients cannot be sure that the certificate belongs to the server unless they check it. Prefer `allowSecurityPolicyNone: false`. The endpoint announces the RSA certificate as soon as `authenticateUser` is set, so clients that validate it, such as `opcjs-client`, then have to trust it even for anonymous sessions.

**Failed logins** are answered after about half a second, whatever the reason is. A client with too many of them is refused with `BadUserAccessDenied` without checking its password, which is only visible in the log. On a secured channel, clients are identified by their certificate, otherwise by their network address. All clients behind the same reverse proxy or NAT share an address, and thus the lockout. Successful logins do not reset the counter; anonymous sessions are not affected.

## Roles and permissions

By default, every client that can open a Session may do everything. To restrict that, assign Roles to the users, and define what each Role may do:

```ts
import { ConfigurationServer } from 'opcjs-server'
import { AccessRestrictionFlags, PermissionFlags, WellKnownRoles } from 'opcjs-base'

const config = ConfigurationServer.fromOptions({
  productName: 'MyServer',
  company: 'example',
  certificateStore,
  authenticateUser,
  assignRoles: async ({ userName }) => ((await isOperator(userName)) ? [WellKnownRoles.Operator] : []),
})

const { Browse, Call, Read, Write } = PermissionFlags

// For all nodes of namespace 1 that have no own permissions
addressSpace.setDefaultRolePermissions(1, [
  { roleId: WellKnownRoles.AuthenticatedUser, permissions: Browse | Read },
  { roleId: WellKnownRoles.Operator, permissions: Browse | Read | Write | Call },
])

// For a single node, instead of the defaults
addressSpace.setRolePermissions(recipeId, [{ roleId: WellKnownRoles.Operator, permissions: Browse | Read }])
addressSpace.setAccessRestrictions(recipeId, AccessRestrictionFlags.EncryptionRequired)
```

**Roles.** A Session has the permissions of all its Roles together. The server assigns these Roles itself; `assignRoles` adds others each time a client activates a Session, so they change with the user:

| Role | Who has it |
|------|------------|
| `Anonymous` | Every Session, also those of users who logged in |
| `AuthenticatedUser` | Users who logged in |
| `TrustedApplication` | Clients on a channel with `Sign` or `SignAndEncrypt` |

`assignRoles` also gets the `applicationUri` of the client, but only on a secured channel, where its certificate proves it. If the function throws, the client cannot log in. `addressSpace.addRole(roleId, name)` publishes a Role of your own.

**Permissions.** The server checks them for every request, and for the values and events of existing subscriptions:

| Permission | Without it |
|------------|------------|
| `Browse` | The node is left out of `Browse` results, and its attributes cannot be read |
| `Read`, `Write` | The value cannot be read or monitored, or written |
| `Call` | The Method cannot be called. The client needs it for the Object as well |
| `ReceiveEvents` | The client does not receive events of this source |
| `ReadRolePermissions` | The permissions of the other Roles stay hidden |

Clients get `BadUserAccessDenied`, or `BadSecurityModeInsufficient` if their channel does not meet the access restrictions. `setRolePermissions(nodeId, [])` reverts to the defaults of the namespace, which `setDefaultAccessRestrictions()` completes with restrictions.

**What clients see.** As soon as you set any rule, `Server/ServerCapabilities/RoleSet` lists the Roles, and the metadata of the namespace contains its defaults. `UserRolePermissions`, `UserAccessLevel` and `UserExecutable` tell each user what they may do. Clients cannot change Roles or permissions.

Independently of Roles, reading a value whose `AccessLevel` lacks `CurrentRead` fails with `BadNotReadable`.

## Diagnostics

With `enableDiagnostics`, the server counts requests, Sessions and Subscriptions from the start, and publishes the counters in `Server/ServerDiagnostics`:

```ts
const configuration = ConfigurationServer.fromOptions({
  // ...
  enableDiagnostics: true, // default: false
})
```

- Clients can turn the collection on and off with `EnabledFlag`. Turning it on resets the counters. To reserve that for some Roles, call `setRolePermissions()` for the node `i=2294`.
- While it is on, all clients see the names, client descriptions and counters of all Sessions. User names, certificates and Roles are only visible for the Role `SecurityAdmin` on an encrypted channel.
- The `SessionId` is the NodeId of the diagnostics of a Session, e.g. `ns=1;s=ServerDiagnostics.Session.1`.

**Explaining errors.** Clients can ask with `returnDiagnostics` why an operation failed, whether or not the collection is on. The server answers with a text for the StatusCode. A Method can give a better one with `clientMessage`; the message of the error itself only appears in the log of the server:

```ts
throw new MethodError('Pump 7 did not start', StatusCode.BadInvalidState, {
  clientMessage: 'The tank is empty.', // must not contain anything about security
})
```

## Server capacities

Documented values for the Core 2022 Server Facet's "Documentation – Core Capacities" conformance unit:

| Capacity | Value |
|----------|-------|
| Concurrent SecureChannels | Unbounded (one per accepted connection) |
| Concurrent Sessions | 100 (option `maxSessions`) |
| Browse/BrowseNext continuation points per Session | 10. New requests end the oldest ones |
| Concurrent Subscriptions | 1000, and 100 per Session |
| Concurrent Publish requests per Session | 10, or two per Subscription if that is more |
| MonitoredItems | 10 000, and 1000 per Subscription |
| Retransmission queue size per Subscription | Twice the number of concurrent Publish requests |
| Sampling interval | 50 ms (`ServerCapabilities.MinSupportedSampleRate`) to 1 hour |
| Sampled MonitoredItem queue size | 100 (`ServerCapabilities.MaxMonitoredItemsQueueSize`) |
| Event queue size per MonitoredItem | 1000 |
| Operations per request | 1000 |

Clients can read the limits in `Server/ServerCapabilities`. Requests with too many operations fail with `Bad_TooManyOperations`. The option `limits` changes the limits:

```ts
const server = new OpcUaServer({
  productName: 'MyServer',
  maxSessions: 20,
  limits: { maxNodesPerRead: 5000, maxMonitoredItemsPerCall: 5000, maxMonitoredItemsPerSubscription: 5000 },
})
```

| Limit | Default |
|-------|---------|
| `maxNodesPerRead`, `maxNodesPerWrite`, `maxNodesPerMethodCall`, `maxNodesPerBrowse`, `maxNodesPerRegisterNodes`, `maxNodesPerTranslateBrowsePathsToNodeIds`, `maxMonitoredItemsPerCall` | 1000 per request |
| `maxSubscriptions`, `maxSubscriptionsPerSession` | 1000, 100 |
| `maxMonitoredItems`, `maxMonitoredItemsPerSubscription` | 10 000, 1000 |
| `maxBrowseContinuationPoints` | 10 per Session |

## Conformance status

See the [doc/backlog/](https://github.com/Alzinar/opcjs/blob/main/doc/backlog/README.md) for the per-facet conformance breakdown. The **Core 2022 Server Facet** is fully implemented (15/15 required, 21/22 optional conformance units) — see [doc/backlog/core-2022-server-facet/](https://github.com/Alzinar/opcjs/tree/main/doc/backlog/core-2022-server-facet).

## Changes

See the [changelog](https://github.com/Alzinar/opcjs/blob/main/CHANGELOG.md), which also lists the breaking changes of each version.

## License

MIT
