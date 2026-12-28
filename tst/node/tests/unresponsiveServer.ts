/**
 * Assertions for a client whose server does not answer (OPC 10000-4 §7.32, §5.14.1.1 and §6.7), and
 * for a client that drops its connection without waiting for the server, shared by the RefServer
 * test files.
 */

import { expect, vi } from 'vitest';
import type { Client } from 'opcjs-client';
import { NodeId, RequestTimeoutError, StatusCode, uaInt64 } from 'opcjs-base';
import { countSessions, expectReadable } from './sessionClosing.js';
import { type ControlCommand, createClientFor } from './shared.js';

const REQUEST_TIMEOUT_MS = 500;
/** Time that something without any waiting may take on a busy computer. */
const AT_ONCE_MS = 250;
/** Longer than any test, so that the client does not notice by itself that the server is gone. */
const NEVER_MS = 1_000_000;

const integerNodeId = NodeId.newString(2, 'Integer');
const staticNodeId = NodeId.newString(2, 'Static_Int32');
const arrayNodeId = NodeId.newString(2, 'Int64Array');

/** Runs `check` with a client, and removes the Sessions it leaves on the server on purpose. */
async function withClient(
    endpointUrl: string,
    control: ControlCommand,
    keepAliveIntervalMs: number,
    check: (client: Client) => Promise<void>,
): Promise<void> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.requestTimeoutMs = REQUEST_TIMEOUT_MS;
        configuration.keepAliveIntervalMs = keepAliveIntervalMs;
    });
    try {
        await check(client);
    } finally {
        await client.disconnect({ force: true });
        await control('CloseSessions');
    }
}

/** Runs `operation` and returns how long it takes, in milliseconds. */
async function measure(operation: () => Promise<unknown>): Promise<number> {
    const start = performance.now();
    await operation();
    return performance.now() - start;
}

async function expectTimeout(operation: () => Promise<unknown>): Promise<void> {
    let error: unknown;
    const elapsedMs = await measure(() => operation().catch((reason: unknown) => { error = reason; }));

    expect(error).toBeInstanceOf(RequestTimeoutError);
    expect((error as RequestTimeoutError).statusCode).toBe(StatusCode.BadRequestTimeout);
    // Timers may fire a little early compared to performance.now().
    expect(elapsedMs).toBeGreaterThan(REQUEST_TIMEOUT_MS - 20);
    expect(elapsedMs).toBeLessThan(5 * REQUEST_TIMEOUT_MS);
}

/** Requests fail if there is no answer, but the client neither repeats them nor connects again. */
export async function verifyRequestTimeout(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await client.connect();
        await expectReadable(client);
        const session = client.getSession();
        await control('FreezeConnections');

        await expectTimeout(() => client.read([integerNodeId]));
        await expectTimeout(() => client.write(arrayNodeId, [uaInt64(1n), uaInt64(2n)]));

        expect(client.getSession()).toBe(session);
    });
}

/** Connecting fails if the server accepts the WebSocket, but does not answer. */
export async function verifyConnectTimeout(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await control('IgnoreHello 2');

        await expectTimeout(() => client.connect());
        await expectTimeout(() => client.getEndpoints());

        await client.connect();
        await expectReadable(client);
    });
}

/** The keep-alive notices that the server does not answer any more, and the client reconnects. */
export async function verifyDeadConnectionReplaced(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, 200, async (client) => {
        await client.connect();
        const sessionsBefore = await countSessions(control);
        const session = client.getSession();
        await control('FreezeConnections');

        await vi.waitFor(() => expect(client.getSession()).not.toBe(session), { timeout: 5_000 });

        expect(client.getSession().getSessionId()).toBe(session.getSessionId());
        expect(await countSessions(control)).toBe(sessionsBefore);
        await expectReadable(client);
    });
}

/** Overdue notifications make the client reconnect, after which the subscription goes on. */
export async function verifySubscriptionOfDeadConnectionResumed(
    endpointUrl: string,
    control: ControlCommand,
): Promise<void> {
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await client.connect();
        const session = client.getSession();
        let notificationCount = 0;
        await client.subscribe([integerNodeId], () => { notificationCount++; }, {
            requestedPublishingInterval: 100,
            requestedMaxKeepAliveCount: 5,
        });
        await vi.waitFor(() => expect(notificationCount).toBeGreaterThan(1), { timeout: 5_000 });
        await control('FreezeConnections');
        const countBefore = notificationCount;

        await vi.waitFor(() => expect(notificationCount).toBeGreaterThan(countBefore + 1), { timeout: 10_000 });

        expect(client.getSession().getSessionId()).toBe(session.getSessionId());
    });
}

/** With the Session, its subscriptions are lost. The client must not reconnect again and again because of that. */
export async function verifySubscriptionLostWithSession(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, 200, async (client) => {
        await client.connect();
        const firstSession = client.getSession();
        await client.subscribe([integerNodeId], () => undefined, { requestedPublishingInterval: 100 });
        await control('CloseSessions');
        await control('DropConnections');
        await vi.waitFor(() => expect(client.getSession()).not.toBe(firstSession), { timeout: 5_000 });
        const secondSession = client.getSession();

        await new Promise((resolve) => setTimeout(resolve, 1_000));

        expect(client.getSession()).toBe(secondSession);
        let notificationCount = 0;
        await client.subscribe([integerNodeId], () => { notificationCount++; }, { requestedPublishingInterval: 100 });
        await vi.waitFor(() => expect(notificationCount).toBeGreaterThan(1), { timeout: 5_000 });
    });
}

/** Waiting for a notification may take longer than the request timeout. */
export async function verifySubscriptionOutlivesRequestTimeout(
    endpointUrl: string,
    control: ControlCommand,
): Promise<void> {
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await client.connect();
        const session = client.getSession();
        const values: unknown[] = [];
        const subscription = await client.subscribe(
            [staticNodeId],
            (data) => values.push(...data.map(({ value }) => value)),
            { requestedPublishingInterval: 100, requestedMaxKeepAliveCount: 12 },
        );
        const keepAliveMs = subscription.revisedPublishingInterval * subscription.revisedMaxKeepAliveCount;
        expect(keepAliveMs).toBeGreaterThan(2 * REQUEST_TIMEOUT_MS);

        await new Promise((resolve) => setTimeout(resolve, 3 * keepAliveMs));

        expect(values).toEqual([7]);
        // A reconnect would have replaced this object.
        expect(client.getSession()).toBe(session);
        await expectReadable(client);
    });
}

/** Without waiting, the server is not told, so it keeps the Session until its timeout. */
export async function verifyForcedDisconnect(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await client.connect();
        await client.subscribe([staticNodeId], () => undefined);
        await expectReadable(client);
        const sessionsBefore = await countSessions(control);
        const read = client.read([integerNodeId]).then(() => undefined, (error: Error) => error.message);

        expect(await measure(() => client.disconnect({ force: true }))).toBeLessThan(AT_ONCE_MS);

        expect(await read).toContain('disconnected');
        await expect(client.read([integerNodeId])).rejects.toThrow('disconnected');
        expect(await countSessions(control)).toBe(sessionsBefore);

        await client.connect();
        await expectReadable(client);
        await client.disconnect();
        expect(await countSessions(control)).toBe(sessionsBefore);
    });
}

/** connect(), getEndpoints() and requests fail at once, even though the server does not answer. */
export async function verifyForcedDisconnectFromSilentServer(
    endpointUrl: string,
    control: ControlCommand,
): Promise<void> {
    const situations: Record<string, (client: Client) => Promise<Promise<unknown>[]>> = {
        'connect() and getEndpoints()': async (client) => {
            await control('IgnoreHello 2');
            return [client.connect(), client.getEndpoints()];
        },
        requests: async (client) => {
            await client.connect();
            await control('FreezeConnections');
            return [client.read([integerNodeId]), client.browse(integerNodeId)];
        },
    };
    for (const [name, start] of Object.entries(situations)) {
        await withClient(endpointUrl, control, NEVER_MS, async (client) => {
            const pending = (await start(client)).map((operation) =>
                operation.then(() => undefined, (error: Error) => error.message));
            await new Promise((resolve) => setTimeout(resolve, 100));

            const elapsedMs = await measure(async () => {
                await client.disconnect({ force: true });
                for (const message of await Promise.all(pending)) {
                    expect(message, name).toContain('disconnected');
                }
            });

            expect(elapsedMs, name).toBeLessThan(AT_ONCE_MS);
        });
    }

    // A normal disconnect() waits for the answer to CloseSession, until it is told not to.
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await client.connect();
        await control('FreezeConnections');
        const disconnecting = client.disconnect();

        const elapsedMs = await measure(async () => {
            await client.disconnect({ force: true });
            await disconnecting;
        });

        expect(elapsedMs).toBeLessThan(AT_ONCE_MS);
    });
}

/** The WebSocket is closed as well, whether it was already in use or not. */
export async function verifySocketClosedByForcedDisconnect(
    endpointUrl: string,
    control: ControlCommand,
): Promise<void> {
    const countConnections = async () => Number(await control('ConnectionCount'));
    await withClient(endpointUrl, control, NEVER_MS, async (client) => {
        await control('DropConnections');
        await vi.waitFor(async () => expect(await countConnections()).toBe(0));

        await client.connect();
        expect(await countConnections()).toBe(1);
        await client.disconnect({ force: true });
        await vi.waitFor(async () => expect(await countConnections()).toBe(0), { timeout: 1_000 });

        for (const delayMs of [0, 1, 5, 20]) {
            const connecting = client.connect().catch((error: Error) => error);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            await client.disconnect({ force: true });
            await connecting;
        }
        await vi.waitFor(async () => expect(await countConnections()).toBe(0), { timeout: 1_000 });
    });
}
