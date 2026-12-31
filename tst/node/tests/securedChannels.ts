/**
 * Assertions for channels with a SecurityPolicy, shared by the RefServer test files.
 *
 * Every helper opens its own client. The callers run them for every policy that the server supports,
 * with both MessageSecurityModes.
 */

import { expect, vi } from 'vitest';
import {
    type Client, SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI, SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
    SECURITY_POLICY_BASIC256SHA256_URI, SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI, SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
    SECURITY_POLICY_ECC_NISTP384_AESGCM_URI, SECURITY_POLICY_RSA_DH_AESGCM_URI, ServerCertificateRejectedError, UserIdentity,
} from 'opcjs-client';
import {
    type EndpointDescription, findSecurityPolicy, MessageSecurityModeEnum, NodeId, StatusCode, uaDouble, UserTokenTypeEnum,
    type Variant,
} from 'opcjs-base';
import { createTemporaryCertificateStore } from './platform.js';
import { type ControlCommand, createClientFor } from './shared.js';

/** SecurityPolicy and mode of a channel. */
export type ChannelSettings = { policyUri: string; mode: MessageSecurityModeEnum };

/** SecurityPolicies that encrypt with keys from an RSA certificate. */
export const rsaPolicies = [
    SECURITY_POLICY_BASIC256SHA256_URI,
    SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI,
    SECURITY_POLICY_AES256_SHA256_RSAPSS_URI,
];

/** SecurityPolicies with ephemeral keys that UA-.NETStandard 2.0 supports, too. */
export const interoperableAesGcmPolicies = [
    SECURITY_POLICY_RSA_DH_AESGCM_URI,
    SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
    SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
];

/** Every SecurityPolicy that opcjs supports, except None. */
export const allPolicies = [...rsaPolicies, ...interoperableAesGcmPolicies, SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI];

const { Sign, SignAndEncrypt } = MessageSecurityModeEnum;

export const basic256Sha256Encrypted: ChannelSettings = {
    policyUri: SECURITY_POLICY_BASIC256SHA256_URI,
    mode: SignAndEncrypt,
};

/** Combines the policies with both modes, as parameters for `describe.each`. */
export function securedChannels(policyUris: string[]): [string, ChannelSettings][] {
    return policyUris.flatMap((policyUri): [string, ChannelSettings][] => {
        const name = policyUri.slice(policyUri.indexOf('#') + 1);
        return [
            [`${name} with Sign`, { policyUri, mode: Sign }],
            [`${name} with SignAndEncrypt`, { policyUri, mode: SignAndEncrypt }],
        ];
    });
}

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

function expectSecured(client: Client, { policyUri, mode }: ChannelSettings): void {
    expect(channelOf(client).getSecurityPolicy()).toBe(policyUri);
    expect(channelOf(client).getSecurityMode()).toBe(mode);
}

async function expectIntegerReadable(client: Client): Promise<void> {
    const [result] = await client.read([integerNodeId]);
    expect(result?.statusCode).toBe(StatusCode.Good);
    expect(typeof (result?.value as Variant).value).toBe('number');
}

/** Whether the endpoint has the same transport as the URL: the RefServers offer theirs over WebSocket and `opc.tcp`. */
function hasTransportOf(endpoint: EndpointDescription, endpointUrl: string): boolean {
    const isTcp = (url: string): boolean => url.startsWith('opc.tcp:');
    return isTcp(endpoint.endpointUrl ?? '') === isTcp(endpointUrl);
}

/** Discovers the endpoint with these settings and the transport of the URL. */
export async function discoverEndpoint(client: Client, endpointUrl: string, { policyUri, mode }: ChannelSettings): Promise<EndpointDescription> {
    const endpoint = (await client.getEndpoints()).find((candidate) =>
        candidate.securityPolicyUri === policyUri
        && candidate.securityMode === mode
        && hasTransportOf(candidate, endpointUrl));
    if (!endpoint) throw new Error(`The server offers no endpoint with ${policyUri} and mode ${mode}`);
    return endpoint;
}

/** Runs `check` with a client connected to the discovered endpoint with these settings. */
async function withSecuredClient(
    endpointUrl: string,
    settings: ChannelSettings,
    check: (client: Client, endpoint: EndpointDescription) => Promise<void>,
): Promise<void> {
    const client = await createClientFor(endpointUrl);
    try {
        const endpoint = await discoverEndpoint(client, endpointUrl, settings);
        await client.connect(endpoint);
        expectSecured(client, settings);
        await check(client, endpoint);
    } finally {
        await client.disconnect();
    }
}

/** Connects to a discovered endpoint and reads a value. */
export async function verifySecuredRead(endpointUrl: string, settings: ChannelSettings): Promise<void> {
    await withSecuredClient(endpointUrl, settings, expectIntegerReadable);
}

/** Writes and reads back an array that needs several chunks, each secured on its own (OPC 10000-6 §6.7.2). */
export async function verifySecuredChunks(endpointUrl: string, settings: ChannelSettings): Promise<void> {
    await withSecuredClient(endpointUrl, settings, async (client) => {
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
export async function verifyTokenRenewal(endpointUrl: string, settings: ChannelSettings): Promise<void> {
    await withSecuredClient(endpointUrl, settings, async (client) => {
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
    settings: ChannelSettings,
    control: ControlCommand,
): Promise<void> {
    await withSecuredClient(endpointUrl, settings, async (client) => {
        const sessionId = client.getSession().getSessionId();
        await control('DropConnections');

        await expectIntegerReadable(client);

        expectSecured(client, settings);
        // The Session is activated again, not replaced. Servers must refuse that for anonymous users
        // of a channel that only signs (OPC 10000-4 §5.7.3), in which case the client creates a new one.
        if (settings.mode === SignAndEncrypt) {
            expect(client.getSession().getSessionId()).toBe(sessionId);
        }
    });
    // Nobody can close a Session that was replaced, as its channel is gone. Its expiry would disturb
    // later tests that count Sessions.
    await control('CloseSessions');
}

/**
 * Without an explicit endpoint, a client that refuses SecurityPolicy None selects the most secure one:
 * among those that encrypt and that it supports, the one with the highest level of the server.
 */
export async function verifyAutomaticEndpointSelection(endpointUrl: string): Promise<void> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.securityConfiguration = { allowSecurityPolicyNone: false };
    });
    try {
        const [best] = (await client.getEndpoints())
            .filter((endpoint) => hasTransportOf(endpoint, endpointUrl) && endpoint.securityMode === SignAndEncrypt
                && findSecurityPolicy(endpoint.securityPolicyUri))
            .sort((a, b) => b.securityLevel - a.securityLevel);

        await client.connect();

        expectSecured(client, { policyUri: best.securityPolicyUri!, mode: SignAndEncrypt });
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
        const endpoint = await discoverEndpoint(client, endpointUrl, basic256Sha256Encrypted);
        const sessionsBefore = await control('SessionCount');

        await expect(client.connect(endpoint)).rejects.toBeInstanceOf(ServerCertificateRejectedError);

        expect(await control('SessionCount')).toBe(sessionsBefore);
    } finally {
        await dispose();
    }
}

/**
 * Sends a password over a secured channel; the wrong one is rejected (OPC 10000-4 §7.40.4). The server
 * has to demand encryption with the SecurityPolicy of the channel. Several logins need several keys if
 * this policy uses ephemeral ones (OPC 10000-6 §6.8.2).
 */
export async function verifySecuredUserName(
    endpointUrl: string,
    settings: ChannelSettings,
    userName: string,
    password: string,
): Promise<void> {
    await withSecuredClient(endpointUrl, settings, async (client, endpoint) => {
        const tokenPolicies = endpoint.userIdentityTokens?.filter((policy) => policy.tokenType === UserTokenTypeEnum.UserName);
        expect(tokenPolicies?.map((policy) => policy.securityPolicyUri)).toEqual([settings.policyUri]);

        await expect(client.impersonate(UserIdentity.newWithUserName(userName, `${password}-invalid`))).rejects.toThrow();
        for (let login = 0; login < 2; login++) {
            await client.impersonate(UserIdentity.newWithUserName(userName, password));
            await expectIntegerReadable(client);
        }
    });
}
