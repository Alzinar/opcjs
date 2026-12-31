# ref

Reference implementations used for cross-SDK OPC UA interoperability testing.

- [`uaNet1/RefServer`](uaNet1/README.md) — a minimal OPC UA server built from scratch with
  version 1.5 of the OPC Foundation UA-.NETStandard NuGet packages, exposing the [common address space](#common-address-space)
  over both `opc.tcp://` and `opc.wss://`.
- [`uaNet2/RefServer`](uaNet2/README.md) — the same server, built with version 2.0 of these packages.
  In addition, it can be told to only accept trusted clients, and decrypts long passwords and issued tokens.
- [`opcjs/RefServer`](opcjs/README.md#refserver) — the same address space,
  built with `opcjs-server`, over `opc.tcp://` and `opc.wss://`. A second endpoint, whose WebSocket has no TLS, only accepts trusted clients.
- [`opcjs/RefClientNode`](opcjs/README.md#refclientnode) — a minimal OPC UA client built with
  `opcjs-client`, running in Node.js, to try out by hand against RefServer.
- [`tst/node`](../tst/node) — the test package: runs the specs against all RefServers in Node.js.
- [`tst/web`](../tst/web/README.md) — runs the very same test specs as
  `tst/node`, but inside a headless Chromium (Vitest browser mode + Playwright).
- [`uaNet1/RefClient`](uaNet1/README.md#refclient) and [`uaNet2/RefClient`](uaNet2/README.md#refclient) —
  UA-.NETStandard (xUnit) clients of version 1.5 and 2.0 against `opcjs/RefServer`: discovery, secured channels and token renewal,
  sessions and their limits, logins with a password, reading, writing, browsing, methods, subscriptions, events, reconnecting and shutdown detection.

## Security policies

Every RefServer offers SecurityPolicy None, and the following policies with `Sign` and `SignAndEncrypt`:

| SecurityPolicy | uaNet1 | uaNet2 | opcjs |
|----------------|:------:|:------:|:-----:|
| Basic256Sha256, Aes128_Sha256_RsaOaep, Aes256_Sha256_RsaPss | ✅ | ✅ | ✅ |
| RSA_DH_AesGcm, ECC_nistP256_AesGcm, ECC_nistP384_AesGcm | — | ✅ | ✅ |
| ECC_curve25519_AesGcm | — | — | ✅ |

Version 1.5 of UA-.NETStandard does not know the policies of the second row, and version 2.0 declares
ECC_curve25519_AesGcm, but does not support it on any platform. That policy is therefore only tested with opcjs on both ends.

## Common address space

`uaNet1/RefServer`, `uaNet2/RefServer` and `opcjs/RefServer` expose the same nodes in the custom namespace `http://opcjs.dev/UA/RefServer/`
(ns=2, string NodeIds equal to the browse name unless noted). Everything is writable unless noted.
The expected initial values are encoded in
[`tst/node/tests/commonAddressSpace.ts`](../tst/node/tests/commonAddressSpace.ts),
which every server is verified against (`common address space` test in each `*.test.ts`).

| Node(s) | Notes |
|---------|-------|
| `Integer` (Int32), `Int64Array` (Int64[]) | `Integer` increments by 1 every 200 ms. Both directly below `Objects`. |
| `Triangle` (Double) | Triangle wave 0 → 100 → 0, step 1 every 200 ms. |
| `Static_Int32` (Int32 = 7) | Never changes on its own (keep-alive / no-data-change tests). |
| `Scalars/Scalar_<Type>`, `Arrays/Array_<Type>` | One scalar and one 2-element array per BuiltInType from `Boolean` to `LocalizedText` (21 types). `Scalar_*` holds the array's first element. |
| `Scalars/Scalar_Variant`, `_ExtensionObject` (a `Range`), `_DataValue`, `_DiagnosticInfo` | DataTypes `BaseDataType`, `Structure`, `DataValue`, `DiagnosticInfo`. A Variant must not contain a DiagnosticInfo (OPC 10000-6 §5.1.9), so only uaNet1 returns the value of `Scalar_DiagnosticInfo`. On uaNet2 it has no value, because version 2.0 of the stack enforces the rule, and `opcjs-server` answers `Bad_EncodingError`. |
| `Arrays/LargeDoubleArray` | 20 000 doubles — larger than one chunk. |
| `NodeIds/Id_Numeric`, `Id_String`, `Id_Guid`, `Id_Opaque` | NodeIds `ns=2;i=1000`, `ns=2;s=Id_String`, `ns=2;g=1b4e28ba-2fa1-11d2-883f-b9a761bde3fb`, `ns=2;b=AQIDBA==`. Int32 values 1–4. |
| `ReadOnly_Int32`, `WriteOnly_Int32`, `Timestamped_Int32`, `Historizing_Int32` | AccessLevel `CurrentRead`; `CurrentWrite`; read/write + `StatusWrite` + `TimestampWrite`; `CurrentRead` + `HistoryRead` with `Historizing = true`. |
| `ManyChildren/Child_000` … `Child_149` | 150 variables, for continuation points / `BrowseNext`. |
| `Temperature` + `EngineeringUnits` (`EUInformation`, °C) + `EURange` (0–100) | Properties of the variable (`s=Temperature.EngineeringUnits`, …). |
| `Price` + `CurrencyUnit` (`CurrencyUnitType`, EUR) | |
| `Mode` + `Selections`, `SelectionDescriptions`, `RestrictToList` | Selection list (Base Info Selection List). |
| `Methods` object with `Add(a: Int32, b: Int32) → Int32`, `Slow(ms)`, `HashStringToMd5(String) → ByteString`, `Md5HashToHex(ByteString) → String` (lowercase), `HexToBytes(String) → ByteString`, `EchoByteString(ByteString) → ByteString`, `EchoLocalizedText(LocalizedText) → LocalizedText`, `EchoLocalizedTextArray(LocalizedText[]) → LocalizedText[]`, `SumDoubleArray(Double[]) → Double` | Method NodeIds are `ns=2;s=Methods.<Name>`. `Slow` waits `ms` milliseconds, asynchronously, for Cancel tests. |
| `Permissions/Protected_Int32` | Anonymous users may browse it, `AuthenticatedUser` may also read it, `Operator` may also write it, and `SecurityAdmin` may read its RolePermissions. |
| `Permissions/Hidden_Int32` | Only `AuthenticatedUser` may browse and read it. |
| `Permissions/Encrypted_Int32` | AccessRestrictions `EncryptionRequired`. |
| `Permissions/Protected` method (`ns=2;s=Permissions.Protected`) | Everyone may browse it, only `Operator` may call it. |

`opcjs/RefServer` also has examples of optional features of `opcjs-server`: `PiConstant`, `FullArrayOnlyArray`,
`StatusFlags`, `TrafficLight`, `ServerView`, and the AddIn `DemoAddIn` of `Server`, whose type implements the
interface `IDemoCapabilityType`. They are not mirrored on the other servers.

## Control channel

Each RefServer also listens on a localhost-only, test-only control port (not part of OPC UA) that lets
tests manipulate the running server. The protocol is one command line per request; the reply is `OK`
(optionally followed by a payload) or `ERROR <message>`.

| Server | Transport | Port |
|--------|-----------|------|
| `opcjs/RefServer` | HTTP `POST /control` with the line as body (reply payload is the response body); `POST /server-state` takes JSON `{ state, estimatedReturnTime? }` | 62548 |
| `uaNet1/RefServer` | raw TCP | 62549 |
| `uaNet2/RefServer` | raw TCP | 62558 |

`uaNet2/RefServer` knows all commands, `uaNet1/RefServer` all except `CreateUser` and `IssueToken`, and
`opcjs/RefServer` all except `RequireTrustedClients` and `IssueToken`. Only `opcjs/RefServer` knows
`SetLoginLockout` and `Restart`.

| Command | Effect | Reply payload |
|---------|--------|---------------|
| `Shutdown <epochMs>` / `Running` | Announce / revert a server shutdown in `ServerStatus/State` | — |
| `DropConnections` | Abruptly close every open SecureChannel/connection; sessions stay alive | — |
| `CloseSessions` | Close every session and delete all subscriptions server-side without notifying clients | — |
| `ExpireSessions` | Close every session like after its timeout: the subscriptions stay until their lifetime ends | — |
| `SessionCount` | Number of sessions currently open | the count |
| `AddNamespace <uri>` | Append a URI to `Server/NamespaceArray` | its index |
| `Restart <ms> [uri]` | Stop the server and start it again after this time, with a new address space. With a URI, that namespace gets index 2, and the custom one index 3 (`opcjs/RefServer` only) | — |
| `SetMaxSessions <n>` | Limit concurrent sessions (default 100) | — |
| `SetMaxSessionTimeout <ms>` | Upper bound the client's requested session timeout (60 s) is revised to (default 1 h) | — |
| `WriteCount` | Number of times clients have written an attribute (`uaNet1/RefServer` and `uaNet2/RefServer`: only `Int64Array`) | the count |
| `CallCount` | Number of times clients have called `Add` | the count |
| `RefuseLogins <on\|off>` | Answer every `ActivateSession` with `BadIdentityTokenRejected`, or accept them again | — |
| `RequireTrustedClients <on\|off>` | Reject clients whose certificate is not in the trust list, or accept every client again (the default) | — |
| `TrustClient <certificate>` | Add a base64 encoded DER certificate to the trust list (`opcjs/RefServer`: of its second endpoint) | — |
| `CreateUser <name> <length>` | Create or replace a user with a random password | the password |
| `SetLoginLockout <n> <ms>` | Lock out clients for this time after `n` failed logins (default 1 000 000, i.e. never) | — |
| `IssueToken` | Create the only JSON Web Token that is accepted from now on | the token |

On `opcjs/RefServer` and `uaNet2/RefServer`, the user `operator` has the Role `Operator`; on `uaNet1/RefServer`, the user of
`OPCUA_REF_USERNAME` has it. On `opcjs/RefServer` and `uaNet2/RefServer`, the user `admin` has the Role `SecurityAdmin`.

All RefServers collect diagnostics (`Server/ServerDiagnostics`). The servers of UA-.NETStandard only show them to a
`SecurityAdmin` on an encrypted channel. Tests must not write `EnabledFlag`, because all of them share the server.

`DropConnections` also severs connections that earlier tests of the same file left open, so its test
runs first in each test file. The tests use `sendControlCommandTcp`/`sendControlCommandHttp`
(`tests/serverControl.ts`, `tests/platform.ts`).

## Certificates

Every reference implementation generates/receives its certificates under a single
gitignored `/tmp/` folder at the repository root (see `.gitignore`), mirroring the source
tree: e.g. `tmp/ref/uaNet1/RefServer/pki`, `tmp/tst/node/pki`. Delete `/tmp/` at
any time to reset every implementation's PKI state. `tst/web` keeps its OPC UA application
certificate in the browser's IndexedDB instead (a fresh, empty profile per run).

## Running the test suite

The tests live in `tst/node/tests` (Vitest) and are executed twice: once in
Node.js by `tst/node` and once in headless Chromium by `tst/web`. A `globalSetup.ts`
(shared by both) automatically
starts `uaNet1/RefServer` and `uaNet2/RefServer` (`dotnet run`), and the built
`opcjs/RefServer` (`node dist/index.js`) before the suite and stops them afterward —
no manual server setup is required.

### What the specs cover

`uaNet1.test.ts`, `uaNet2.test.ts` and `opcjs.test.ts` call the same `verify*` helpers from
`tests/shared.ts` with identical test names, so every RefServer is exercised the same way:

| Suite | Helper(s) | Covers |
|---|---|---|
| drop connections | `verifyDropConnections` | `DropConnections` control command severs open connections |
| each [security policy](#security-policies) of the server (with `Sign` and `SignAndEncrypt`), secured channel | `verifySecuredRead`, `verifySecuredChunks`, `verifyTokenRenewal`, `verifySecuredReconnect`, `verifySecuredUserName` (needs credentials, except for opcjs), `verifyAutomaticEndpointSelection`, `verifyUntrustedServerRejected` in `securedChannels.ts` | Secured channels: single and multi-chunk messages, new SecurityToken with an active subscription, reconnect, encrypted password, endpoint selection, untrusted server certificate |
| client certificate (for each security policy, with `Sign` and `SignAndEncrypt`) | `verifyUntrustedClientRejected` in `clientTrust.ts` | Untrusted client rejected with `BadSecurityChecksFailed`, accepted once trusted. `uaNet1/RefServer` loses most of its Error messages, so there the client only has to be refused |
| encrypted user token (with SecurityPolicy None, and for each security policy with `Sign` and `SignAndEncrypt`) | `verifyLongPassword`, `verifyIssuedToken` in `encryptedSecrets.ts` | Password of more than 64 bytes and issued token as `RsaEncryptedSecret` or, for the policies with `AesGcm`, `EccEncryptedSecret`, wrong ones rejected, reconnect (uaNet2, and passwords for opcjs: `opcjs-server` does not support issued tokens, and version 1.5 of UA-.NETStandard cannot decrypt the format) |
| failed logins | `verifyLoginLockout` in `loginLockout.ts` | Client locked out for a while after repeated failures, even with the right password; other clients are not affected (opcjs only) |
| getEndpoints | `verifyGetEndpoints`, `verifyReadInteger` | Discovery endpoints, read of `Integer` |
| impersonate | `verifyImpersonate` | Username/password switch (needs `OPCUA_REF_USERNAME`/`OPCUA_REF_PASSWORD`, except for opcjs) |
| permissions | `verifyAccessOfRoles`, `verifyGetPermissions`, `verifyBrowseHiddenNode`, `verifyReadAccessRestrictions` (not uaNet1, which hides them), `verifyEncryptionRequired` (uaNet2 only over TCP, because it does not apply the restriction to WebSockets), `verifyPlainUserAndAdministrator`, `verifyNamespacePermissions`, `verifySubscriptionFollowsUser` (the last three opcjs only) in `permissions.ts` | Reading, writing, browsing and calling with the Roles of different users, `getPermissions()`, nodes that need encryption, subscriptions after a change of the user (uaNet1 needs `OPCUA_REF_USERNAME`/`OPCUA_REF_PASSWORD`) |
| session | `verifySessionLifecycle`, `verifyIndependentSessions`, `verifySecretAuthenticationTokens` | Create/activate/close a session, concurrent sessions, random authentication tokens |
| session | `verifySessionClosedAfterReconnect`, `verifySingleSessionOfOverlappingCalls`, `verifySessionClosedAfterRejectedLogin`, `verifyCloseUnactivatedSession`, `verifyInvalidUserTokens` in `sessionClosing.ts` | No session stays open after a reconnect, overlapping calls or a rejected login, closing a session before its activation, user identity tokens that are not supported or cannot be decoded |
| rejected Hello message | `verifyClientGivesUp`, `verifyClientGivesUpReconnecting`, `verifyReconnectAfterRejections`, `verifyUnknownEndpointUrl` (`uaNet1/RefServer` accepts every URL, but then the client finds no matching endpoint) in `helloRejection.ts` | The client gives up after 10 rejected connection attempts, can connect again afterwards, and keeps its session if the server recovers. The connections lead through `busyEndpoint.ts` (port 62553 for opcjs, 62551 for uaNet1, 62552 for uaNet2), a relay that can reject them or stop answering |
| request timeout | `verifyRequestTimeout`, `verifyConnectTimeout`, `verifyDeadConnectionReplaced`, `verifySubscriptionOfDeadConnectionResumed` (all through the relay `busyEndpoint.ts`), `verifySubscriptionOutlivesRequestTimeout` in `unresponsiveServer.ts` | Requests and connecting time out, dead connections are replaced, waiting for notifications does not time out |
| connection loss | `verifyConnectionReplaced`, `verifySubscriptionResumed`, `verifyRecoveryFromLossDuringLogin`, `verifyConnectWithoutNetwork` in `connectionLoss.ts` | The client reconnects on its own, with the same session, after a reset, a close, a network that is down for a second, and a second loss at any point of the login, with and without a subscription; `connect()` fails at once. The connections lead through `connectionProxy.ts` (port 62554 for opcjs, 62555 for uaNet1, 62559 for uaNet2) |
| connection loss | `verifyInterruptedRequestNotRepeated`, `verifyRequestSentAfterReconnect` in `recovery.ts` | `write()` and `callMethod()` are executed once if the connection is cut after the server has received the request, but before the client receives the answer, or if it was cut before; the server counts them |
| reconnecting | `verifyRecoveryFromSessionLimit`, `verifyRefusedLoginReported`, `verifyRejectedHelloReported` (through the relay `busyEndpoint.ts`), `verifyLostSubscriptionsRestored`, `verifySubscriptionsAfterRestart` (opcjs only) in `recovery.ts` | The client keeps trying while the server has too many sessions; it stops if the login is refused or the Hello message is rejected 10 times, and reports that once; it can connect again from within the callback. It creates value and event subscriptions again that ended with their session, or with a restart of the server, even if its namespaces have other indexes then |
| lost session | `verifySubscriptionLostWithSession` in `unresponsiveServer.ts` | The client gets a new session and creates its subscription again without reconnecting repeatedly |
| forced disconnect | `verifyForcedDisconnect`, `verifyForcedDisconnectFromSilentServer`, `verifySocketClosedByForcedDisconnect` (the last two through the relay `busyEndpoint.ts`) in `unresponsiveServer.ts` | `disconnect({ force: true })` does not wait for the server and ends everything that is pending; the session stays open; connecting again |
| transferring subscriptions | `verifyTransferRefused`, `verifySubscriptionTransferred` in `transferSubscriptions.ts` | Unknown and foreign subscriptions are refused; the client keeps its subscription if its session has expired, with and without a lost connection, and gets every value once |
| attribute read | `verifyReadCurrentTime`, `verifyReadEstimatedReturnTime`, `verifyReadSecondsTillShutdown`, `verifyReadServerStatus`, `verifyReadBuildInfo` (opcjs only), `verifyReadNamespaceArray`, `verifyReadServerArray`, `verifyStandardNodeNames`, `verifyReadNamespaceMetadata`, `verifyServerLimits` (both opcjs only), `verifyReadUnknownNode`, `verifyReadMultipleNodes`, `verifyTimestampsToReturn` | Standard nodes, `BadNodeIdUnknown`, per-node results, every `timestampsToReturn` |
| publish | `verifyPublishDataChanges`, `verifyMonitorUnknownSubscription`, `verifyPublishWithoutSubscription`, `verifyFirstMessage`, `verifyAcknowledgementResults`, `verifyIdleSubscriptionsKept`, `verifyKeepAlive` | Publish/acknowledge cycle, keep-alive, subscription error codes |
| write | `verifyReadWriteInt64Array` | Write and read back `Int64Array` |
| monitored items | `verifyInvalidItems`, `verifyQueueOverflow`, `verifyMonitoringModes`, `verifyTriggering`, `verifyItemTimestamps`, `verifyFailedItems` in `monitoredItems.ts` | Errors of single items, full queues with both discard policies, monitoring modes, triggering, timestamps; the client lists refused items |
| subscribe | `verifySubscribeChangingNumber` | Data-change subscription on `Integer` |
| large requests | `verifyLargeRead`, `verifyLargeSubscription` | The client splits requests with more operations than the server accepts in one |
| detect shutdown | `verifyDetectShutdown`, `verifyReadShutdownAnnouncement`, `verifyReconnectAfterShutdown` (the last two opcjs only: the other servers reject every request while they shut down) | ServerStatus shutdown announcement with remaining time and reason, and reconnect, at the `EstimatedReturnTime` or after the configured delay |
| common address space | `verifyCommonAddressSpaceOf` | Every node of the table above |
| control channel | `verifyControlChannel`, `verifySessionLimit`, `verifySessionTimeout` | Session tracking, namespaces, session limit and timeout |
| browse | `verifyBrowse` | Browse Root, recursive browse of Types (`i=86`), browse of the leaf `Scalar_Double` |
| callMethod | `verifyCallAdd`, `verifyHashStringToMd5`, `verifyMd5HashToHex`, `verifyHexToBytes`, `verifyHashRoundTrip`, `verifyEchoLargeByteString` (70 000 bytes, multi-chunk), `verifyEchoLocalizedText`, `verifyEchoLocalizedTextArray`, `verifySumDoubleArray` | Call service with the `Methods` object |
| subscribeEvent | `verifyConditionRefreshEvents` | Event subscription on the Server object, ConditionRefresh with ordered RefreshStart/RefreshEnd events and the 8 default fields |

`tcp.ts` runs the checks that depend on the transport over `opc.tcp://` against all RefServers:
discovery, reading, browsing, data changes, access restrictions, every secured channel, large messages, token renewal, untrusted clients and
connection loss (proxy ports 62563 to 62565). They only run in Node.js, as browsers have no TCP sockets. All other checks use WebSockets.

`opcjs.test.ts` uses the WebSocket built into Node.js. It repeats the connection loss, request timeout and
forced disconnect suites with the `ws` package, which reports a lost connection differently.

The session, attribute read and publish suites use `tests/rawClient.ts`, a minimal protocol client that
exposes requests and responses the public `opcjs-client` API hides.

`certificateStore.test.ts` needs no server: it round-trips certificate management through the default
`ICertificateStore` (file system in Node.js, IndexedDB in Chromium).

Skipped suites:

| Suite | uaNet1, uaNet2 | opcjs |
|---|---|---|
| impersonate | runs if credentials are set | runs |

### One-shot: build + run everything + clean up

From the repository root:

```bash
npm run test:int
```

Runs [`tst/test.sh`](../tst/test.sh), which builds `opcjs-base`/`opcjs-client`/`opcjs-server`
(via Nx, so a step is skipped when already up to date), builds the projects in `uaNet1` and
`uaNet2` (`dotnet build`), and `opcjs/RefServer` (`npm install && npm run build`), installs `tst/node`'s and
`tst/web`'s dependencies (plus Playwright's headless Chromium), and runs all four test
suites one after the other — then always stops any leftover server process and deletes the
generated-certificates folder (`/tmp/`) afterward, whether the tests passed or failed. The
script fails if any suite fails (`tst/node`, `tst/web`, `uaNet1/RefClient`, `uaNet2/RefClient`).

Headless Chromium needs a few system libraries. If the browser fails to launch, install them
once with (requires root):

```bash
cd tst/web
sudo npx playwright install-deps chromium
```

### Run all tests

```bash
cd tst/node   # or tst/web
npm install   # first time only
npm run install:browser       # tst/web only, first time only
npm test
```

### Run one specific test

Pass a path (or a substring of it) to `vitest run` to only run matching test files:

```bash
cd tst/node   # or tst/web
npm test -- tests/uaNet1.test.ts
```

Use `-t "<name>"` to filter by test name instead of file:

```bash
npm test -- -t "reads the Integer variable"
```

### Watch mode

```bash
npm run test:dev
```

### Running against a server you started yourself

To debug `RefServer` manually (e.g. attach a debugger, watch its logs) instead of letting
the tests manage its lifecycle, start it in one terminal:

```bash
cd ref/uaNet1/RefServer
dotnet run
```

and run the tests against it in another, skipping the automatic start/stop:

```bash
cd tst/node   # or tst/web
OPCUA_EXTERNAL_SERVER=1 npm test
```

Set `OPCUA_SERVER_LOGGING=1` to also print RefServer's own console output interleaved with
the test run when it *is* managed automatically.
