import { defineConfig } from 'vitest/config';
import type { BrowserCommand } from 'vitest/node';
import { playwright } from '@vitest/browser-playwright';
import { hostname } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sendBusyCommand, startBusyEndpoint } from '../node/tests/busyEndpoint.js';
import { type ProxyCommand, sendProxyCommand, startConnectionProxy } from '../node/tests/connectionProxy.js';
import { sendControlCommandHttp, sendControlCommandTcp, setServerStateHttp, setServerStateTcp, type ServerState } from '../node/tests/serverControl.js';
import { loadTlsClientCertificate } from './tlsClientCertificate.js';

const here = path.dirname(fileURLToPath(import.meta.url));
// The test specs are shared with ../node; only the platform module differs.
const sharedTestsDir = path.resolve(here, '../node/tests');
// Shared, gitignored location for every ref/ implementation's generated certificates.
const tlsPkiBaseDir = path.resolve(here, '../..', 'tmp', 'tst', 'web', 'tls-pki');

const tlsClientCertificate = await loadTlsClientCertificate(tlsPkiBaseDir);

// uaNet1/RefServer advertises its endpoints with the host name of the machine instead of localhost.
const uaNetHostNames = ['localhost', hostname().toLowerCase()];
/** The server itself, and the proxy to it that uaNet1.test.ts uses to lose connections. */
const uaNetPorts = [62544, 62555];

// The browser can't open raw TCP sockets and the HTTP control endpoint sends no CORS
// headers, so tests/platform.ts drives the RefServers' control channels through these.
const sendControlCommandTcpCommand: BrowserCommand<[number, string]> =
    (_ctx, port, line) => sendControlCommandTcp(port, line);
const sendControlCommandHttpCommand: BrowserCommand<[string, string]> =
    (_ctx, url, line) => sendControlCommandHttp(url, line);
const startConnectionProxyCommand: BrowserCommand<[number, number]> =
    (_ctx, port, targetPort) => startConnectionProxy(port, targetPort);
const sendProxyCommandCommand: BrowserCommand<[number, ProxyCommand]> =
    (_ctx, port, command) => sendProxyCommand(port, command);
const startBusyEndpointCommand: BrowserCommand<[number, string]> =
    (_ctx, port, targetUrl) => startBusyEndpoint(port, targetUrl);
const sendBusyCommandCommand: BrowserCommand<[number, string]> =
    (_ctx, port, line) => sendBusyCommand(port, line);
const setServerStateTcpCommand: BrowserCommand<[number, ServerState, number?]> =
    (_ctx, port, state, estimatedReturnTime) => setServerStateTcp(port, state, estimatedReturnTime);
const setServerStateHttpCommand: BrowserCommand<[string, ServerState, number?]> =
    (_ctx, url, state, estimatedReturnTime) => setServerStateHttp(url, state, estimatedReturnTime);

// The browser has no access to the environment, so the optional credentials of the uaNet RefServers
// are handed over. They only exist in memory.
const referenceCredentials: Record<string, string> = {};
for (const name of ['OPCUA_REF_USERNAME', 'OPCUA_REF_PASSWORD']) {
    const value = process.env[name];
    if (value) referenceCredentials[name] = value;
}

export default defineConfig({
    resolve: {
        alias: [
            { find: /^\.\/platform\.js$/, replacement: path.resolve(here, 'tests/platform.ts') },
        ],
        // The shared specs live outside this project; resolve their bare imports from here.
        dedupe: ['vitest', 'opcjs-base', 'opcjs-client', '@peculiar/x509', 'reflect-metadata'],
    },
    test: {
        dir: sharedTestsDir,
        env: referenceCredentials,
        include: ['**/*.test.ts'],
        fileParallelism: false,
        globalSetup: [path.join(sharedTestsDir, 'globalSetup.ts')],
        browser: {
            enabled: true,
            headless: true,
            screenshotFailures: false,
            provider: playwright({
                // The RefServers use self-signed TLS certificates for their wss:// endpoints
                // (the provider already sets ignoreHTTPSErrors for the page context).
                launchOptions: { args: ['--ignore-certificate-errors'] },
                contextOptions: {
                    clientCertificates: uaNetHostNames.flatMap((hostName) => uaNetPorts.map((port) => ({
                        origin: `https://${hostName}:${port}`,
                        ...tlsClientCertificate,
                    }))),
                },
            }),
            instances: [{ browser: 'chromium' }],
            commands: {
                sendControlCommandTcp: sendControlCommandTcpCommand,
                sendControlCommandHttp: sendControlCommandHttpCommand,
                startConnectionProxy: startConnectionProxyCommand,
                sendProxyCommand: sendProxyCommandCommand,
                startBusyEndpoint: startBusyEndpointCommand,
                sendBusyCommand: sendBusyCommandCommand,
                setServerStateTcp: setServerStateTcpCommand,
                setServerStateHttp: setServerStateHttpCommand,
            },
        },
    },
});
