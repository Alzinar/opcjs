# opcjs-server

OPC UA 1.05 server library for Node.js.

## Features

- WebSocket transport (via `ws`) with SecurityPolicy None, Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss, RSA_DH_AesGcm, ECC_nistP256_AesGcm, ECC_nistP384_AesGcm and ECC_curve25519_AesGcm (`Sign`, `SignAndEncrypt`)
- Anonymous users, and [logins with user name and password](#user-authentication). Any other user identity token is rejected with `BadIdentityTokenInvalid`, even if it cannot be decoded; the connection stays usable
- Full in-memory address space: all eight NodeClasses (`Object`, `ObjectType`, `Variable`, `VariableType`, `ReferenceType`, `DataType`, `Method`, `View`), a forward/inverse `References` graph with the built-in ReferenceType hierarchy, `Root`/`Objects`/`Types`/`Views` entry points, and the standard `Server` object (`ServerStatus`, `ServiceLevel`, `Auditing`, `VendorServerInfo`, `ServerRedundancy`, `LocalTime`, `EstimatedReturnTime`, `ServerCapabilities`/`OperationLimits`)
- Service set support:
  - **Discovery**: `GetEndpoints`, `FindServers`
  - **Session**: `CreateSession`, `ActivateSession` (including re-activating with a new identity token), `CloseSession` (also before the activation)
  - **Attribute**: `Read` (with `TimestampsToReturn`, `IndexRange`, `maxAge`), `Write` (with `IndexRange`, `AccessLevelEx.WriteFullArrayOnly` enforcement, and conditional StatusCode/Timestamp write-through). A value that contains a DiagnosticInfo is not allowed in a Variant (OPC UA Part 6 §5.1.9): `Read` and subscriptions report `Bad_EncodingError` for it, `Write` refuses it with `Bad_TypeMismatch`
  - **View**: `Browse`, `BrowseNext` (with continuation points), `TranslateBrowsePathsToNodeIds`, `RegisterNodes`, `UnregisterNodes`
  - **Subscription**: `CreateSubscription`, `ModifySubscription`, `DeleteSubscriptions`, `SetPublishingMode`, `Publish`, `Republish`
  - **MonitoredItem**: `CreateMonitoredItems`, `DeleteMonitoredItems`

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

Namespace 0 (`http://opcfoundation.org/UA/`) and namespace 1 (the server's own default namespace) are pre-registered. Call `addressSpace.addNamespace(uri)` to register additional namespaces — it appends `uri` to `Server/NamespaceArray` and returns the assigned index (starting at 2):

```ts
const myNamespaceIndex = addressSpace.addNamespace('http://example.com/UA/MyServer/')
addressSpace.addVariable(
  NodeId.newString(myNamespaceIndex, 'Counter'),
  'Counter',
  NodeId.newNumeric(0, 6), // Int32
  Variant.newFrom(uaInt32(0)),
)
```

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

Without an own certificate, only SecurityPolicy None is offered. The `serverCertificate` of that endpoint is `null`, unless passwords are encrypted for it (see [User authentication](#user-authentication)). Client certificates are validated with `ICertificateStore.validate()` when a secured channel is opened; the reason for a rejection is only logged. Roles are not implemented yet — see the Security Role Server Authorization conformance unit. Every user who can log in has the same access.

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

## Server capacities

Documented values for the Core 2022 Server Facet's "Documentation – Core Capacities" conformance unit:

| Capacity | Value |
|----------|-------|
| Concurrent SecureChannels | Unbounded (one per accepted WebSocket connection) |
| Concurrent Sessions | 100 (`ServerCapabilities.MaxSessions`) |
| Browse/BrowseNext continuation points per session | Unbounded in practice; advertised as 10 (`ServerCapabilities.MaxBrowseContinuationPoints`) |
| Concurrent Subscriptions | Unbounded (no configured cap yet) |
| Concurrent Publish requests | Unbounded (no configured cap yet) |
| MonitoredItems per Subscription | Unbounded (no configured cap yet) |
| Retransmission queue size | Unbounded (no configured cap yet) |
| Sampled MonitoredItem queue size | Unbounded (no configured cap yet) |

## Conformance status

See the [doc/backlog/](../../doc/backlog/README.md) for the per-facet conformance breakdown. The **Core 2022 Server Facet** is fully implemented (15/15 required, 18/22 optional conformance units) — see [doc/backlog/core-2022-server-facet/README.md](../../doc/backlog/core-2022-server-facet/README.md).

## License

MIT
