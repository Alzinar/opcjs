# Ref test suite – TODO

Tests needed to cover every implemented facet (see [`doc/backlog/README.md`](../doc/backlog/README.md)).

Legend: `[x]` covered today, `[ ]` missing.

**Client-facet tests** run in `tst/node` + `tst/web` against all RefServers (uaNet1, uaNet2, opcjs).
**Server-facet tests** run against `opcjs/RefServer` from `tst/node`/`tst/web` (opcjs-client) and from `uaNet1/RefClient` and `uaNet2/RefClient` (3rd-party clients).
New shared test bodies go into `tst/node/tests/shared.ts`; the .NET equivalents into `ref/uaNet1/RefClient/` and `ref/uaNet2/RefClient/`.

## 0. Prerequisites (shared infrastructure)

- [x] Extend the common address space — see [Common address space](README.md#common-address-space); verified on all servers by the `common address space` tests
  - [x] `Integer` (Int32, auto-incrementing), `Int64Array`
  - [x] One scalar and one array variable per BuiltInType (incl. Variant, DiagnosticInfo, DataValue, ExtensionObject) and a >1-chunk `LargeDoubleArray`
  - [x] Nodes with Numeric / String / Guid / Opaque NodeId identifiers
  - [x] Read-only, write-only, timestamp/status-writable and historizing variables
  - [x] Folder with 150 children (continuation points / `BrowseNext`)
  - [x] Method `Add(Int32, Int32) -> Int32` and asynchronous `Slow(ms)` (for Cancel) — uaNet1 and uaNet2 only (`opcjs-server` has no Call service)
  - [x] `Temperature` (`EngineeringUnits`, `EURange`), `Price` (`CurrencyUnit`), `Mode` (`Selections`, `SelectionDescriptions`, `RestrictToList`)
  - [x] Server-facet nodes (OptionSet, ValueAsText, constants, AddIn/interfaces, `Locations`, namespace metadata): already built into `opcjs-server` (ns=1), no ref-server work needed
  - [x] Timer-driven `Triangle` wave (and `Static_Int32` as a never-changing variable)
- [x] Server control channel — see [Control channel](README.md#control-channel): `DropConnections`, `CloseSessions`, `SessionCount`, `AddNamespace <uri>`, `SetMaxSessions <n>`, `SetMaxSessionTimeout <ms>` on all servers, each smoke-tested (the client always requests a 60 s session timeout, so the server-side maximum is lowered instead; they also have a 1 s minimum)
- [x] Optional: configurable user tokens (username/password) on uaNet1 and uaNet2 for impersonate tests (`OPCUA_REF_USERNAME` / `OPCUA_REF_PASSWORD`).
- [ ] Optional: opcjs RefServer with TLS (`wss://`).
- [ ] Update `doc/spec/interop-testing.md` "Tested features" list as items below are completed.

Findings while building the prerequisites (to fix or work around in the tests below):
- `opcjs-client` raises unhandled rejections (`WebSocket is not open`) when its connection is dropped underneath it (e.g. `DropConnections`, or an earlier test's lingering client). `DropConnections` is therefore verified with a bare WebSocket and runs first in each test file. Fixed: pending requests are now rejected and the client reconnects (`verifySecuredReconnect`).
- `opcjs-server`: `CreateSession` over the session limit used to throw instead of returning a `ServiceFault` with `BadTooManySessions` (client hung); fixed in `ServiceDispatcher` together with a unit test.
- `opcjs-server` has no Call/Cancel service: the `Methods` object, Browse/Call and Cancel tests only run against uaNet1 and uaNet2.

## 1. Client facets (opcjs-client vs uaNet1 / uaNet2 / opcjs RefServer)

### UA-TCP UA-SC UA-Binary
- [ ] Binary encoding round-trip: read + write every BuiltInType scalar and array (incl. LocalizedText, QualifiedName, ByteString, Guid, DateTime, ExtensionObject, Variant, StatusCode)
- [ ] Large message: read/write array exceeding one chunk (multi-chunk send and receive)
- [ ] SecureChannel renewal: short `requestedLifetime`, keep session busy past the renewal point, reads keep working
- [ ] `HEL`/`ACK` limits negotiated against each server (buffer sizes, max message size)

### SecurityPolicies (client and server)

Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss, RSA_DH_AesGcm, ECC_nistP256_AesGcm, ECC_nistP384_AesGcm and ECC_curve25519_AesGcm; see [Security policies](README.md#security-policies) for the servers that support them.

- [x] Read, multi-chunk read/write, token renewal, reconnect, endpoint selection and untrusted server in Node.js and Chromium (`tst/node/tests/securedChannels.ts`); .NET clients in `OpcjsRefServerTests.cs` and `OpcjsSessionTests.cs`
- [x] Server rejects an untrusted client certificate and accepts it once trusted: opcjs-client against all servers (`tst/node/tests/clientTrust.ts`), .NET client against opcjs (`OpcjsRefServerTests.cs`)
- [ ] ECC_curve25519_AesGcm with another stack: UA-.NETStandard 2.0.4 declares the policy, but does not support it on any platform

### Encrypted user tokens
- [x] Issued token and password of more than 64 bytes (`RsaEncryptedSecret`, `EccEncryptedSecret`) on channels with None, Sign and SignAndEncrypt, for every SecurityPolicy, incl. rejection and reconnect (`tst/node/tests/encryptedSecrets.ts`, only against `uaNet2/RefServer`)

### SecurityPolicy None / User Token Anonymous Client
- [x] Connect + CreateSession + ActivateSession (anonymous), read `Integer` (`verifyReadInteger`)
- [ ] `getEndpoints` then `connect(endpoint)` with the discovered endpoint (SecurityPolicy None, Anonymous token)
- [ ] Client refuses an endpoint without `SecurityPolicy#None` when `allowSecurityPolicyNone = false`

### Core 2022 Client Facet – required
- [ ] Address Space Client NodeId IdTypes: read/write nodes with Numeric, String, Guid, Opaque ids
- [ ] Security Administration: `allowedUserTokenTypes` / `messageSecurityMode` / `allowSecurityPolicyNone` rejections
- [x] Session Client Base: session closed on the server after disconnect, also after a reconnect, overlapping calls or a rejected login (`tst/node/tests/sessionClosing.ts`)
- [ ] Session Client General Service Behaviour: read unknown NodeId → `BadNodeIdUnknown` per result; `requestHandle` echoed; invalid authentication token → `ServiceFault`
- [x] Session Client General Service Behaviour: request timeout, also while connecting (`tst/node/tests/unresponsiveServer.ts`)
- [x] Session Client Base: forced disconnect (`tst/node/tests/unresponsiveServer.ts`)
- [x] Session Client KeepAlive: a connection without answers is replaced, with and without a subscription (`tst/node/tests/unresponsiveServer.ts`)
- [ ] Session Client KeepAlive: idle longer than the server session timeout (short timeout via control channel), session survives
- [x] Session Client Auto Reconnect: drop connection via control channel, next `read` succeeds (`verifySessionClosedAfterReconnect`); client gives up after 10 rejected Hello messages (`tst/node/tests/helloRejection.ts`)
- [x] Session Client Auto Reconnect: the client reconnects on its own after a reset, a network that is down, or a loss during the login (`tst/node/tests/connectionLoss.ts`), with the built-in WebSocket and the `ws` package
- [x] Session Client Auto Reconnect: an interrupted `write()` or `callMethod()` is executed at most once; retries while the server refuses temporarily; the application is told when the client gives up or subscriptions are lost (`tst/node/tests/recovery.ts`)
- [x] Session Client Auto Reconnect: subscription continues delivering data (`verifySubscriptionOfDeadConnectionResumed`, opcjs only); with a new session, it is lost, but the client does not reconnect in a loop (`verifySubscriptionLostWithSession`)

### Core 2022 Client Facet – optional
- [x] Session Client Detect Shutdown (`verifyDetectShutdown`, both servers)
- [ ] Base Info Client Estimated Return Time: assert reconnect delay from `SecondsTillShutdown` (blocked on the spec-compliance fix in `session-client-detect-shutdown.md`)
- [ ] Base Info Client Currency: read `CurrencyUnit` property (note: unfixed ExtensionObject typeId 23498 bug on opcjs-server)
- [ ] Base Info Client Selection List: `getSelectionList()` on the selection-list node
- [ ] Base Services Client Diagnostics: `returnDiagnostics` on a read of a bad node, assert `diagnosticInfo` populated (where server supports it)
- [ ] Security Admin – Certificate Management: unknown server cert rejected by default, trusted after `addTrusted`, trust-on-first-use policy, `validateServerCertificate` callback
- [ ] Session Client Cancel: call slow method, `client.cancel(requestHandle)`, assert `cancelCount` / `BadRequestCancelledByClient`
- [x] Session Client Impersonate: anonymous → username (uaNet1 and uaNet2 only), verify the new identity is used after reconnect (opt-in credentials: `OPCUA_REF_USERNAME` / `OPCUA_REF_PASSWORD`)
- [ ] Session Client Renew NodeIds: add namespace via control channel, assert `onNamespaceTableChanged` and `remapNodeId`

### Minimum UA 2025 Client Facet
- [x] Discovery Client Configure Endpoint: a URL that the server does not know fails (`verifyUnknownEndpointUrl`)
- [ ] Discovery Client Configure Endpoint: connect using a configured endpoint URL
- [ ] Security Default ApplicationInstance Certificate: client auto-generates own cert (assert files in `tmp/.../pki/own`) and server accepts it; browser variant uses IndexedDB

### Base Client Behaviour Facet
- [ ] Base Info Client Remote Nodes: browse remote tree from `ObjectsFolder`, follow continuation points on the >100-children folder
- [ ] Browse / Call: `client.browse` with filters, `client.callMethod` on `Add`
- [x] Subscription changing value (`verifySubscribeChangingNumber`)
- [ ] Subscription Client Multiple: two concurrent subscriptions with different publishing intervals, each receives its own data
- [ ] Subscription Client Publish Multiple: multiple outstanding Publish requests, acknowledgements, `keepAlive` messages when nothing changes, `deleteSubscription` stops notifications
- [ ] Security Certificate Administration: see "Certificate Management" above (shared test)
- [x] Discovery: `getEndpoints` (`verifyGetEndpoints`)
- [x] Write: Int64 array write + read back (`verifyReadWriteInt64Array`)

## 2. Server facets (opcjs RefServer vs opcjs-client, uaNet1/RefClient and uaNet2/RefClient)

Each test should exist in both `tst/node/tests/opcjs.test.ts` and `OpcjsRefServerTests.cs` of `uaNet1/RefClient` and `uaNet2/RefClient`.

### User Token Anonymous Server / SecurityPolicy None
- [x] Anonymous session established, read `Integer`
- [x] Tokens that do not conform to an offered policy (username, issued token, unknown `policyId`) rejected with `BadIdentityTokenInvalid`, tokens that cannot be decoded as well, null token accepted as anonymous (`verifyInvalidUserTokens`, `OpcjsRefServerTests.cs`)
- [ ] `SecurityPolicy#None` endpoint advertised and usable; unknown policy URI rejected on OpenSecureChannel

### Core 2022 Server Facet – required
- [x] Discovery Get Endpoints (`verifyGetEndpoints`); [ ] with `profileUris` / `localeIds` filters
- [ ] Discovery Find Servers Self: `FindServers` returns only the server itself, application URI matches
- [x] Session Base: random authentication tokens, guessed ones are rejected (`verifySecretAuthenticationTokens`)
- [x] Session Base: create → activate → close; session timeout expiry; `BadTooManySessions` above the limit (control channel); activate with invalid token; close before the activation (`verifyCloseUnactivatedSession`, `OpcjsRefServerTests.cs`)
- [ ] Session General Service Behaviour: `requestHandle` echo, `timeoutHint`, invalid auth token → `BadSessionIdInvalid`, service called without session
- [ ] Attribute Read: all attributes for Variable/Object/Method nodes; `TimestampsToReturn` variants; `maxAge`; bad attribute id; `IndexRange` on arrays
- [ ] Address Space Full Array Only / Atomicity: read array atomically, multi-node write with partial failure
- [ ] Address Space Base: browse `Root`, `Objects`, `Types`, `Views`, `Server`; mandatory attributes present on each node class
- [ ] Base Info Core Structure 2: read `Server`, `NamespaceArray`, `ServerArray`, `ServerStatus` (incl. `State`, `BuildInfo`, `CurrentTime`)
- [ ] Base Info Server Capabilities 2: read `ServerCapabilities` (`ServerProfileArray`, `LocaleIdArray`, `MaxBrowseContinuationPoints`, `OperationLimits`)
- [ ] View Basic 2: browse with direction / reference type / `includeSubtypes` / `nodeClassMask` / `resultMask`; `BrowseNext` + release; `maxReferencesPerNode`
- [ ] View RegisterNodes: `RegisterNodes` → read via registered ids → `UnregisterNodes`
- [ ] View TranslateBrowsePath: `Objects/Server/ServerStatus/State`, unknown path (`BadNoMatch`), namespace-qualified path
- [ ] SecurityPolicy Support / Documentation Core Capacities: no ref test (see SecurityPolicies above; documentation CU)

### Core 2022 Server Facet – optional (implemented)
- [x] Attribute Write Values: `Int64Array` write + read back
- [ ] Attribute Write Values: every writable DataType, wrong type → `BadTypeMismatch`, read-only → `BadNotWritable`
- [ ] Attribute Write Index: write with `IndexRange` (sub-range, out-of-range → `BadIndexRangeNoData`)
- [ ] Attribute Write StatusCode & Timestamp: write `DataValue` with status/timestamps, read back
- [ ] Address Space AddIn Reference / AddIn DefaultInstanceBrowsename / Interfaces: browse `HasAddIn` / `HasInterface`, default instance browse name
- [ ] Address Space NonVolatile and Constant: read `NonVolatile` / `Constant` attributes of the demo nodes
- [ ] Base Info Core Views Folder, Locations Object, Namespace Metadata: browse and read the respective nodes
- [ ] Base Info Currency / Engineering Units / OptionSet / Selection List / ValueAsText: read the demo nodes, decode ExtensionObjects (verifies encoding ids 887, 23498, …)
- [ ] Base Info LocalTime: read `Server/LocalTime`
- [x] Base Info Estimated Return Time: shutdown state (`verifyDetectShutdown`, depends on spec fix above)
- [ ] Session Change User: `ActivateSession` on a live session with a new (anonymous) token; services keep working

### Embedded DataChange Subscription 2022 Server Facet
- [x] Subscription Basic / Publish Basic / Monitor Basic (happy path via `verifySubscribeChangingNumber`)
- [ ] Subscription Basic: Create / Modify / SetPublishingMode / Delete; revised intervals; lifetime and keep-alive counts; expiry → `StatusChangeNotification`
- [ ] Subscription Publish Basic: sequence numbers, acknowledgements, `Republish`, keep-alive messages, `BadSequenceNumberUnknown`
- [ ] Subscription PublishRequest Queue Overflow: >10 outstanding Publish requests → oldest returns `BadTooManyPublishRequests`; publish with no subscription → `BadNoSubscription`
- [ ] Monitor Basic: Create / Modify / SetMonitoringMode (Disabled/Sampling/Reporting) / Delete
- [ ] Monitor Items 2: many items per subscription, `queueSize` + `discardOldest`, revised sampling interval, invalid NodeId → `BadNodeIdUnknown` per item
- [ ] Monitor Value Change V2: `DataChangeFilter` triggers (Status / StatusValue / StatusValueTimestamp), absolute + percent deadband, `IndexRange`, `SemanticsChanged` bit
- [ ] Base Info Server Capabilities Subscriptions: read `MaxSubscriptions…`, `MaxMonitoredItems…` and assert limits are enforced

## 3. Cross-SDK matrix (acceptance, `doc/spec/interop-testing.md`)

- [x] opcjs-client vs uaNet1 / uaNet2 / opcjs RefServer (Node + Chromium)
- [x] uaNet1 and uaNet2 clients vs opcjs RefServer
- [ ] All new shared tests wired for `tst/web` (same specs, headless Chromium)
- [ ] Every new test executed from `npm run test:int`

## Not testable in the ref suite (unit tests only)

Time Sync (OS-based), Documentation CUs, Security Admin / Certificate Administration server side (ConfigurationServer cert store), user-name-password server / diagnostics / role authorization (not implemented).
