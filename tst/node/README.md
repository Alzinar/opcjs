# tst/node

Integration tests of the opcjs stack, run in Node.js with Vitest. `tst/web` runs the
same specs in headless Chromium. The package depends on the built `pkg/base` and
`pkg/client`; its global setup starts the RefServers, which have to be built first.

```bash
npm run test:int        # from the repository root: build everything, run all integration tests, clean up

cd tst/node             # or only this package, after the builds
npm install
npm test
npm run tsc             # type-check the tests
```

## Contents

- `tests/uaNet1.test.ts`, `tests/uaNet2.test.ts`, `tests/opcjs.test.ts` —
  one file per RefServer, calling the same shared helpers with the same test
  names: getEndpoints and read-Integer, impersonation, sessions, attribute
  reads, publishing, Int64 array write,
  data-change subscription, shutdown detection, common address space, control
  channel (sessions), browse (Root, recursive Types, leaf variable), method
  calls (`Methods.*`, incl. a 70 000-byte ByteString and LocalizedText
  round-trips) and event subscription with ConditionRefresh. The impersonation,
  method and event suites are `describe.skip` in `opcjs.test.ts` because `opcjs-server`
  has no user authentication, Call service or event support. See
  [`ref/README.md`](../../ref/README.md#what-the-specs-cover) for the full table.
- `tests/certificateStore.test.ts` — certificate management through the platform's
  default certificate store; needs no server.
- `tests/tcp.ts` — suites for connections over `opc.tcp://`, used by all RefServer test files; not executed by `tst/web`.
- `tests/securedChannels.ts` — assertions for secured channels, used by all RefServer test files.
- `tests/clientTrust.ts`, `tests/encryptedSecrets.ts` — assertions for servers that only accept trusted
  clients, and for encrypted user tokens.
- `tests/connectionLoss.ts`, `tests/connectionProxy.ts` — assertions for a client that loses its connection,
  and the TCP proxy that does it.
- `tests/helloRejection.ts`, `tests/unresponsiveServer.ts`, `tests/busyEndpoint.ts` — assertions for a client whose
  server is too busy or does not answer, and the WebSocket relay that pretends it.
- `tests/recovery.ts` — assertions for requests that must not be executed twice, and for a client that keeps
  reconnecting or tells the application that it does not.
- `tests/shared.ts` — the platform-neutral assertions used by the test files.
- `tests/rawClient.ts` — minimal protocol client for the session, attribute read and
  publish suites, which check details the public `opcjs-client` API hides.
- `tests/platform.ts` — the Node.js-specific bits (file-system PKI location,
  control-channel access, `wss://` → `ws://` downgrade for servers without TLS, with the built-in WebSocket or the `ws` package).
  `tst/web` swaps in its own implementation of this module.

