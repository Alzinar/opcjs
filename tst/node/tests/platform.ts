/**
 * Node.js implementation of the platform-specific helpers used by the shared ref tests.
 *
 * The *.test.ts files and shared.ts in this folder are also executed in a headless
 * browser by tst/web, whose vitest.config.ts aliases `./platform.js`
 * to tst/web/tests/platform.ts. Both modules must export the same API.
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocket as WsWebSocket } from 'ws';
import { createDefaultCertificateStore, type CreateDefaultCertificateStoreOptions, type ICertificateStore } from 'opcjs-base';

export { sendBusyCommand, startBusyEndpoint } from './busyEndpoint.js';
export { type ProxyCommand, sendProxyCommand, startConnectionProxy } from './connectionProxy.js';
export { sendControlCommandHttp, sendControlCommandTcp, setServerStateHttp, setServerStateTcp, type ServerState } from './serverControl.js';

// Shared, easily-gitignored location for every ref/ implementation's generated/received
// certificates (see /tmp/ in .gitignore).
export const certificateStoreOptions: CreateDefaultCertificateStoreOptions = {
    pkiBaseDir: path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..', 'tmp', 'tst', 'node', 'pki'),
};

/** Creates an empty certificate store in a temporary directory; `dispose` deletes it. */
export async function createTemporaryCertificateStore(
    unknownCertificatePolicy?: 'reject' | 'trust',
): Promise<{ store: ICertificateStore; dispose: () => Promise<void> }> {
    const pkiBaseDir = await mkdtemp(path.join(tmpdir(), 'opcjs-cert-store-'));
    return {
        store: await createDefaultCertificateStore({ pkiBaseDir, unknownCertificatePolicy }),
        dispose: () => rm(pkiBaseDir, { recursive: true, force: true }),
    };
}

export const referenceCredentials = {
    userName: process.env.OPCUA_REF_USERNAME,
    password: process.env.OPCUA_REF_PASSWORD,
};

export type WebSocketImplementation = 'built-in' | 'ws';

/**
 * The WebSockets an application can use. They report the loss of a connection differently: the
 * built-in one with an `error` event before the `close` event, the `ws` package only with the latter.
 */
export const webSocketImplementations: WebSocketImplementation[] = ['built-in', 'ws'];

const BuiltInWebSocket = globalThis.WebSocket;

/**
 * `opcjs-client`'s `WebSocketFascade` always dials `wss://` (see
 * pkg/base/src/transports/ws/webSocketFascade.ts), but `opcjs-server`
 * (ref/opcjs/RefServer) only exposes an unencrypted `ws://` listener — see
 * pkg/server/src/transport/webSocketListener.ts. Installs a global
 * `WebSocket` that rewrites `wss://` to `ws://`.
 *
 * Only call this for tests that talk to ref/opcjs/RefServer or to the relay in busyEndpoint.ts. Vitest
 * runs each test file in its own isolated context, so it does not affect other test files. Within the
 * same file, `restoreWebSocket()` ends it.
 */
export function downgradeWssToWs(implementation: WebSocketImplementation = 'built-in'): void {
    const BaseWebSocket = implementation === 'ws' ? WsWebSocket as unknown as typeof WebSocket : BuiltInWebSocket;

    globalThis.WebSocket = class TestWebSocket extends BaseWebSocket {
        constructor(address: string | URL, protocols?: string | string[]) {
            super(address.toString().replace(/^wss:\/\//, 'ws://'), protocols);
        }
    };
}

/** Reverts `downgradeWssToWs()`. */
export function restoreWebSocket(): void {
    globalThis.WebSocket = BuiltInWebSocket;
}

/**
 * Whether the WebSocket connects a second time on its own if the connection is reset when it sends its
 * first TLS message.
 */
export const redialsAfterTlsHello = false;

/** Whether the client can connect to `opc.tcp://` URLs. */
export const hasTcpSockets = true;
