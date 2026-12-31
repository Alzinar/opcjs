# ref/uaNet2

Reference OPC UA server and client built from scratch with version 2.0 of the OPC Foundation
[UA-.NETStandard](https://github.com/OPCFoundation/UA-.NETStandard) stack
(`OPCFoundation.NetStandard.Opc.Ua.*` NuGet packages). `RefServer` and `RefClient` do the same as those in
[`../uaNet1`](../uaNet1/README.md), which use version 1.5, but are written for the API of version 2.0:
dependency injection and hosting, asynchronous node managers, and the `opc.wss://` transport of the stack
(`Opc.Ua.Bindings.Https`).

Generated/received certificates are stored under the repo-root `tmp/` folder (see
[`../README.md`](../README.md#certificates)), not in the OS temp directory.

## RefServer

A server exposing the [common address space](../README.md#common-address-space) on
`opc.tcp://localhost:62556/RefServer` and `opc.wss://localhost:62557/RefServer/`. Tests can manipulate it
through the [control channel](../README.md#control-channel) on port 62558.

- `Program.cs` — configures and starts the server.
- `RefNodeManager.cs` — creates the common address space, and changes `Integer` and `Triangle` every 200 ms.
- `RefServerHost.cs`, `LimitedSessionManager.cs` — a server whose state, sessions and session limits can be
  changed while it runs.
- `ConnectionTracker.cs` — cuts the open WebSocket connections on demand.
- `Logins.cs` — accepts anonymous users, users with a password, and a JSON Web Token, or refuses everybody on
  demand. The control commands `CreateUser` and `IssueToken` create random secrets that are only kept in memory.
- `MultiPolicyWssListenerFactory.cs` — offers all configured security policies on the `opc.wss://` address. The
  WebSocket binding of the stack offers only one of them on its own.
- `ControlServer.cs` — the control channel.

It differs from the defaults of the stack where the tests need it: anonymous users may write and call
methods, every client certificate is accepted until a test sends `RequireTrustedClients on`, and there is
neither a rate limit nor a lockout after failed logins. Do not expose it on an untrusted network.

### Running

```bash
cd ref/uaNet2/RefServer
dotnet run
```

The server accepts sessions with security policy `None`, `Basic256Sha256`, `Aes128_Sha256_RsaOaep`,
`Aes256_Sha256_RsaPss`, `RSA_DH_AesGcm`, `ECC_nistP256_AesGcm` or `ECC_nistP384_AesGcm` (Sign / SignAndEncrypt). It always offers logins with a user name or a token, which have to be encrypted. Set both `OPCUA_REF_USERNAME` and
`OPCUA_REF_PASSWORD` to create a user at the start.

## RefClient

An xUnit test project that runs the same checks as `uaNet1/RefClient` with the client of version 2.0
against [`ref/opcjs/RefServer`](../opcjs/README.md#refserver).

- `OpcjsServerFixture.cs` — starts `ref/opcjs/RefServer` once per run (build it first with `npm run build`),
  or uses an already running one when `OPCUA_EXTERNAL_SERVER=1` is set, and connects clients to it.
- `TlsTerminatingProxy.cs` — the WebSocket transport of the stack always dials `wss://`, while the strict server
  of `ref/opcjs/RefServer` only speaks plain `ws://`, so the tests connect to it through a small TLS-terminating
  proxy. Version 2.0 validates the self-signed TLS certificates itself, so nothing is added to the user's trusted root store.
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
cd ref/uaNet2/RefClient
dotnet test
```
