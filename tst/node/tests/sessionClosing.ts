/**
 * Assertions for Sessions that must not stay open on the server (OPC 10000-4 §5.7.3 and §5.7.4),
 * and for user identity tokens that the server does not support (§7.40 and §7.41).
 *
 * They count the Sessions on the server, since the client cannot tell whether one was left open.
 */

import { expect } from 'vitest';
import { type Client, UserIdentity } from 'opcjs-client';
import { AnonymousIdentityToken, ExtensionObject, ExtensionObjectEncoding, IssuedIdentityToken, NodeId, type ServiceError, StatusCode, UserNameIdentityToken } from 'opcjs-base';
import { RawClient } from './rawClient.js';
import { type ControlCommand, createClientFor } from './shared.js';

const integerNodeId = NodeId.newString(2, 'Integer');

export async function countSessions(control: ControlCommand): Promise<number> {
    return Number(await control('SessionCount'));
}

export async function expectReadable(client: Client): Promise<void> {
    const [result] = await client.read([integerNodeId]);
    expect(result?.statusCode).toBe(StatusCode.Good);
}

/** disconnect() closes the Session, even if it was activated again on another connection. */
export async function verifySessionClosedAfterReconnect(endpointUrl: string, control: ControlCommand): Promise<void> {
    const sessionsBefore = await countSessions(control);
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect();
        const sessionId = client.getSession().getSessionId();

        await control('DropConnections');
        // Several requests that notice the loss at the same time must not open several Sessions.
        await Promise.all([expectReadable(client), expectReadable(client), expectReadable(client)]);

        expect(client.getSession().getSessionId()).toBe(sessionId);
        expect(await countSessions(control)).toBe(sessionsBefore + 1);
    } finally {
        await client.disconnect();
    }
    expect(await countSessions(control)).toBe(sessionsBefore);
}

/** Calls that overlap connect() must not open a second Session, or leave one open. */
export async function verifySingleSessionOfOverlappingCalls(endpointUrl: string, control: ControlCommand): Promise<void> {
    const sessionsBefore = await countSessions(control);
    const client = await createClientFor(endpointUrl);
    try {
        // The second connect() replaces the connection of the first one.
        for (let connection = 1; connection <= 2; connection++) {
            await Promise.all([client.connect(), expectReadable(client), expectReadable(client)]);
            expect(await countSessions(control)).toBe(sessionsBefore + 1);
        }

        // Interrupts connect() at different points.
        for (const delayMs of [0, 5, 10, 20, 40]) {
            const connecting = client.connect().catch((error: Error) => error);
            await new Promise((resolve) => setTimeout(resolve, delayMs));
            await client.disconnect();
            await connecting;
            expect(await countSessions(control), `after ${delayMs} ms`).toBe(sessionsBefore);
        }
    } finally {
        await client.disconnect();
    }
}

/** A login that fails is reported, and does not leave a Session behind. */
export async function verifySessionClosedAfterRejectedLogin(
    endpointUrl: string,
    control: ControlCommand,
    expectedError: unknown,
): Promise<void> {
    const sessionsBefore = await countSessions(control);
    const client = await createClientFor(endpointUrl, undefined, UserIdentity.newWithUserName('nobody', 'wrong'));

    await expect(client.connect()).rejects.toMatchObject(expectedError as object);

    expect(await countSessions(control)).toBe(sessionsBefore);
    await client.disconnect();
}

async function withUnactivatedSession(endpointUrl: string, check: (client: RawClient) => Promise<void>): Promise<void> {
    const client = new RawClient();
    try {
        await client.connect(endpointUrl, { activate: false });
        await check(client);
    } finally {
        await client.disconnect();
    }
}

/** Before its activation, a Session can only be closed from the channel that created it (OPC 10000-4 §5.7.4.1). */
export async function verifyCloseUnactivatedSession(
    endpointUrl: string,
    control: ControlCommand,
    expectedStatusCode: StatusCode,
): Promise<void> {
    const sessionsBefore = await countSessions(control);
    await withUnactivatedSession(endpointUrl, async (owner) => {
        await withUnactivatedSession(endpointUrl, async (stranger) => {
            const strangersToken = stranger.authenticationToken;
            stranger.authenticationToken = owner.authenticationToken;
            await expect(stranger.closeSession()).rejects.toMatchObject({ statusCode: expectedStatusCode });
            stranger.authenticationToken = strangersToken;
        });
        expect(await countSessions(control)).toBe(sessionsBefore + 1);

        await owner.closeSession();

        expect(await countSessions(control)).toBe(sessionsBefore);
    });
}

/**
 * Tokens that do not conform to an offered UserTokenPolicy, or that the server cannot decode, are
 * invalid, but do not end the connection; without a token, the user is anonymous.
 *
 * @param deviations - Status codes of a server that answers some of the tokens differently.
 */
export async function verifyInvalidUserTokens(
    endpointUrl: string,
    deviations: Record<string, StatusCode> = {},
): Promise<void> {
    const userName = new UserNameIdentityToken();
    userName.policyId = 'unknown';
    userName.userName = 'nobody';
    userName.password = new Uint8Array([1]);
    userName.encryptionAlgorithm = null;

    const issued = new IssuedIdentityToken();
    issued.policyId = 'unknown';
    issued.tokenData = new Uint8Array([1]);
    issued.encryptionAlgorithm = null;

    const anonymous = new AnonymousIdentityToken();
    anonymous.policyId = 'unknown';

    // The body announces a string of 200 bytes, but ends before it.
    const malformedBody = new Uint8Array([200, 0, 0, 0, 1]);
    const createUndecodableToken = (encodingId: number) =>
        new ExtensionObject(NodeId.newNumeric(0, encodingId), ExtensionObjectEncoding.Binary, undefined, malformedBody);

    const tokens: Record<string, ExtensionObject> = {
        userName: ExtensionObject.newBinary(userName),
        issued: ExtensionObject.newBinary(issued),
        'unknown type': createUndecodableToken(999_999),
        'malformed userName': createUndecodableToken(userName.getBinaryEncodingId()),
        'malformed anonymous': createUndecodableToken(anonymous.getBinaryEncodingId()),
        anonymous: ExtensionObject.newBinary(anonymous),
    };

    await withUnactivatedSession(endpointUrl, async (client) => {
        for (const [name, token] of Object.entries(tokens)) {
            const statusCode = await client.activateSession(token)
                .then(() => StatusCode.Good, (error: Partial<ServiceError>) => error.statusCode);
            expect(statusCode, name).toBe(deviations[name] ?? StatusCode.BadIdentityTokenInvalid);
        }

        await client.activateSession(ExtensionObject.newEmpty());

        const [result] = await client.read([integerNodeId]);
        expect(result?.statusCode).toBe(StatusCode.Good);
    });
}
