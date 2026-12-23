# ref/opcjs

A reference OPC UA client built with `opcjs-client`/`opcjs-base` (`RefClientNode`) and a reference
server built with `opcjs-server`, used to exercise the clients themselves (and, over time, other
reference/3rd-party OPC UA clients).

Generated/received certificates are stored under the repo-root `tmp/` folder (see
[`../README.md`](../README.md#certificates)), via an explicit `certificateStore` passed
in `SecurityConfiguration` rather than the client's `./pki`-relative-to-cwd default.

## RefClientNode

Connects anonymously to `wss://localhost:62544/RefServer/`, reads the `Integer` variable and
prints a success message (`index.ts`). The trailing slash matters: the server always advertises
its endpoint path with a trailing `/`, and the client matches on exact path.

### Running

```bash
cd ref/uaNet/RefServer && dotnet run &
cd ref/opcjs/RefClientNode
npm install
npm run dev
```

## RefServer

A minimal server built with `opcjs-server`, exposing the
[common address space](../README.md#common-address-space) (minus the `Methods` object, as `opcjs-server`
has no Call service yet) under the `Objects` folder, in a dedicated custom namespace
(`http://opcjs.dev/UA/RefServer/`, landing at ns=2), matching `uaNet/RefServer`. The server also changes `Integer` and `Triangle` on its own every 200 ms, so
subscribing clients observe changing values without needing to issue a Write themselves. Test-only
control commands (see [Control channel](../README.md#control-channel), HTTP port 62548) are served by
`index.ts`; the address space is built in `addressSpace.ts`.

`opcjs-server` only implements the WebSocket transport without TLS (see
[`pkg/server/src/transport/webSocketListener.ts`](../../pkg/server/src/transport/webSocketListener.ts)),
so its endpoint (`ws://localhost:62547/RefServer`) is unencrypted, unlike the
other two RefServers' `opc.wss://` endpoints. The clients' `downgradeWssToWs()`
(`tests/platform.ts`) rewrites the `wss://` scheme `opcjs-client`
always dials back down to `ws://` for this one test.

- `index.ts` — starts the server on `ws://localhost:62547/RefServer` and
  prints "Server started." once ready.

The same process runs a second, "strict" server on `ws://localhost:62550/RefServer`. It has no
custom nodes, refuses SecurityPolicy None, and only accepts clients that were added to its own trust
list with the control command `TrustClient`.

A third endpoint, `ws://localhost:62553/RefServer`, forwards connections to the first server, but can
pretend to be too busy: the control command `RejectHello <n>` makes it answer the next `n` Hello
messages with an Error message (`busyEndpoint.ts`). `IgnoreHello <n>` makes it ignore the next `n`
connections, and `FreezeConnections` those that are already open.

### Running

```bash
cd ref/opcjs/RefServer
npm install
npm run dev
```

