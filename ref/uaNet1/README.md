# ref/uaNet1

Reference OPC UA server and client built from scratch with version 1.5 of the OPC Foundation
[UA-.NETStandard](https://github.com/OPCFoundation/UA-.NETStandard) stack
(`OPCFoundation.NetStandard.Opc.Ua.*` NuGet packages), used to exercise `opcjs`
against a real, independently-implemented stack. [`../uaNet2`](../uaNet2/README.md) does the
same with version 2.0.

Generated/received certificates are stored under the repo-root `tmp/` folder (see
[`../README.md`](../README.md#certificates)), not in the OS temp directory.

## RefServer

A minimal server exposing the [common address space](../README.md#common-address-space) under the
`Objects` folder. `RefNodeManager` also changes `Integer` and `Triangle` on its own every 200 ms via a
`System.Threading.Timer`, so subscribing clients observe changing values without needing to issue a
Write themselves. Test-only control commands (see [Control channel](../README.md#control-channel),
port 62549) are served by `ControlServer.cs`.

- `Program.cs` — builds the `ApplicationConfiguration`, creates a
  self-signed application certificate on first run, registers the
  WebSocket transport binding, and starts the server on
  `opc.tcp://localhost:62543/RefServer` and
  `opc.wss://localhost:62544/RefServer`.
- `RefServerHost.cs` — `StandardServer` subclass that wires up the custom
  node manager.
- `RefNodeManager.cs` — `CustomNodeManager2` subclass that creates the common address space.

Version 1.5 has no `opc.wss://` transport, which `opcjs-client` needs, so the server takes it from the
NuGet package `UA.NETStandard.WebSocket`. Its Kestrel listener uses the OPC UA application instance
certificate for TLS as well.

### Running

```bash
cd ref/uaNet1/RefServer
dotnet run
```

The server accepts anonymous sessions with security policy `None`,
`Basic256Sha256`, `Aes128_Sha256_RsaOaep` or `Aes256_Sha256_RsaPss` (Sign / SignAndEncrypt), on both endpoints.

For opt-in username/password impersonation tests, set both `OPCUA_REF_USERNAME` and
`OPCUA_REF_PASSWORD` before starting the server or running the `tst/node` tests. The server then
advertises `UserName` token policies and retains anonymous access.
This is test-only configuration; do not expose these endpoints on an untrusted network.

## RefClient

An xUnit test project that uses the same NuGet packages as `RefServer`
(`OPCFoundation.NetStandard.Opc.Ua.*` plus `UA.NETStandard.WebSocket`, with
`Opc.Ua.Client` added) to run the same checks as
[`tst/node/tests/opcjs.test.ts`](../../tst/node/tests/opcjs.test.ts)
— get endpoints, read `Integer`, subscribe to the changing `Integer`, detect a shutdown
announcement, get rejected while its certificate is not trusted — against [`ref/opcjs/RefServer`](../opcjs/README.md#refserver).

- `OpcjsServerFixture.cs` — starts `ref/opcjs/RefServer` (`node dist/index.js`, build it
  first with `npm run build`) once per run, or uses an already running one when
  `OPCUA_EXTERNAL_SERVER=1` is set; builds the client `ApplicationConfiguration` (PKI under
  the repo-root `tmp/`).
- `TlsTerminatingProxy.cs` — the UA-.NETStandard WebSocket transport always dials `wss://`,
  while the strict server of `ref/opcjs/RefServer` only speaks plain `ws://`, so the tests connect to it
  through a small TLS-terminating TCP proxy with a throw-away self-signed certificate. That certificate and
  the one of the main server are added to the current user's trusted root store for the duration of the run
  (the transport offers no certificate-validation hook) and removed afterwards.
- `SecuredChannels.cs` — the security policies that the tests are run with.
- `OpcjsRefServerTests.cs` — discovery, secured channels, user tokens, writing, subscribing and shutdown detection.
- `OpcjsAddressSpaceTests.cs` — browsing, and reading the common address space.
- `OpcjsPermissionTests.cs` — access of different users, and nodes that need encryption.
- `OpcjsSessionTests.cs` — several sessions, their limits, token renewal, reconnecting, keep-alive messages and
  error codes of subscriptions.
- `RawSession.cs` — a session that sends nothing on its own.

### Running

```bash
(cd ref/opcjs/RefServer && npm install && npm run build)
cd ref/uaNet1/RefClient
dotnet test
```

