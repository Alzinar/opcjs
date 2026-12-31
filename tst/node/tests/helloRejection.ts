/**
 * Assertions for a client whose Hello message is answered with an Error message
 * (OPC 10000-6 §7.1.2.5 and §7.1.5), shared by the RefServer test files.
 */

import { expect } from 'vitest';
import { HelloRejectedError } from 'opcjs-client';
import { ChannelClosedError, StatusCode } from 'opcjs-base';
import { countSessions, expectReadable } from './sessionClosing.js';
import { type ControlCommand, createClientFor } from './shared.js';

/** Rejected attempts after which the client gives up. */
const MAX_ATTEMPTS = 10;

/** Ten attempts with a delay of two seconds in between, plus some reserve. */
export const GIVE_UP_TIMEOUT_MS = 40_000;

/**
 * The client does not try forever to connect to a server that does not know the endpoint URL.
 *
 * Only for servers that abort the connection right after their Error message, which often gets lost on
 * the way. Without it, the client sees a lost connection and does not repeat the attempt at all.
 */
export async function verifyUnknownEndpointUrl(endpointUrl: string): Promise<void> {
    const client = await createClientFor(endpointUrl);

    const rejection: unknown = await client.connect().then(() => undefined, (error: unknown) => error);

    if (!(rejection instanceof ChannelClosedError)) {
        expect(rejection).toBeInstanceOf(HelloRejectedError);
        expect((rejection as HelloRejectedError).statusCode).toBe(StatusCode.BadTcpEndpointUrlInvalid);
    }
    await client.disconnect();
}

/** The client gives up after ten attempts, but can be told to connect again. */
export async function verifyClientGivesUp(endpointUrl: string, control: ControlCommand): Promise<void> {
    const client = await createClientFor(endpointUrl);
    await control(`RejectHello ${3 * MAX_ATTEMPTS}`);
    try {
        await expect(client.connect()).rejects.toMatchObject({ statusCode: StatusCode.BadTcpServerTooBusy });
        await expect(client.read([])).rejects.toMatchObject({ statusCode: StatusCode.BadTcpServerTooBusy });
        expect(Number(await control('RejectHello 0'))).toBe(2 * MAX_ATTEMPTS);

        await client.disconnect();
        await client.connect();
        await expectReadable(client);
    } finally {
        await control('RejectHello 0');
        await client.disconnect();
    }
}

/** A client that lost its connection gives up as well, and fails all requests that wait for it. */
export async function verifyClientGivesUpReconnecting(endpointUrl: string, control: ControlCommand): Promise<void> {
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect();
        await control(`RejectHello ${3 * MAX_ATTEMPTS}`);
        await control('DropConnections');

        const results = await Promise.allSettled([expectReadable(client), expectReadable(client)]);

        for (const result of results) {
            expect(result).toMatchObject({
                status: 'rejected',
                reason: { statusCode: StatusCode.BadTcpServerTooBusy },
            });
        }
        expect(Number(await control('RejectHello 0'))).toBe(2 * MAX_ATTEMPTS);
    } finally {
        await control('RejectHello 0');
        await client.disconnect();
        // The client could not close its Session, whose expiry would disturb later tests that count Sessions.
        await control('CloseSessions');
    }
}

/** A server that is only busy for a while does not cost the client its Session. */
export async function verifyReconnectAfterRejections(endpointUrl: string, control: ControlCommand): Promise<void> {
    const sessionsBefore = await countSessions(control);
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect();
        const sessionId = client.getSession().getSessionId();
        await control('RejectHello 2');
        await control('DropConnections');

        await expectReadable(client);

        expect(client.getSession().getSessionId()).toBe(sessionId);
        expect(Number(await control('RejectHello 0'))).toBe(0);
    } finally {
        await control('RejectHello 0');
        await client.disconnect();
    }
    expect(await countSessions(control)).toBe(sessionsBefore);
}
