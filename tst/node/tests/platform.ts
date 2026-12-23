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

/**
 * `opcjs-client`'s `WebSocketFascade` always dials `wss://` (see
 * pkg/base/src/transports/ws/webSocketFascade.ts), but `opcjs-server`
 * (ref/opcjs/RefServer) only exposes an unencrypted `ws://` listener — see
 * pkg/server/src/transport/webSocketListener.ts. Installs a global
 * `WebSocket` that wraps the Node `ws` package and rewrites `wss://` to `ws://`.
 *
 * Only call this from tests that talk to ref/opcjs/RefServer: Vitest runs each
 * test file in its own isolated context, so this does not affect the other
 * tests, which need the real, TLS-backed global `WebSocket`.
 */
export function downgradeWssToWs(): void {
    class TestWebSocket extends WsWebSocket {
        constructor(address: string | URL, protocols?: string | string[]) {
            const url = typeof address === 'string' ? address : address.toString();
            super(url.replace(/^wss:\/\//, 'ws://'), protocols);
        }
    }

    (globalThis as unknown as { WebSocket: unknown }).WebSocket = TestWebSocket;
}
