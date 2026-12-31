/**
 * What a server tells about itself in `Server/ServerDiagnostics` (OPC 10000-5 §6.3.3), and why operations
 * failed (`returnDiagnostics`, OPC 10000-4 §7.32). All RefServers collect diagnostics from the start.
 */

import {
    ExtensionObject, MessageSecurityModeEnum, NodeId, type ServerDiagnosticsSummaryDataType, type SessionDiagnosticsDataType,
    type SessionSecurityDiagnosticsDataType, StatusCode, type SubscriptionDiagnosticsDataType, type Variant,
} from 'opcjs-base';
import { type Client, SECURITY_POLICY_BASIC256SHA256_URI, UserIdentity } from 'opcjs-client';
import { expect, vi } from 'vitest';
import type { Credentials } from './permissions.js';
import { discoverEndpoint } from './securedChannels.js';
import { createClientFor } from './shared.js';

const ENABLED_FLAG = NodeId.newNumeric(0, 2294);
const SUMMARY = NodeId.newNumeric(0, 2275);
const CURRENT_SESSION_COUNT = NodeId.newNumeric(0, 2277);
const SUBSCRIPTIONS = NodeId.newNumeric(0, 2290);
const SESSIONS = NodeId.newNumeric(0, 3707);
const SECURITY_OF_SESSIONS = NodeId.newNumeric(0, 3708);
const INTEGER = NodeId.newString(2, 'Integer');
const UNKNOWN_NODE = NodeId.newString(2, 'DoesNotExist');
const ALL_DIAGNOSTICS = 0x3ff;

async function readValue(client: Client, nodeId: NodeId): Promise<unknown> {
    const [result] = await client.read([nodeId]);
    expect(result?.statusCode, nodeId.toString()).toBe(StatusCode.Good);
    return (result?.value as Variant).value;
}

async function readStructures<T>(client: Client, nodeId: NodeId): Promise<T[]> {
    return (await readValue(client, nodeId) as ExtensionObject[]).map(({ data }) => data as T);
}

/** Connects as an administrator on an encrypted channel, or anonymously without security. */
async function withClient(endpointUrl: string, administrator: Credentials | undefined, action: (client: Client) => Promise<void>): Promise<void> {
    const identity = administrator && UserIdentity.newWithUserName(administrator.userName, administrator.password);
    const client = await createClientFor(endpointUrl, undefined, identity);
    try {
        await client.connect(administrator && await discoverEndpoint(client, endpointUrl, {
            policyUri: SECURITY_POLICY_BASIC256SHA256_URI, mode: MessageSecurityModeEnum.SignAndEncrypt,
        }));
        await action(client);
    } finally {
        await client.disconnect();
    }
}

/**
 * The counters of the server follow what a client does.
 *
 * @param administrator - Needed for the servers of UA-.NETStandard, which hide all diagnostics from others
 */
export async function verifyServerDiagnostics(endpointUrl: string, administrator?: Credentials): Promise<void> {
    await withClient(endpointUrl, administrator, async (client) => {
        expect(await readValue(client, ENABLED_FLAG)).toBe(true);
        const received: unknown[] = [];
        const { subscriptionId } = await client.subscribe(
            [INTEGER], (updates) => received.push(...updates), { requestedPublishingInterval: 200 },
        );
        await vi.waitFor(() => expect(received.length).toBeGreaterThanOrEqual(2), { timeout: 5_000 });

        const summary = (await readValue(client, SUMMARY) as ExtensionObject).data as ServerDiagnosticsSummaryDataType;
        expect(summary.currentSessionCount).toBeGreaterThanOrEqual(1);
        expect(summary.cumulatedSessionCount).toBeGreaterThanOrEqual(summary.currentSessionCount);
        expect(summary.currentSubscriptionCount).toBeGreaterThanOrEqual(1);
        expect(await readValue(client, CURRENT_SESSION_COUNT)).toBeGreaterThanOrEqual(1);

        // Some servers only calculate these from time to time.
        await vi.waitFor(async () => {
            const subscriptions = await readStructures<SubscriptionDiagnosticsDataType>(client, SUBSCRIPTIONS);
            const subscription = subscriptions.find((candidate) => candidate.subscriptionId === subscriptionId);
            expect(subscription).toMatchObject({ publishingInterval: 200, publishingEnabled: true, monitoredItemCount: 1 });
            expect(subscription?.dataChangeNotificationsCount).toBeGreaterThanOrEqual(2);

            const sessions = await readStructures<SessionDiagnosticsDataType>(client, SESSIONS);
            const session = sessions.find(({ sessionId }) => sessionId.toString() === subscription?.sessionId.toString());
            expect(session).toMatchObject({ currentSubscriptionsCount: 1, currentMonitoredItemsCount: 1 });
            expect(session?.createSubscriptionCount).toMatchObject({ totalCount: 1, errorCount: 0 });
            expect(session?.readCount.totalCount).toBeGreaterThanOrEqual(1);
        }, { timeout: 10_000, interval: 250 });
    });
}

/** The session and its nodes are gone after the client has disconnected. */
export async function verifyDiagnosticsOfClosedSession(endpointUrl: string, administrator?: Credentials): Promise<void> {
    await withClient(endpointUrl, administrator, async (observer) => {
        const getSessionIds = async (): Promise<string[]> =>
            (await readStructures<SessionDiagnosticsDataType>(observer, SESSIONS)).map(({ sessionId }) => sessionId.toString());
        const before = await getSessionIds();
        let added: string[] = [];
        await withClient(endpointUrl, undefined, async () => {
            added = (await getSessionIds()).filter((sessionId) => !before.includes(sessionId));
            expect(added).toHaveLength(1);
        });
        expect(await getSessionIds()).not.toContain(added[0]);
    });
}

/** Only administrators on encrypted channels may see who is logged in. */
export async function verifySecurityDiagnostics(endpointUrl: string, administrator: Credentials): Promise<void> {
    await withClient(endpointUrl, undefined, async (anonymous) => {
        const [result] = await anonymous.read([SECURITY_OF_SESSIONS]);
        expect([StatusCode.BadUserAccessDenied, StatusCode.BadSecurityModeInsufficient]).toContain(result?.statusCode);
    });

    await withClient(endpointUrl, administrator, async (client) => {
        const sessions = await readStructures<SessionSecurityDiagnosticsDataType>(client, SECURITY_OF_SESSIONS);
        const own = sessions.find(({ clientUserIdOfSession }) => clientUserIdOfSession === administrator.userName);
        expect(own).toMatchObject({
            authenticationMechanism: expect.stringContaining('UserName') as unknown,
            securityMode: MessageSecurityModeEnum.SignAndEncrypt,
            securityPolicyUri: SECURITY_POLICY_BASIC256SHA256_URI,
        });
        expect(own?.clientCertificate?.length).toBeGreaterThan(0);
    });
}

/** The client gets the reason why an operation failed, but only if it asks for it. */
export async function verifyReturnDiagnostics(endpointUrl: string): Promise<void> {
    await withClient(endpointUrl, undefined, async (client) => {
        const [silent] = await client.read([UNKNOWN_NODE]);
        expect(silent).toMatchObject({ statusCode: StatusCode.BadNodeIdUnknown });
        expect(silent?.diagnostics).toBeUndefined();

        const [good, bad] = await client.read([INTEGER, UNKNOWN_NODE], { returnDiagnostics: ALL_DIAGNOSTICS });
        expect(good).toMatchObject({ statusCode: StatusCode.Good });
        expect(good?.diagnostics).toBeUndefined();
        expect(bad?.statusCode).toBe(StatusCode.BadNodeIdUnknown);
        expect(bad?.diagnostics?.localizedText).toEqual(expect.stringMatching(/\w+/));

        const call = await client.callMethod(UNKNOWN_NODE, UNKNOWN_NODE, [], { returnDiagnostics: ALL_DIAGNOSTICS });
        expect(call.statusCode).toBe(StatusCode.BadNodeIdUnknown);
        expect(call.diagnostics?.localizedText).toEqual(expect.stringMatching(/\w+/));
    });
}
