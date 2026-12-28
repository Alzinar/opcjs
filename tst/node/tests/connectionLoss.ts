/**
 * Assertions for a client that loses its connection (OPC 10000-4 §6.7), shared by the RefServer test
 * files. The application sends no request that would make the client notice it: it has to reconnect
 * on its own.
 */

import { expect, vi } from 'vitest';
import type { Client } from 'opcjs-client';
import { ChannelClosedError, NodeId } from 'opcjs-base';
import { sendProxyCommand, type ProxyCommand } from './platform.js';
import { countSessions, expectReadable } from './sessionClosing.js';
import { type ControlCommand, createClientFor } from './shared.js';

const KEEP_ALIVE_INTERVAL_MS = 200;
const RECOVERY_TIMEOUT_MS = 5_000;
/** WebSocket, Hello, OpenSecureChannel and ActivateSession: 4 messages, or up to 6 with TLS. */
const MAX_LOGIN_MESSAGES = 6;
/** Message of the error if the WebSocket or the TCP connection cannot be opened. */
const NOT_CONNECTED = /^(WebSocket error during connect|Cannot connect to localhost:\d+: .*(ECONNREFUSED|ECONNRESET).*)$/;

const integerNodeId = NodeId.newString(2, 'Integer');

type SendCommand = (command: ProxyCommand) => Promise<string>;

/** Ways to lose a connection, by their names in the tests. */
export const connectionLosses: [string, (proxy: SendCommand) => Promise<unknown>][] = [
    ['is reset', (proxy) => proxy('Reset')],
    ['is closed without a WebSocket closing handshake', (proxy) => proxy('Close')],
    ['is reset and the network is down for a second', async (proxy) => {
        await proxy('GoDown');
        await new Promise((resolve) => setTimeout(resolve, 1_000));
        await proxy('GoUp');
    }],
];

/** Runs `check` with a connected client whose connection leads through the proxy on `proxyPort`. */
async function withClient(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    check: (client: Client, proxy: SendCommand) => Promise<void>,
): Promise<void> {
    const proxiedUrl = new URL(endpointUrl);
    proxiedUrl.port = String(proxyPort);
    const client = await createClientFor(proxiedUrl.toString(), (configuration) => {
        configuration.keepAliveIntervalMs = KEEP_ALIVE_INTERVAL_MS;
        configuration.requestTimeoutMs = 2_000;
        // The tests lose the connection again and again, which would make the client wait longer and longer.
        configuration.minReconnectDelayMs = 50;
        configuration.maxReconnectDelayMs = 200;
    });
    try {
        await client.connect();
        await check(client, (command) => sendProxyCommand(proxyPort, command));
    } finally {
        await client.disconnect({ force: true });
        // Only needed if the check has failed: no reset must be left for the next test.
        await sendProxyCommand(proxyPort, 'ResetNext 0');
        // The Session stays open if the connection was not replaced.
        await control('CloseSessions');
    }
}

/** Loses the connection and expects a new one with the same Session, although nothing is requested. */
async function expectReplaced(
    client: Client,
    proxy: SendCommand,
    control: ControlCommand,
    loseConnection: () => Promise<unknown>,
): Promise<void> {
    const session = client.getSession();
    const sessionsBefore = await countSessions(control);

    await loseConnection();

    await vi.waitFor(async () => {
        expect(client.getSession()).not.toBe(session);
        expect(await proxy('ConnectionCount')).toBe('1');
    }, { timeout: RECOVERY_TIMEOUT_MS });
    expect(client.getSession().getSessionId()).toBe(session.getSessionId());
    expect(await countSessions(control)).toBe(sessionsBefore);
}

/** Without a subscription, the keep-alive read notices the loss. */
export async function verifyConnectionReplaced(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    loseConnection: (proxy: SendCommand) => Promise<unknown>,
): Promise<void> {
    await withClient(endpointUrl, proxyPort, control, async (client, proxy) => {
        await expectReplaced(client, proxy, control, () => loseConnection(proxy));
        // The new connection is monitored as well.
        await expectReplaced(client, proxy, control, () => proxy('Reset'));
        await expectReadable(client);
    });
}

/** With a subscription, notifications arrive again after the loss, and none of them is missing. */
export async function verifySubscriptionResumed(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    loseConnection: (proxy: SendCommand) => Promise<unknown>,
): Promise<void> {
    await withClient(endpointUrl, proxyPort, control, async (client, proxy) => {
        const values: number[] = [];
        await client.subscribe([integerNodeId], ([{ value }]) => { values.push(Number(value)); }, {
            requestedPublishingInterval: 100,
            // Every change is reported, whenever it happens.
            samplingInterval: 0,
        });
        const expectNotifications = async (): Promise<void> => {
            const countBefore = values.length;
            await vi.waitFor(() => expect(values.length).toBeGreaterThan(countBefore + 1), {
                timeout: RECOVERY_TIMEOUT_MS,
            });
        };
        await expectNotifications();

        await expectReplaced(client, proxy, control, () => loseConnection(proxy));

        await expectNotifications();
        // The RefServers increment Integer by 1.
        expect(values).toEqual(values.map((_value, index) => values[0] + index));
    });
}

/** The new connection is lost as well, at any point until the Session is activated on it, or right after that. */
export async function verifyRecoveryFromLossDuringLogin(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    options: { hasSubscription: boolean },
): Promise<void> {
    await withClient(endpointUrl, proxyPort, control, async (client, proxy) => {
        let notificationCount = 0;
        if (options.hasSubscription) {
            await client.subscribe([integerNodeId], () => { notificationCount++; }, {
                requestedPublishingInterval: 100,
            });
        }
        for (let message = 1; message <= MAX_LOGIN_MESSAGES; message++) {
            await expectReplaced(client, proxy, control, async () => {
                await proxy(`ResetNext ${message}`);
                await proxy('Reset');
                await vi.waitFor(async () => expect(await proxy('PendingResets'), `message ${message}`).toBe('0'), {
                    timeout: RECOVERY_TIMEOUT_MS,
                });
            });
            if (options.hasSubscription) {
                const countBefore = notificationCount;
                await vi.waitFor(() => expect(notificationCount, `message ${message}`).toBeGreaterThan(countBefore + 1), {
                    timeout: RECOVERY_TIMEOUT_MS,
                });
            }
        }
    });
}

/**
 * connect() does not wait for a network that is down, but reports it at once. Then the network fails
 * at each message of the client from `firstMessage` on.
 */
export async function verifyConnectWithoutNetwork(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    firstMessage = 1,
): Promise<void> {
    await withClient(endpointUrl, proxyPort, control, async (client, proxy) => {
        await proxy('GoDown');
        try {
            await expect(client.connect()).rejects.toThrow(NOT_CONNECTED);
        } finally {
            await proxy('GoUp');
        }
        for (let message = firstMessage; message <= 3; message++) {
            await proxy(`ResetNext ${message}`);
            const error: unknown = await client.connect().catch((reason: unknown) => reason);
            expect(error, `message ${message}`).toBeInstanceOf(Error);
            // Only one attempt was made.
            expect(await proxy('ConnectionCount')).toBe('0');
            // Once it is open, it is the connection that was lost.
            if (!NOT_CONNECTED.test((error as Error).message)) {
                expect(error).toBeInstanceOf(ChannelClosedError);
            }
        }
        await client.connect();
        await expectReadable(client);
    });
}
