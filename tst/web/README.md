# tst/web

Runs every test spec of [`tst/node/tests`](../node/tests) unchanged, but inside headless
Chromium, using Vitest's browser mode with the Playwright provider. There is
no UI; `npm test` launches the browser, runs the specs and exits.

- `vitest.config.ts` — points Vitest at `../node/tests`, reuses its
  `globalSetup.ts` (which starts/stops all RefServers), and aliases the specs'
  `./platform.js` import to `tests/platform.ts`.
- `tests/platform.ts` — the browser implementation: the OPC UA application
  certificate lives in IndexedDB, the RefServers' test-only control channels
  (raw TCP / HTTP without CORS headers, unreachable from a page) are driven
  through Vitest browser commands executed in Node, like the proxy that loses connections and the relay in
  `busyEndpoint.ts`, and the `wss://` → `ws://`
  downgrade wraps the browser's native `WebSocket`. It also turns off the suites of `tcp.ts`, as browsers
  have no TCP sockets.
- `tlsClientCertificate.ts` — `uaNet1/RefServer`'s Kestrel `wss://` listener
  requests an (optional) TLS client certificate (`uaNet2` does not); Chromium cancels a WebSocket
  opening handshake when that happens and no certificate gets selected, so
  Playwright presents an OPC UA-style certificate (generated with
  `opcjs-base`) for the ports 62544 and 62555 (the proxy that loses connections) of `localhost` and of the machine's host name, which the
  server uses in its endpoint URLs.
- `OPCUA_REF_USERNAME` and `OPCUA_REF_PASSWORD` are handed over to the page through Vitest's `test.env`,
  so the user name tests run in the browser, too.
- The RefServers use self-signed TLS certificates; Chromium is launched with
  `--ignore-certificate-errors`.

## Running

Build `pkg/base`, `pkg/client` and the RefServers first, or use `npm run test:int` from the
repository root.

```bash
cd tst/web
npm install
npm run install:browser   # downloads Playwright's headless Chromium
npm test
```
