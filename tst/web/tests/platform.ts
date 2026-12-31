/**
 * Browser implementation of the platform-specific helpers used by the shared ref tests
 * in tst/node/tests. Swapped in for that folder's `./platform.js` via
 * the alias in ../vitest.config.ts; must export the same API.
 */

import { commands } from 'vitest/browser';
import { createDefaultCertificateStore, type CreateDefaultCertificateStoreOptions, type ICertificateStore } from 'opcjs-base';

export type ServerState = 'Running' | 'Shutdown';

/** See ../../node/tests/connectionProxy.ts, which cannot be loaded in a browser. */
export type ProxyCommand = import('../../node/tests/connectionProxy.js').ProxyCommand;

declare module 'vitest/browser' {
    interface BrowserCommands {
        sendControlCommandTcp: (port: number, line: string) => Promise<string>;
        sendControlCommandHttp: (url: string, line: string) => Promise<string>;
        startConnectionProxy: (port: number, targetPort: number) => Promise<void>;
        sendProxyCommand: (port: number, command: ProxyCommand) => Promise<string>;
        startBusyEndpoint: (port: number, targetUrl: string) => Promise<void>;
        sendBusyCommand: (port: number, line: string) => Promise<string>;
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

export async function startConnectionProxy(port: number, targetPort: number): Promise<void> {
    await commands.startConnectionProxy(port, targetPort);
}

export async function sendProxyCommand(port: number, command: ProxyCommand): Promise<string> {
    return commands.sendProxyCommand(port, command);
}

export async function startBusyEndpoint(port: number, targetUrl: string): Promise<void> {
    await commands.startBusyEndpoint(port, targetUrl);
}

export async function sendBusyCommand(port: number, line: string): Promise<string> {
    return commands.sendBusyCommand(port, line);
}

export async function setServerStateTcp(port: number, state: ServerState, estimatedReturnTime?: number): Promise<void> {
    await commands.setServerStateTcp(port, state, estimatedReturnTime);
}

export async function setServerStateHttp(url: string, state: ServerState, estimatedReturnTime?: number): Promise<void> {
    await commands.setServerStateHttp(url, state, estimatedReturnTime);
}

export type WebSocketImplementation = 'built-in';

/** The WebSockets an application can use. */
export const webSocketImplementations: WebSocketImplementation[] = ['built-in'];

const BuiltInWebSocket = globalThis.WebSocket;

/**
 * Rewrites the `wss://` scheme `opcjs-client` always dials to `ws://` for the given `ports`, or for all
 * of them: the strict server of ref/opcjs/RefServer and the relay in busyEndpoint.ts have no TLS. Vitest's browser mode runs each test file in its own iframe, so
 * this only affects the calling test file.
 */
export function downgradeWssToWs(ports?: number[], _implementation: WebSocketImplementation = 'built-in'): void {
    class TestWebSocket extends BuiltInWebSocket {
        constructor(address: string | URL, protocols?: string | string[]) {
            const url = new URL(address);
            if (!ports || ports.includes(Number(url.port))) url.protocol = 'ws:';
            super(url, protocols);
        }
    }

    globalThis.WebSocket = TestWebSocket;
}

/** Reverts `downgradeWssToWs()`. */
export function restoreWebSocket(): void {
    globalThis.WebSocket = BuiltInWebSocket;
}

/**
 * Whether the WebSocket connects a second time on its own if the connection is reset when it sends its
 * first TLS message. Chromium does, so the client cannot notice such a reset. It does not apply to
 * `uaNet1/RefServer`: Playwright handles TLS itself for servers that get a client certificate.
 */
export const redialsAfterTlsHello = true;

/** Whether the client can connect to `opc.tcp://` URLs. */
export const hasTcpSockets = false;
