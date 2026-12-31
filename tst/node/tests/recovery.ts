/**
 * Assertions for what a client does after its connection is lost, shared by the RefServer test files:
 *
 * - It does not send a request again that the server may have executed (OPC 10000-4 §5.11.4 and
 *   §5.12.2). The server counts how often it did.
 * - It keeps reconnecting on its own while the server refuses it temporarily, and tells the
 *   application when it stops (OPC 10000-4 §5.7.2.3, §5.7.3.3 and §6.7, OPC 10000-6 §7.1.5).
 * - It creates subscriptions again that the server has lost, also when it was restarted (OPC 10000-4 §6.7).
 */

import { expect, vi } from 'vitest';
import type { Client, ConfigurationClient, RecoveryFailure, Subscription } from 'opcjs-client';
import { ChannelClosedError, NodeId, RequestAbandonedError, StatusCode, uaInt32, uaInt64 } from 'opcjs-base';
import { ADD_METHOD, METHODS_OBJECT } from './commonAddressSpace.js';
import { sendProxyCommand } from './platform.js';
import { countSessions, expectReadable } from './sessionClosing.js';
import { type ControlCommand, createClientFor, SERVER_OBJECT_NOTIFIER, waitForRefreshEvents } from './shared.js';

const RECOVERY_TIMEOUT_MS = 5_000;
/** Longer than any test, so that only the requests under test are sent. */
const NEVER_MS = 1_000_000;

const integerNodeId = NodeId.newString(2, 'Integer');
const arrayNodeId = NodeId.newString(2, 'Int64Array');

/** A request that changes something, and the control command that counts its executions. */
type CountedRequest = { countCommand: 'WriteCount' | 'CallCount'; send: (client: Client) => Promise<unknown> };

export const countedWrite: CountedRequest = {
    countCommand: 'WriteCount',
    send: async (client) => expect(await client.write(arrayNodeId, [uaInt64(1n)])).toBe(StatusCode.Good),
};

export const countedCall: CountedRequest = {
    countCommand: 'CallCount',
    send: async (client) => {
        const { statusCode, values } = await client.callMethod(METHODS_OBJECT, ADD_METHOD, [uaInt32(1), uaInt32(2)]);
        expect({ statusCode, values }).toEqual({ statusCode: StatusCode.Good, values: [3] });
    },
};

/** Runs `check` with a connected client, and records what it reports to the application. */
async function withClient(
    endpointUrl: string,
    control: ControlCommand,
    configure: (configuration: ConfigurationClient) => void,
    check: (client: Client, failures: RecoveryFailure[]) => Promise<void>,
): Promise<void> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.keepAliveIntervalMs = NEVER_MS;
        configuration.minReconnectDelayMs = 50;
        configuration.maxReconnectDelayMs = 200;
        configure(configuration);
    });
    const failures: RecoveryFailure[] = [];
    client.onRecoveryFailed = (failure) => failures.push(failure);
    try {
        await client.connect();
        await check(client, failures);
    } finally {
        await client.disconnect({ force: true });
        await control('CloseSessions');
    }
}

function wait(durationMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, durationMs));
}

function getProxiedUrl(endpointUrl: string, proxyPort: number): string {
    const proxiedUrl = new URL(endpointUrl);
    proxiedUrl.port = String(proxyPort);
    return proxiedUrl.toString();
}

/** The connection ends after the server has executed the request, but before the client knows it. */
export async function verifyInterruptedRequestNotRepeated(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    { countCommand, send }: CountedRequest,
): Promise<void> {
    await withClient(getProxiedUrl(endpointUrl, proxyPort), control, () => undefined, async (client, failures) => {
        await expectReadable(client);
        const session = client.getSession();
        const countBefore = Number(await control(countCommand));

        await sendProxyCommand(proxyPort, 'ResetNextAnswer');
        const error: unknown = await send(client).catch((reason: unknown) => reason);

        expect(error).toBeInstanceOf(RequestAbandonedError);
        expect((error as Error).cause).toBeInstanceOf(ChannelClosedError);
        // The client reconnects in the background, and does not send the request on the new connection.
        await vi.waitFor(() => expect(client.getSession()).not.toBe(session), { timeout: RECOVERY_TIMEOUT_MS });
        expect(client.getSession().getSessionId()).toBe(session.getSessionId());
        await wait(300);
        expect(Number(await control(countCommand))).toBe(countBefore + 1);

        await send(client);
        expect(Number(await control(countCommand))).toBe(countBefore + 2);
        expect(failures).toEqual([]);
    });
}

/** The connection had already ended when the application sent the request. */
export async function verifyRequestSentAfterReconnect(
    endpointUrl: string,
    proxyPort: number,
    control: ControlCommand,
    { countCommand, send }: CountedRequest,
): Promise<void> {
    await withClient(getProxiedUrl(endpointUrl, proxyPort), control, () => undefined, async (client) => {
        await expectReadable(client);
        const countBefore = Number(await control(countCommand));
        await sendProxyCommand(proxyPort, 'Reset');
        // Until the client knows that it cannot send anything any more.
        await wait(300);

        await send(client);

        expect(Number(await control(countCommand))).toBe(countBefore + 1);
    });
}

/** A server that lost the Session and has no room for a new one is asked again until it has. */
export async function verifyRecoveryFromSessionLimit(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, () => undefined, async (client, failures) => {
        const other = await createClientFor(endpointUrl);
        const session = client.getSession();
        try {
            await control('CloseSessions');
            await other.connect();
            await control(`SetMaxSessions ${await countSessions(control)}`);
            // Makes the client notice that its Session is gone.
            await expect(client.read([integerNodeId])).rejects.toMatchObject({
                statusCode: expect.toBeOneOf([StatusCode.BadSessionIdInvalid, StatusCode.BadSessionClosed]) as number,
            });
            await wait(1_000);
            expect(client.getSession()).toBe(session);
            expect(failures).toEqual([]);

            await other.disconnect();

            await vi.waitFor(() => expect(client.getSession()).not.toBe(session), { timeout: RECOVERY_TIMEOUT_MS });
            await expectReadable(client);
            expect(failures).toEqual([]);
        } finally {
            await control('SetMaxSessions 100');
            await other.disconnect({ force: true });
        }
    });
}

/** A server that refuses the login is not asked again, unless the application wants it. */
export async function verifyRefusedLoginReported(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, () => undefined, async (client, failures) => {
        await client.subscribe([integerNodeId], () => undefined, { requestedPublishingInterval: 100 });
        let reconnected: Promise<void> | undefined;
        client.onRecoveryFailed = (failure) => {
            failures.push(failure);
            reconnected = control('RefuseLogins off').then(() => client.connect());
        };
        try {
            await control('RefuseLogins on');
            await control('DropConnections');
            await vi.waitFor(() => expect(reconnected).toBeDefined(), { timeout: RECOVERY_TIMEOUT_MS });
            await reconnected;

            await expectReadable(client);
            await wait(500);
            expect(failures).toEqual([
                { affected: 'connection', error: expect.objectContaining({ statusCode: StatusCode.BadIdentityTokenRejected }) as Error },
            ]);
        } finally {
            await control('RefuseLogins off');
        }
    });
}

/** The client gives up reconnecting on its own after ten rejected Hello messages, and says so. */
export async function verifyRejectedHelloReported(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, () => undefined, async (client, failures) => {
        await client.subscribe([integerNodeId], () => undefined, { requestedPublishingInterval: 100 });
        try {
            await control('RejectHello 1000');
            await control('DropConnections');
            await vi.waitFor(() => expect(failures).toHaveLength(1), { timeout: 30_000, interval: 100 });
            expect(failures).toEqual([
                { affected: 'connection', error: expect.objectContaining({ statusCode: StatusCode.BadTcpServerTooBusy }) as Error },
            ]);

            expect(Number(await control('RejectHello 0'))).toBe(990);
            await client.connect();
            await expectReadable(client);
            expect(failures).toHaveLength(1);
        } finally {
            await control('RejectHello 0');
        }
    });
}

/** Subscriptions that the server has deleted with their Session cannot be transferred. The client creates them again. */
export async function verifyLostSubscriptionsRestored(endpointUrl: string, control: ControlCommand): Promise<void> {
    await withClient(endpointUrl, control, () => undefined, async (client, failures) => {
        const options = { requestedPublishingInterval: 100 };
        let notificationCount = 0;
        const received = waitForRefreshEvents();
        const values = await client.subscribe([integerNodeId], () => { notificationCount++; }, options);
        const events = await client.subscribeEvent([SERVER_OBJECT_NOTIFIER], received.callback, options);
        const restored: Subscription[] = [];
        client.onSubscriptionRestored = (subscription) => restored.push(subscription);
        await vi.waitFor(() => expect(notificationCount).toBeGreaterThan(1), { timeout: RECOVERY_TIMEOUT_MS });

        await control('CloseSessions');

        await vi.waitFor(() => expect(restored).toHaveLength(2), { timeout: RECOVERY_TIMEOUT_MS });
        expect(new Set(restored)).toEqual(new Set([values, events]));
        const countBefore = notificationCount;
        await vi.waitFor(() => expect(notificationCount).toBeGreaterThan(countBefore + 1), { timeout: RECOVERY_TIMEOUT_MS });
        await events.conditionRefresh();
        expect(await received.result).not.toEqual([]);

        // The handle deletes the subscription that the server has now.
        await values.delete();
        const countAfter = notificationCount;
        await wait(500);
        expect(notificationCount).toBe(countAfter);
        await events.delete();
        expect(failures).toEqual([]);
    });
}

/**
 * After a restart, the server knows neither the session nor the subscriptions. The client restores both
 * on its own. If the server has other namespaces then, the subscription continues with the same nodes,
 * whose NodeIds have changed (OPC 10000-4 §5.7.1).
 */
export async function verifySubscriptionsAfterRestart(
    endpointUrl: string,
    control: ControlCommand,
    { hasOtherNamespaces }: { hasOtherNamespaces: boolean },
): Promise<void> {
    const options = { requestedPublishingInterval: 100, samplingInterval: 100 };
    const newNodeId = NodeId.newString(hasOtherNamespaces ? 3 : 2, 'Integer');
    try {
        await withClient(endpointUrl, control, () => undefined, async (client, failures) => {
            let values: { id: string; value: unknown }[] = [];
            const received = waitForRefreshEvents();
            const integer = await client.subscribe([integerNodeId], (data) => {
                values.push(...data.map(({ id, value }) => ({ id: id.toString(), value })));
            }, options);
            const events = await client.subscribeEvent([SERVER_OBJECT_NOTIFIER], received.callback, options);
            const restored: Subscription[] = [];
            client.onSubscriptionRestored = (subscription) => restored.push(subscription);
            const sessionId = client.getSession().getSessionId();
            await vi.waitFor(() => expect(values.length).toBeGreaterThan(1), { timeout: RECOVERY_TIMEOUT_MS });
            expect(new Set(values.map(({ id }) => id))).toEqual(new Set([integerNodeId.toString()]));

            // Long enough for several attempts to connect.
            const restarted = control(`Restart 500${hasOtherNamespaces ? ' urn:opcjs:test:preceding' : ''}`);
            await vi.waitFor(() => expect(restored).toHaveLength(2), { timeout: RECOVERY_TIMEOUT_MS });
            await restarted;

            expect(new Set(restored)).toEqual(new Set([integer, events]));
            expect(integer.failedItems).toEqual([]);
            expect(client.getSession().getSessionId()).not.toBe(sessionId);
            values = [];
            await vi.waitFor(() => expect(values.length).toBeGreaterThan(2), { timeout: RECOVERY_TIMEOUT_MS });
            expect(new Set(values.map(({ id }) => id))).toEqual(new Set([newNodeId.toString()]));
            const numbers = values.map(({ value }) => Number(value));
            expect(numbers).toEqual([...new Set(numbers)].sort((a, b) => a - b));
            // The node that has the old NodeId now would report -1.
            expect(numbers[0]).toBeGreaterThanOrEqual(0);
            await events.conditionRefresh();
            expect(await received.result).not.toEqual([]);

            // The other services work with the new session as well.
            const [{ statusCode }] = await client.read([newNodeId]);
            expect(statusCode).toBe(StatusCode.Good);
            expect(await countSessions(control)).toBe(1);
            await integer.delete();
            await events.delete();
            expect(failures).toEqual([]);
        });
    } finally {
        if (hasOtherNamespaces) await control('Restart 0');
    }
}
