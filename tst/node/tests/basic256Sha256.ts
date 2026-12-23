/**
 * Assertions for SecurityPolicy Basic256Sha256 (profile 2059), shared by the RefServer test files.
 *
 * Every helper opens its own client. The checks that only make sense on a secured channel are
 * run for both MessageSecurityModes by the callers.
 */

import { expect, vi } from 'vitest';
import { type Client, ServerCertificateRejectedError, UserIdentity } from 'opcjs-client';
import {
    type EndpointDescription, MessageSecurityModeEnum, NodeId, SECURITY_POLICY_BASIC256SHA256_URI, StatusCode, uaDouble,
    type Variant,
} from 'opcjs-base';
import { createTemporaryCertificateStore } from './platform.js';
import { type ControlCommand, createClientFor } from './shared.js';

export const securedModes: [string, MessageSecurityModeEnum][] = [
    ['Sign', MessageSecurityModeEnum.Sign],
    ['SignAndEncrypt', MessageSecurityModeEnum.SignAndEncrypt],
];

const integerNodeId = NodeId.newString(2, 'Integer');
const largeArrayNodeId = NodeId.newString(2, 'LargeDoubleArray');

/** The part of the client's private channel these tests look into. */
type ChannelInternals = {
    secureChannelFacade: {
        getSecurityPolicy(): string;
        getSecurityMode(): MessageSecurityModeEnum;
        renewSecurityToken(): Promise<void>;
    };
};

function channelOf(client: Client): ChannelInternals['secureChannelFacade'] {
    return (client as unknown as ChannelInternals).secureChannelFacade;
}

function expectSecured(client: Client, mode: MessageSecurityModeEnum): void {
    expect(channelOf(client).getSecurityPolicy()).toBe(SECURITY_POLICY_BASIC256SHA256_URI);
    expect(channelOf(client).getSecurityMode()).toBe(mode);
}

async function expectIntegerReadable(client: Client): Promise<void> {
    const [result] = await client.read([integerNodeId]);
    expect(result?.statusCode).toBe(StatusCode.Good);
    expect(typeof (result?.value as Variant).value).toBe('number');
}

/** Whether the client can reach the endpoint: some RefServers also offer theirs over `opc.tcp`. */
export function isWebSocketEndpoint(endpoint: EndpointDescription): boolean {
    return /^(opc\.)?wss?:/.test(endpoint.endpointUrl ?? '');
}

/** Discovers the Basic256Sha256 endpoint for `mode` that is reachable over WebSocket. */
export async function discoverEndpoint(client: Client, mode: MessageSecurityModeEnum): Promise<EndpointDescription> {
    const endpoint = (await client.getEndpoints()).find((candidate) =>
        candidate.securityPolicyUri === SECURITY_POLICY_BASIC256SHA256_URI
        && candidate.securityMode === mode
        && isWebSocketEndpoint(candidate));
    if (!endpoint) throw new Error(`The server offers no Basic256Sha256 endpoint with mode ${mode}`);
    return endpoint;
}

/** Runs `check` with a client connected to the discovered Basic256Sha256 endpoint for `mode`. */
async function withSecuredClient(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    check: (client: Client) => Promise<void>,
): Promise<void> {
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect(await discoverEndpoint(client, mode));
        expectSecured(client, mode);
        await check(client);
    } finally {
        await client.disconnect();
    }
}

/** Connects to a discovered endpoint and reads a value. */
export async function verifySecuredRead(endpointUrl: string, mode: MessageSecurityModeEnum): Promise<void> {
    await withSecuredClient(endpointUrl, mode, expectIntegerReadable);
}

/** Writes and reads back an array that needs several chunks, each secured on its own (OPC 10000-6 §6.7.2). */
export async function verifySecuredChunks(endpointUrl: string, mode: MessageSecurityModeEnum): Promise<void> {
    await withSecuredClient(endpointUrl, mode, async (client) => {
        const readArray = async (): Promise<number[]> => {
            const [result] = await client.read([largeArrayNodeId]);
            expect(result?.statusCode).toBe(StatusCode.Good);
            return Array.from((result?.value as Variant).value as ArrayLike<number>);
        };
        const original = await readArray();
        expect(original).toHaveLength(20_000);

        const reversed = [...original].reverse();
        try {
            expect(await client.write(largeArrayNodeId, reversed.map(uaDouble))).toBe(StatusCode.Good);
            expect(await readArray()).toEqual(reversed);
        } finally {
            // Other tests expect the initial value.
            await client.write(largeArrayNodeId, original.map(uaDouble));
        }
    });
}

/** Renews the SecurityToken while a subscription is active and asserts that data keeps flowing (OPC 10000-4 §5.6.2). */
export async function verifyTokenRenewal(endpointUrl: string, mode: MessageSecurityModeEnum): Promise<void> {
    await withSecuredClient(endpointUrl, mode, async (client) => {
        const received = new Set<number>();
        await client.subscribe(
            [integerNodeId],
            (updates) => updates.forEach((update) => received.add(update.value as number)),
            { requestedPublishingInterval: 200 },
        );
        await vi.waitFor(() => expect(received.size).toBeGreaterThanOrEqual(2), 10_000);

        for (let renewal = 0; renewal < 2; renewal++) {
            await channelOf(client).renewSecurityToken();
            const receivedBefore = received.size;
            await expectIntegerReadable(client);
            await vi.waitFor(() => expect(received.size).toBeGreaterThanOrEqual(receivedBefore + 2), 10_000);
        }
    });
}

/** Drops the connection and asserts that the client recovers, secured as before. */
export async function verifySecuredReconnect(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    control: ControlCommand,
): Promise<void> {
    await withSecuredClient(endpointUrl, mode, async (client) => {
        const sessionId = client.getSession().getSessionId();
        await control('DropConnections');

        await expectIntegerReadable(client);

        expectSecured(client, mode);
        // The Session is activated again, not replaced. Servers must refuse that for anonymous users
        // of a channel that only signs (OPC 10000-4 §5.7.3), in which case the client creates a new one.
        if (mode === MessageSecurityModeEnum.SignAndEncrypt) {
            expect(client.getSession().getSessionId()).toBe(sessionId);
        }
    });
}

/** Without an explicit endpoint, a client that refuses SecurityPolicy None selects the most secure one. */
export async function verifyAutomaticEndpointSelection(endpointUrl: string): Promise<void> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.securityConfiguration = { allowSecurityPolicyNone: false };
    });
    try {
        await client.connect();
        expectSecured(client, MessageSecurityModeEnum.SignAndEncrypt);
        await expectIntegerReadable(client);
    } finally {
        await client.disconnect();
    }
}

/** A client must not open a channel to a server whose certificate it does not trust (OPC 10000-4 §6.1.3). */
export async function verifyUntrustedServerRejected(endpointUrl: string, control: ControlCommand): Promise<void> {
    const { store, dispose } = await createTemporaryCertificateStore();
    try {
        const client = await createClientFor(endpointUrl, (configuration) => {
            configuration.securityConfiguration = { certificateStore: store };
        });
        const endpoint = await discoverEndpoint(client, MessageSecurityModeEnum.SignAndEncrypt);
        const sessionsBefore = await control('SessionCount');

        await expect(client.connect(endpoint)).rejects.toBeInstanceOf(ServerCertificateRejectedError);

        expect(await control('SessionCount')).toBe(sessionsBefore);
    } finally {
        await dispose();
    }
}

/** Sends a password over a secured channel; the wrong one is rejected (OPC 10000-4 §7.40.4). */
export async function verifySecuredUserName(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    userName: string,
    password: string,
): Promise<void> {
    await withSecuredClient(endpointUrl, mode, async (client) => {
        await expect(client.impersonate(UserIdentity.newWithUserName(userName, `${password}-invalid`))).rejects.toThrow();
        await client.impersonate(UserIdentity.newWithUserName(userName, password));
        await expectIntegerReadable(client);
    });
}
