/** Assertions for the Monitored Items Service Set (OPC 10000-4 §5.13), shared by the RefServer test files. */

import { expect, vi } from 'vitest';
import {
    type DataChangeNotification, type MonitoredItemNotification, MonitoringModeEnum, NodeId, StatusCode, StatusCodeGetFlagBits,
    TimestampsToReturnEnum,
} from 'opcjs-base';
import { type ItemToMonitor, type RawClient } from './rawClient.js';
import { createClientFor, withRawClient } from './shared.js';

const { Disabled, Sampling, Reporting } = MonitoringModeEnum;

/** The RefServers increment it every 200 ms. */
const integerNodeId = NodeId.newString(2, 'Integer');
/** Contains the current time, so it always changes. */
const serverStatusNodeId = NodeId.newNumeric(0, 2256);
const unknownNodeId = NodeId.newString(2, 'DoesNotExist');

const PUBLISHING_INTERVAL_MS = 1_000;

/** Creates a subscription with these items, and passes their IDs to the check. */
async function withItems(
    endpointUrl: string,
    items: ItemToMonitor[],
    check: (client: RawClient, subscriptionId: number, itemIds: number[]) => Promise<void>,
    timestampsToReturn?: TimestampsToReturnEnum,
): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription({
            requestedPublishingInterval: PUBLISHING_INTERVAL_MS,
            requestedMaxKeepAliveCount: 1,
            requestedLifetimeCount: 100,
        });
        const { results } = await client.createMonitoredItems(subscriptionId, items, timestampsToReturn);
        expect(results.map(({ statusCode }) => statusCode)).toEqual(items.map(() => StatusCode.Good));
        await check(client, subscriptionId, results.map(({ monitoredItemId }) => monitoredItemId));
        await client.deleteSubscriptions([subscriptionId]);
    });
}

/** Returns the notifications of the next message, which is a keep-alive if there are none. */
async function publish(client: RawClient): Promise<MonitoredItemNotification[]> {
    const { notificationMessage } = await client.publish();
    return (notificationMessage.notificationData ?? [])
        .flatMap(({ data }) => (data as DataChangeNotification).monitoredItems);
}

const isOverflow = ({ value }: MonitoredItemNotification): boolean => StatusCodeGetFlagBits(value.statusCode).Overflow;

/** Each invalid item gets its own error, and requests without items are refused (§5.13.2.3, §5.13.2.4). */
export async function verifyInvalidItems(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription();
        const { results } = await client.createMonitoredItems(subscriptionId, [
            { nodeId: unknownNodeId, clientHandle: 1 },
            { nodeId: integerNodeId, clientHandle: 2 },
            { nodeId: integerNodeId, clientHandle: 3, attributeId: 4711 },
        ]);
        expect(results.map(({ statusCode }) => statusCode))
            .toEqual([StatusCode.BadNodeIdUnknown, StatusCode.Good, StatusCode.BadAttributeIdInvalid]);

        const serviceResult = await client.createMonitoredItems(subscriptionId, [])
            .then(({ responseHeader }) => responseHeader.serviceResult, ({ statusCode }) => statusCode);
        expect(serviceResult).toBe(StatusCode.BadNothingToDo);
        await client.deleteSubscriptions([subscriptionId]);
    });
}

/** A full queue loses the values that the client has chosen, and marks the loss (§5.13.1.5). */
export async function verifyQueueOverflow(endpointUrl: string, discardOldest: boolean): Promise<void> {
    await withItems(endpointUrl, [{ nodeId: integerNodeId, clientHandle: 1, queueSize: 2, discardOldest }], async (client) => {
        await publish(client);
        // About five values since the last message.
        const notifications = await publish(client);

        expect(notifications).toHaveLength(2);
        expect(notifications.map(isOverflow)).toEqual([discardOldest, !discardOldest]);
        const [first, second] = notifications.map(({ value }) => Number(value.value?.value));
        if (discardOldest) {
            expect(second).toBe(first! + 1);
        } else {
            expect(second).toBeGreaterThan(first! + 1);
        }
    });
}

/** Sampled values are held back until the mode changes, and Disabled deletes them (§5.13.1.3, §5.13.4). */
export async function verifyMonitoringModes(endpointUrl: string): Promise<void> {
    const item = { nodeId: integerNodeId, clientHandle: 1, queueSize: 100, mode: Sampling };
    await withItems(endpointUrl, [item], async (client, subscriptionId, itemIds) => {
        const setMode = async (mode: MonitoringModeEnum): Promise<void> => {
            const { results } = await client.setMonitoringMode(subscriptionId, mode, itemIds);
            expect(results).toEqual([StatusCode.Good]);
        };
        expect(await publish(client)).toEqual([]);
        expect(await publish(client)).toEqual([]);

        await setMode(Reporting);
        const held = await publish(client);
        expect(held.length).toBeGreaterThan(5);

        await setMode(Sampling);
        await publish(client);
        await setMode(Disabled);
        await setMode(Reporting);
        // Only what has been sampled since then.
        expect((await publish(client)).length).toBeLessThan(8);
    });
}

/** A sampled item is only reported when the linked item is (§5.13.1.6, §5.13.5). */
export async function verifyTriggering(endpointUrl: string): Promise<void> {
    const items = [
        { nodeId: serverStatusNodeId, clientHandle: 1 },
        { nodeId: integerNodeId, clientHandle: 2, queueSize: 100, mode: Sampling },
    ];
    await withItems(endpointUrl, items, async (client, subscriptionId, [triggering, linked]) => {
        const getHandles = async (): Promise<number[]> => (await publish(client)).map(({ clientHandle }) => clientHandle);
        expect(await getHandles()).not.toContain(2);
        expect(await getHandles()).not.toContain(2);

        const { addResults } = await client.setTriggering(subscriptionId, triggering!, [linked!, 4711]);
        expect(addResults).toEqual([StatusCode.Good, StatusCode.BadMonitoredItemIdInvalid]);
        const handles = [...await getHandles(), ...await getHandles()];
        expect(handles).toContain(1);
        expect(handles).toContain(2);

        const { removeResults } = await client.setTriggering(subscriptionId, triggering!, [], [linked!]);
        expect(removeResults).toEqual([StatusCode.Good]);
        // What was released before may still be sent.
        await publish(client);
        expect(await getHandles()).not.toContain(2);
    });
}

/** Values only have the timestamps that the client has requested (§7.39). */
export async function verifyItemTimestamps(endpointUrl: string): Promise<void> {
    for (const timestampsToReturn of [TimestampsToReturnEnum.Server, TimestampsToReturnEnum.Neither]) {
        await withItems(endpointUrl, [{ nodeId: integerNodeId, clientHandle: 1 }], async (client) => {
            const [notification] = await publish(client);
            expect(notification?.value.sourceTimestamp).toBeUndefined();
            expect(notification?.value.serverTimestamp !== undefined).toBe(timestampsToReturn === TimestampsToReturnEnum.Server);
        }, timestampsToReturn);
    }
}

/** `subscribe()` tells which nodes the server does not monitor, and reports the others. */
export async function verifyFailedItems(endpointUrl: string): Promise<void> {
    const client = await createClientFor(endpointUrl);
    await client.connect();
    try {
        const received: { id: NodeId; statusCode: StatusCode }[] = [];
        const { failedItems } = await client.subscribe([unknownNodeId, integerNodeId], (data) => received.push(...data), {
            requestedPublishingInterval: 100,
        });
        expect(failedItems).toEqual([{ id: unknownNodeId, statusCode: StatusCode.BadNodeIdUnknown }]);
        await vi.waitFor(() => expect(received.length).toBeGreaterThan(0), { timeout: 5_000 });
        expect(received[0]).toMatchObject({ id: integerNodeId, statusCode: StatusCode.Good });
    } finally {
        await client.disconnect();
    }
}
