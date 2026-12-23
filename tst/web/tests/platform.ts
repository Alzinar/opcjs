/**
 * Browser implementation of the platform-specific helpers used by the shared ref tests
 * in tst/node/tests. Swapped in for that folder's `./platform.js` via
 * the alias in ../vitest.config.ts; must export the same API.
 */

import { commands } from 'vitest/browser';
import { createDefaultCertificateStore, type CreateDefaultCertificateStoreOptions, type ICertificateStore } from 'opcjs-base';

export type ServerState = 'Running' | 'Shutdown';

declare module 'vitest/browser' {
    interface BrowserCommands {
        sendControlCommandTcp: (port: number, line: string) => Promise<string>;
        sendControlCommandHttp: (url: string, line: string) => Promise<string>;
        setServerStateTcp: (port: number, state: ServerState, estimatedReturnTime?: number) => Promise<void>;
        setServerStateHttp: (url: string, state: ServerState, estimatedReturnTime?: number) => Promise<void>;
    }
}

// The browser store lives in IndexedDB; a fresh Playwright context starts with an empty one.
export const certificateStoreOptions: CreateDefaultCertificateStoreOptions = {
    databaseName: 'tst-web-pki',
};

let temporaryStoreCount = 0;

/**
 * Creates an empty certificate store in its own IndexedDB database. The store never closes its
 * connection, which would block deleting the database; it vanishes with the browser context.
 */
export async function createTemporaryCertificateStore(
    unknownCertificatePolicy?: 'reject' | 'trust',
): Promise<{ store: ICertificateStore; dispose: () => Promise<void> }> {
    const databaseName = `tst-web-temporary-pki-${temporaryStoreCount++}`;
    return {
        store: await createDefaultCertificateStore({ databaseName, unknownCertificatePolicy }),
        dispose: async () => { /* nothing to clean up, see above */ },
    };
}

/** Taken from the environment of the test run by `test.env` in ../vitest.config.ts. */
export const referenceCredentials: { userName?: string; password?: string } = {
    userName: import.meta.env.OPCUA_REF_USERNAME,
    password: import.meta.env.OPCUA_REF_PASSWORD,
};

// The browser can't open raw TCP sockets, so the control channels are driven from the
// Vitest (Node) side via browser commands defined in ../vitest.config.ts.
export async function sendControlCommandTcp(port: number, line: string): Promise<string> {
    return commands.sendControlCommandTcp(port, line);
}

export async function sendControlCommandHttp(url: string, line: string): Promise<string> {
    return commands.sendControlCommandHttp(url, line);
}

export async function setServerStateTcp(port: number, state: ServerState, estimatedReturnTime?: number): Promise<void> {
    await commands.setServerStateTcp(port, state, estimatedReturnTime);
}

export async function setServerStateHttp(url: string, state: ServerState, estimatedReturnTime?: number): Promise<void> {
    await commands.setServerStateHttp(url, state, estimatedReturnTime);
}

/**
 * Rewrites the `wss://` scheme `opcjs-client` always dials to `ws://` for ref/opcjs/RefServer,
 * which has no TLS listener. Vitest's browser mode runs each test file in its own iframe, so
 * this only affects the calling test file.
 */
export function downgradeWssToWs(): void {
    const NativeWebSocket = globalThis.WebSocket;

    class TestWebSocket extends NativeWebSocket {
        constructor(address: string | URL, protocols?: string | string[]) {
            super(address.toString().replace(/^wss:\/\//, 'ws://'), protocols);
        }
    }

    globalThis.WebSocket = TestWebSocket;
}
