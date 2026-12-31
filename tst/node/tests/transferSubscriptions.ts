/** Assertions for subscriptions that continue in another session (OPC 10000-4 §5.14.7 and §6.7), shared by the RefServer test files. */

import { expect, vi } from 'vitest';
import type { RecoveryFailure } from 'opcjs-client';
import { NodeId, StatusCode } from 'opcjs-base';
import { basic256Sha256Encrypted, discoverEndpoint } from './securedChannels.js';
import { type ControlCommand, createClientFor, serviceResultOf, withRawClient } from './shared.js';

/** The RefServers increment it every 200 ms. */
const integerNodeId = NodeId.newString(2, 'Integer');

/** Each subscription gets its own result. Anonymous users can only be told apart on secured channels (§5.14.7.1). */
export async function verifyTransferRefused(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (owner) => {
        const foreignId = await owner.createSubscription();
        const deletedId = await owner.createSubscription();
        await owner.deleteSubscriptions([deletedId]);
        await withRawClient(endpointUrl, async (client) => {
            const ownId = await client.createSubscription();

            const { results } = await client.transferSubscriptions([deletedId, ownId, foreignId]);

            expect(results.map((result) => result?.statusCode))
                .toEqual([StatusCode.BadSubscriptionIdInvalid, StatusCode.BadNothingToDo, StatusCode.BadUserAccessDenied]);
            expect(await serviceResultOf(client.transferSubscriptions([]))).toBe(StatusCode.BadNothingToDo);
        });
        // Still belongs to its session.
        expect((await owner.deleteSubscriptions([foreignId])).results).toEqual([StatusCode.Good]);
    });
}

/**
 * A client whose session has expired takes its subscription over to a new one, without losing or
 * repeating a value.
 *
 * @param isConnectionLost - Whether the client has to connect again, too.
 */
export async function verifySubscriptionTransferred(
    endpointUrl: string,
    control: ControlCommand,
    { isConnectionLost }: { isConnectionLost: boolean },
): Promise<void> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.minReconnectDelayMs = 50;
    });
    const failures: RecoveryFailure[] = [];
    client.onRecoveryFailed = (failure) => failures.push(failure);
    try {
        await client.connect(await discoverEndpoint(client, endpointUrl, basic256Sha256Encrypted));
        const sessionId = client.getSession().getSessionId();
        const values: number[] = [];
        const subscription = await client.subscribe(
            [integerNodeId],
            (updates) => updates.forEach(({ value }) => values.push(value as number)),
            { requestedPublishingInterval: 100, samplingInterval: 50, queueSize: 100 },
        );
        await vi.waitFor(() => expect(values.length).toBeGreaterThan(2), { timeout: 5_000 });

        await control('ExpireSessions');
        if (isConnectionLost) await control('DropConnections');

        await vi.waitFor(() => expect(client.getSession().getSessionId()).not.toBe(sessionId), { timeout: 5_000 });
        const countBefore = values.length;
        await vi.waitFor(() => expect(values.length).toBeGreaterThan(countBefore + 5), { timeout: 10_000 });
        expect(values).toEqual(values.map((_, index) => values[0]! + index));
        expect(failures).toEqual([]);
        // Only possible for the session that the subscription belongs to.
        await subscription.delete();
    } finally {
        await client.disconnect({ force: true });
        await control('CloseSessions');
    }
}
