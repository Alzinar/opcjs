import { expect, vi } from 'vitest';
import { Client, ConfigurationClient, UserIdentity, type ValueSubscriptionCallback } from 'opcjs-client';
import { BuiltInType, CERTIFICATE_KEY_TYPES, createDefaultCertificateStore, DataChangeNotification, type DataValue, ExpandedNodeId, ExtensionObject, LocalizedText, NodeId, type QualifiedName, type ServerStatusDataType, StatusCode, TimestampsToReturnEnum, Variant, uaDouble, uaInt32, uaInt64 } from 'opcjs-base';
import { certificateStoreOptions, type ServerState } from './platform.js';
import {
    ADD_METHOD, ECHO_BYTE_STRING_METHOD, ECHO_LOCALIZED_TEXT_ARRAY_METHOD, ECHO_LOCALIZED_TEXT_METHOD,
    HASH_STRING_TO_MD5_METHOD, HEX_TO_BYTES_METHOD, MD5_HASH_TO_HEX_METHOD, METHODS_OBJECT,
    SUM_DOUBLE_ARRAY_METHOD, type AddressSpaceOptions, verifyCommonAddressSpace,
} from './commonAddressSpace.js';
import { RawClient } from './rawClient.js';

export async function createClientFor(
    endpoint: string,
    configure?: (configuration: ConfigurationClient) => void,
    identity = UserIdentity.newAnonymous(),
): Promise<Client> {
    const configuration = ConfigurationClient.getSimple('RefClient', 'opcjs');
    configure?.(configuration);
    // Reference servers use self-signed certificates; trust them on first use rather
    // than requiring them to be pre-installed in the trust list.
    const certificateStore = await createDefaultCertificateStore({ ...certificateStoreOptions, unknownCertificatePolicy: 'trust' });

    // Supplying our own certificateStore opts out of Client's automatic own-certificate
    // generation (it assumes a caller-supplied store is already provisioned), so replicate
    // that step here to keep the previous behaviour, just pointed at the shared tmp dir.
    for (const keyType of CERTIFICATE_KEY_TYPES) {
        if (!(await certificateStore.getOwn(keyType))) {
            await certificateStore.generateOwn({
                applicationUri: configuration.applicationUri,
                commonName: configuration.applicationName,
            }, keyType);
        }
    }

    configuration.securityConfiguration = { certificateStore, ...configuration.securityConfiguration };
    return new Client(endpoint, configuration, identity);
}

/** Connects `client`, reads `nodeId`'s Integer variable, and asserts the result. */
export async function verifyReadInteger(client: Client): Promise<void> {
    try {
        await client.connect();

        const integerNodeId = NodeId.newString(2, 'Integer');
        const value = await readInteger(client, integerNodeId);

        expect(typeof value).toBe('number');
    } finally {
        await client.disconnect();
    }
}

/** Verifies rejected credentials leave the current identity intact and valid impersonation survives reconnect. */
export async function verifyImpersonate(client: Client, userName: string, password: string): Promise<void> {
    const integerNodeId = NodeId.newString(2, 'Integer');
    try {
        await client.connect();
        let rejectedIdentity: unknown;
        try {
            await client.impersonate(UserIdentity.newWithUserName(userName, `${password}-invalid`));
        } catch (error) {
            rejectedIdentity = error;
        }
        expect(rejectedIdentity).toBeInstanceOf(Error);
        const serviceResult = Number(
            /"serviceResult":(\d+)/.exec((rejectedIdentity as Error).message)?.[1],
        );
        expect([StatusCode.BadIdentityTokenRejected, StatusCode.BadUserAccessDenied]).toContain(serviceResult);

        let results = await client.read([integerNodeId]);
        expect(results[0]?.statusCode).toBe(StatusCode.Good);

        await client.impersonate(UserIdentity.newWithUserName(userName, password));
        results = await client.read([integerNodeId]);
        expect(results[0]?.statusCode).toBe(StatusCode.Good);

        await client.disconnect();
        await client.connect();
        results = await client.read([integerNodeId]);
        expect(results[0]?.statusCode).toBe(StatusCode.Good);
    } finally {
        await client.disconnect();
    }
}

/** Reads the Value attribute of `nodeId` from `client` and returns it. */
async function readInteger(client: Client, nodeId: NodeId): Promise<number> {
    const results = await client.read([nodeId]);
    const result = results[0];

    if (result?.statusCode !== StatusCode.Good) {
        throw new Error(`Read of Integer failed with statusCode ${result?.statusCode}`);
    }

    // The Value attribute is delivered as a Variant; unwrap its inner value.
    return (result.value as Variant).value as number;
}

/**
 * Connects `client`, writes an Int64 array to the writable `Int64Array` variable and reads it
 * back, asserting the values (including ones beyond Number.MAX_SAFE_INTEGER) round-trip exactly.
 */
export async function verifyReadWriteInt64Array(client: Client): Promise<void> {
    const values = [0n, -1n, 9007199254740993n, 9223372036854775807n, -9223372036854775808n];

    try {
        await client.connect();

        const nodeId = NodeId.newString(2, 'Int64Array');
        const writeStatus = await client.write(nodeId, values.map(uaInt64));
        expect(writeStatus).toBe(StatusCode.Good);

        const results = await client.read([nodeId]);
        expect(results[0]?.statusCode).toBe(StatusCode.Good);
        expect(((results[0]?.value as Variant).value as bigint[])).toEqual(values);
    } finally {
        await client.disconnect();
    }
}

/**
 * Connects `client`, subscribes to the Integer variable (which every RefServer
 * increments on its own every 200 ms), and asserts that at least two distinct
 * values are delivered to the subscription callback.
 */
export async function verifySubscribeChangingNumber(client: Client): Promise<void> {
    try {
        await client.connect();

        const integerNodeId = NodeId.newString(2, 'Integer');
        const received: number[] = [];

        await new Promise<void>((resolve, reject) => {
            void client.subscribe(
                [integerNodeId],
                (updates) => {
                    for (const update of updates) {
                        received.push(update.value as number);
                    }
                    if (new Set(received).size >= 2) {
                        resolve();
                    }
                },
                { requestedPublishingInterval: 200 },
            ).catch(reject);
        });

        expect(new Set(received).size).toBeGreaterThanOrEqual(2);
    } finally {
        await client.disconnect();
    }
}

/**
 * Discovery Client Configure Endpoint conformance unit (OPC UA Part 4, §5.4.3):
 * asserts `client.getEndpoints()` returns a well-formed, non-empty
 * `EndpointDescription[]` that includes the endpoint `client` is connected to.
 */
export async function verifyGetEndpoints(client: Client, endpointUrl: string): Promise<void> {
    const endpoints = await client.getEndpoints();

    expect(endpoints.length).toBeGreaterThan(0);
    for (const endpoint of endpoints) {
        expect(typeof endpoint.endpointUrl).toBe('string');
        expect(endpoint.endpointUrl).toBeTruthy();
        expect(typeof endpoint.securityPolicyUri).toBe('string');
        expect(endpoint.server?.applicationUri).toBeTruthy();
    }
    // RefServers advertise opc.tcp:// / opc.wss:// endpointUrls that differ from the
    // wss:// scheme opcjs-client dials, so match on host/port/path instead of the full URL.
    const { port } = new URL(endpointUrl.replace(/^wss:/, 'https:'));
    expect(endpoints.some((e) => e.endpointUrl?.includes(`:${port}`) && e.endpointUrl?.includes('/RefServer'))).toBe(true);
}

/**
 * Session Client Detect Shutdown conformance unit (OPC UA Part 5, §12.6; Part 4, §5.13.5),
 * shared across both RefServers: connects `client`, triggers a shutdown announcement via
 * `setServerState` (each RefServer exposes its own test-only, non-OPC-UA control channel — see
 * the per-server test files), and asserts the real client, over the wire, fires
 * `onServerShutdown` and can read again once reconnected.
 */
export async function verifyDetectShutdown(
    client: Client,
    setServerState: (state: ServerState, estimatedReturnTime?: number) => Promise<void>,
): Promise<void> {
    const shutdownDetected = new Promise<void>((resolve) => {
        client.onServerShutdown = () => resolve();
    });

    try {
        await client.connect();

        const integerNodeId = NodeId.newString(2, 'Integer');
        const beforeShutdown = await client.read([integerNodeId]);
        expect(beforeShutdown[0]?.statusCode).toBe(StatusCode.Good);

        // Announce a shutdown that "returns" 500 ms from now.
        await setServerState('Shutdown', Date.now() + 500);

        await shutdownDetected;

        // Give the reconnect time to complete, then confirm the session is usable again
        // over the re-established channel.
        await new Promise((resolve) => setTimeout(resolve, 1_500));
        const afterReconnect = await client.read([integerNodeId]);
        expect(afterReconnect[0]?.statusCode).toBe(StatusCode.Good);
    } finally {
        await setServerState('Running').catch(() => { /* best-effort cleanup */ });
        await client.disconnect();
    }
}
/**
 * After a shutdown announcement, the client reconnects on its own: at the `Server/EstimatedReturnTime`, or
 * after `shutdownReconnectDelayMs` if the server knows no estimate (OPC 10000-5 §6.3.1 and §9.4).
 */
export async function verifyReconnectAfterShutdown(
    endpointUrl: string,
    setServerState: (state: ServerState, estimatedReturnTime?: number) => Promise<void>,
    { hasEstimate }: { hasEstimate: boolean },
): Promise<void> {
    const delayMs = 1_500;
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.keepAliveIntervalMs = 200;
        // Must not matter if there is an estimate.
        configuration.shutdownReconnectDelayMs = hasEstimate ? 1_000_000 : delayMs;
    });
    const onServerShutdown = vi.fn();
    const onRecoveryFailed = vi.fn();
    Object.assign(client, { onServerShutdown, onRecoveryFailed });
    try {
        await client.connect();
        const session = client.getSession();
        const start = Date.now();
        await setServerState('Shutdown', hasEstimate ? start + delayMs : undefined);
        await vi.waitFor(() => expect(onServerShutdown).toHaveBeenCalledOnce(), { timeout: 5_000 });

        // Activating the session on another channel creates another object.
        await vi.waitFor(() => expect(client.getSession()).not.toBe(session), { timeout: 5_000 });

        expect(Date.now() - start).toBeGreaterThanOrEqual(delayMs - 50);
        expect(onRecoveryFailed).not.toHaveBeenCalled();
    } finally {
        await setServerState('Running');
        await client.disconnect();
    }
}

/** Sends one line of the RefServers' control protocol (see "Control channel" in ref/README.md). */
export type ControlCommand = (line: string) => Promise<string>;

/**
 * Smoke-tests the control commands every RefServer implements (SessionCount, AddNamespace,
 * CloseSessions) against a live session, so later tests can rely on them (DropConnections is
 * covered by {@link verifyDropConnections}).
 */
export async function verifyControlChannel(client: Client, control: ControlCommand): Promise<void> {
    const sessionCount = async (): Promise<number> => Number(await control('SessionCount'));
    const sessionsBefore = await sessionCount();
    try {
        await client.connect();
        expect(await sessionCount()).toBe(sessionsBefore + 1);

        const namespaceUri = `urn:opcjs:ref:control:${Date.now()}`;
        const namespaceIndex = Number(await control(`AddNamespace ${namespaceUri}`));
        const namespaceArray = await client.read([NodeId.newNumeric(0, 2255)]);
        expect(((namespaceArray[0]?.value as Variant).value as string[])[namespaceIndex]).toBe(namespaceUri);

        await control('CloseSessions');
        expect(await sessionCount()).toBe(0);
    } finally {
        await client.disconnect();
    }
}

/** Connects `client` and asserts the server exposes the common address space (see commonAddressSpace.ts). */
export async function verifyCommonAddressSpaceOf(client: Client, options: AddressSpaceOptions): Promise<void> {
    try {
        await client.connect();
        await verifyCommonAddressSpace(client, options);
    } finally {
        await client.disconnect();
    }
}

/**
 * Asserts `SetMaxSessions` makes the server reject a session beyond the limit (a ServiceFault
 * with `BadTooManySessions`); the default limit is restored afterwards.
 */
export async function verifySessionLimit(createClient: () => Promise<Client>, control: ControlCommand): Promise<void> {
    const first = await createClient();
    const second = await createClient();

    try {
        await first.connect();
        await control(`SetMaxSessions ${await control('SessionCount')}`);
        await expect(second.connect()).rejects.toThrow();
    } finally {
        await control('SetMaxSessions 100');
        await first.disconnect();
        await second.disconnect().catch(() => { /* never connected */ });
    }
}

/**
 * Asserts `SetMaxSessionTimeout` shortens the revised session timeout: the opcjs client requests a
 * 60 s timeout, so an idle session only disappears quickly if the server revised it down.
 */
export async function verifySessionTimeout(client: Client, control: ControlCommand): Promise<void> {
    const sessionsBefore = Number(await control('SessionCount'));

    await control('SetMaxSessionTimeout 2000');
    try {
        await client.connect();
        expect(Number(await control('SessionCount'))).toBe(sessionsBefore + 1);

        await vi.waitFor(async () => {
            expect(Number(await control('SessionCount'))).toBe(sessionsBefore);
        }, { timeout: 25_000, interval: 500 });
    } finally {
        await control('SetMaxSessionTimeout 3600000');
        await client.disconnect().catch(() => { /* session already expired */ });
    }
}

/**
 * Asserts the `DropConnections` control command abruptly closes an open SecureChannel.
 * Uses a bare WebSocket (HEL/ACK + OpenSecureChannel handshake only) instead of an opcjs `Client`:
 * the client currently surfaces unhandled rejections when its channel is dropped underneath it.
 */
export async function verifyDropConnections(endpointUrl: string, control: ControlCommand): Promise<void> {
    const socket = new WebSocket(endpointUrl.replace(/^opc\./, ''), 'opcua+uacp');
    socket.binaryType = 'arraybuffer';

    const messages: string[] = [];
    let notify: (() => void) | undefined;
    const nextMessageType = async (): Promise<string> => {
        while (messages.length === 0) {
            await new Promise<void>((resolve) => { notify = resolve; });
        }
        return messages.shift()!;
    };
    const opened = new Promise<void>((resolve, reject) => {
        socket.onopen = () => resolve();
        socket.onerror = () => reject(new Error(`could not open a WebSocket to ${endpointUrl}`));
    });
    socket.onmessage = (event) => {
        messages.push(new TextDecoder().decode(new Uint8Array(event.data as ArrayBuffer, 0, 3)));
        notify?.();
    };
    await opened;

    socket.send(buildHelloMessage(endpointUrl));
    expect(await nextMessageType()).toBe('ACK');
    socket.send(buildOpenSecureChannelMessage());
    expect(await nextMessageType()).toBe('OPN');

    const closed = new Promise<void>((resolve) => { socket.onclose = () => resolve(); });
    await control('DropConnections');
    await closed;
}

/** OPC UA Part 6, §7.1.2.3: the HEL message that opens a UA-TCP connection. */
function buildHelloMessage(endpointUrl: string): Uint8Array {
    const url = new TextEncoder().encode(endpointUrl);
    const message = new Uint8Array(32 + url.length);
    const view = new DataView(message.buffer);
    message.set(new TextEncoder().encode('HELF'), 0);
    view.setUint32(4, message.length, true);
    view.setUint32(8, 0, true); // ProtocolVersion
    view.setUint32(12, 65536, true); // ReceiveBufferSize
    view.setUint32(16, 65536, true); // SendBufferSize
    view.setUint32(20, 0, true); // MaxMessageSize (no limit)
    view.setUint32(24, 0, true); // MaxChunkCount (no limit)
    view.setInt32(28, url.length, true);
    message.set(url, 32);
    return message;
}

/** OPC UA Part 6, §6.7.4: an OpenSecureChannel(Issue) request using SecurityPolicy None. */
function buildOpenSecureChannelMessage(): Uint8Array {
    const policyUri = new TextEncoder().encode('http://opcfoundation.org/UA/SecurityPolicy#None');
    const message = new Uint8Array(256);
    const view = new DataView(message.buffer);
    let offset = 0;
    const u32 = (value: number) => { view.setUint32(offset, value, true); offset += 4; };
    const i32 = (value: number) => { view.setInt32(offset, value, true); offset += 4; };
    const bytes = (value: number[]) => { message.set(value, offset); offset += value.length; };

    bytes([...new TextEncoder().encode('OPNF')]);
    u32(0); // MessageSize, patched below
    u32(0); // SecureChannelId
    i32(policyUri.length); // Asymmetric security header: SecurityPolicyUri
    message.set(policyUri, offset); offset += policyUri.length;
    i32(-1); // SenderCertificate (null)
    i32(-1); // ReceiverCertificateThumbprint (null)
    u32(1); // SequenceNumber
    u32(1); // RequestId
    bytes([0x01, 0x00, 446 & 0xff, 446 >> 8]); // OpenSecureChannelRequest_Encoding_DefaultBinary
    bytes([0x00, 0x00]); // RequestHeader.AuthenticationToken (null)
    offset += 8; // Timestamp
    u32(1); // RequestHandle
    u32(0); // ReturnDiagnostics
    i32(-1); // AuditEntryId (null)
    u32(0); // TimeoutHint
    bytes([0x00, 0x00, 0x00]); // AdditionalHeader (null ExtensionObject)
    u32(0); // ClientProtocolVersion
    u32(0); // RequestType: Issue
    u32(1); // SecurityMode: None
    i32(-1); // ClientNonce (null)
    u32(3_600_000); // RequestedLifetime
    view.setUint32(4, offset, true);
    return message.subarray(0, offset);
}


/** Connects `client` and asserts browsing the Root folder, a recursive browse and a leaf variable work. */
export async function verifyBrowse(client: Client): Promise<void> {
    try {
        await client.connect();

        // Root (i=84) has Objects (i=85), Types (i=86) and Views (i=87).
        const rootChildren = await client.browse(NodeId.newNumeric(0, 84));
        expect(rootChildren.length).toBeGreaterThanOrEqual(3);
        const displayNames = rootChildren.map(r => r.displayName.text);
        expect(displayNames).toContain('Objects');
        expect(displayNames).toContain('Types');
        expect(displayNames).toContain('Views');

        // A recursive browse returns many more nodes than the direct children.
        const recursive = await client.browse(NodeId.newNumeric(0, 86), true);
        expect(recursive.length).toBeGreaterThan(10);

        // A variable may have children (e.g. properties) but browsing it must not fail.
        const leaf = await client.browse(NodeId.newString(2, 'Scalar_Double'));
        expect(Array.isArray(leaf)).toBe(true);
    } finally {
        await client.disconnect();
    }
}

/** MD5("hello") */
const HELLO_MD5_BYTES = new Uint8Array([93, 65, 64, 42, 188, 75, 42, 118, 185, 113, 157, 145, 16, 23, 197, 146]);
const HELLO_MD5_HEX = '5d41402abc4b2a76b9719d911017c592';

/** Calls `Methods.Add` with two Int32 arguments. */
export async function verifyCallAdd(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(METHODS_OBJECT, ADD_METHOD, [uaInt32(1), uaInt32(2)]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBe(3);
    } finally {
        await client.disconnect();
    }
}

/** Calls `HashStringToMd5("hello")` and expects the MD5 digest as ByteString. */
export async function verifyHashStringToMd5(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(METHODS_OBJECT, HASH_STRING_TO_MD5_METHOD, ['hello']);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBeInstanceOf(Uint8Array);
        expect(result.values[0]).toEqual(HELLO_MD5_BYTES);
    } finally {
        await client.disconnect();
    }
}

/** Calls `Md5HashToHex` and expects a lowercase hex string. */
export async function verifyMd5HashToHex(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(METHODS_OBJECT, MD5_HASH_TO_HEX_METHOD, [HELLO_MD5_BYTES]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBe(HELLO_MD5_HEX);
    } finally {
        await client.disconnect();
    }
}

/** Calls `HexToBytes` and expects the decoded ByteString. */
export async function verifyHexToBytes(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(METHODS_OBJECT, HEX_TO_BYTES_METHOD, [HELLO_MD5_HEX]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBeInstanceOf(Uint8Array);
        expect(result.values[0]).toEqual(HELLO_MD5_BYTES);
    } finally {
        await client.disconnect();
    }
}

/** Chains HashStringToMd5, Md5HashToHex and HexToBytes and expects the original digest back. */
export async function verifyHashRoundTrip(client: Client): Promise<void> {
    try {
        await client.connect();

        const hashResult = await client.callMethod(METHODS_OBJECT, HASH_STRING_TO_MD5_METHOD, ['hello']);
        expect(hashResult.statusCode).toBe(StatusCode.Good);
        const md5Bytes = hashResult.values[0] as Uint8Array;

        const hexResult = await client.callMethod(METHODS_OBJECT, MD5_HASH_TO_HEX_METHOD, [md5Bytes]);
        expect(hexResult.statusCode).toBe(StatusCode.Good);
        const hexString = hexResult.values[0] as string;
        expect(hexString).toBe(HELLO_MD5_HEX);

        const backResult = await client.callMethod(METHODS_OBJECT, HEX_TO_BYTES_METHOD, [hexString]);
        expect(backResult.statusCode).toBe(StatusCode.Good);
        expect(backResult.values[0]).toEqual(md5Bytes);
    } finally {
        await client.disconnect();
    }
}

/**
 * Echoes a 70 000-byte ByteString. A payload this size forces the secure channel to split the
 * message into multiple MSG chunks, covering chunking on the write path and reassembly on the read path.
 */
export async function verifyEchoLargeByteString(client: Client): Promise<void> {
    const size = 70_000;
    try {
        await client.connect();

        const payload = new Uint8Array(size);
        for (let i = 0; i < size; i++) {
            payload[i] = i & 0xff;
        }

        const result = await client.callMethod(METHODS_OBJECT, ECHO_BYTE_STRING_METHOD, [payload]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBeInstanceOf(Uint8Array);
        expect((result.values[0] as Uint8Array).byteLength).toBe(size);
        expect(result.values[0]).toEqual(payload);
    } finally {
        await client.disconnect();
    }
}

/** Echoes a LocalizedText including its locale. */
export async function verifyEchoLocalizedText(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(
            METHODS_OBJECT, ECHO_LOCALIZED_TEXT_METHOD, [new LocalizedText('en-US', 'Hello World')]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBeInstanceOf(LocalizedText);
        const output = result.values[0] as LocalizedText;
        expect(output.locale).toBe('en-US');
        expect(output.text).toBe('Hello World');
    } finally {
        await client.disconnect();
    }
}

/** Sums a Double array passed as a single array argument. */
export async function verifySumDoubleArray(client: Client): Promise<void> {
    try {
        await client.connect();

        const result = await client.callMethod(
            METHODS_OBJECT, SUM_DOUBLE_ARRAY_METHOD, [[uaDouble(1.5), uaDouble(2.5), uaDouble(3.0)]]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        expect(result.values[0]).toBeCloseTo(7.0);
    } finally {
        await client.disconnect();
    }
}

/** Echoes a LocalizedText array. */
export async function verifyEchoLocalizedTextArray(client: Client): Promise<void> {
    try {
        await client.connect();

        const inputs = [new LocalizedText('en-US', 'Hello'), new LocalizedText('de-DE', 'Hallo')];
        const result = await client.callMethod(METHODS_OBJECT, ECHO_LOCALIZED_TEXT_ARRAY_METHOD, [inputs]);

        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.values.length).toBe(1);
        const output = result.values[0] as LocalizedText[];
        expect(output).toHaveLength(2);
        expect(output[0].locale).toBe('en-US');
        expect(output[0].text).toBe('Hello');
        expect(output[1].locale).toBe('de-DE');
        expect(output[1].text).toBe('Hallo');
    } finally {
        await client.disconnect();
    }
}

export const SERVER_OBJECT_NOTIFIER = NodeId.newNumeric(0, 2253);
const REFRESH_START_TYPE_ID = 2787;
const REFRESH_END_TYPE_ID = 2788;
const EVENT_TIMEOUT_MS = 10_000;

type EventNotification = { id: NodeId; eventFields: Variant[] };

function eventTypeIdentifier(event: EventNotification): unknown {
    const typeId = event.eventFields[1]?.value;
    return typeId instanceof NodeId && typeId.namespace === 0 ? typeId.identifier : undefined;
}

/** Collects events until a RefreshStart..RefreshEnd sequence arrived; resolves with what was received on timeout. */
export function waitForRefreshEvents(): { callback: (batch: EventNotification[]) => void; result: Promise<EventNotification[]> } {
    const events: EventNotification[] = [];
    let resolveEvents: (events: EventNotification[]) => void = () => undefined;
    const result = new Promise<EventNotification[]>((resolve) => {
        resolveEvents = resolve;
    });

    const timeout = setTimeout(() => resolveEvents([]), EVENT_TIMEOUT_MS);
    const callback = (batch: EventNotification[]): void => {
        events.push(...batch);
        const typeIds = events.map(eventTypeIdentifier);
        const startIndex = typeIds.indexOf(REFRESH_START_TYPE_ID);
        const endIndex = typeIds.indexOf(REFRESH_END_TYPE_ID);
        if (startIndex >= 0 && endIndex > startIndex) {
            clearTimeout(timeout);
            resolveEvents(events.slice(startIndex, endIndex + 1));
        }
    };

    return { callback, result };
}

/** Subscribes to events on the Server object, requests a ConditionRefresh and asserts the ordered refresh events and default fields. */
export async function verifyConditionRefreshEvents(client: Client): Promise<void> {
    try {
        await client.connect();

        const received = waitForRefreshEvents();
        const subscription = await client.subscribeEvent([SERVER_OBJECT_NOTIFIER], received.callback, {
            requestedPublishingInterval: 100,
        });

        try {
            expect(subscription.subscriptionId).toEqual(expect.any(Number));
            expect(subscription.subscriptionId).toBeGreaterThan(0);

            await subscription.conditionRefresh();
            const events = await received.result;

            expect(events.length, 'condition refresh did not complete within the event timeout').toBeGreaterThan(0);
            const refreshEvents = events.filter((event) =>
                [REFRESH_START_TYPE_ID, REFRESH_END_TYPE_ID].includes(eventTypeIdentifier(event) as number));
            expect(refreshEvents.map(eventTypeIdentifier)).toEqual([REFRESH_START_TYPE_ID, REFRESH_END_TYPE_ID]);

            for (const event of events) {
                expect(event.id).toEqual(SERVER_OBJECT_NOTIFIER);
                expect(event.eventFields).toHaveLength(8);
                expect(event.eventFields.every((field) => field instanceof Variant)).toBe(true);
                expect(event.eventFields.map((field) => field.type)).toEqual([15, 17, 17, 12, 13, 13, 21, 5]);
                expect(event.eventFields[0].value).toBeInstanceOf(Uint8Array);
                expect(event.eventFields[2].value).toBeInstanceOf(NodeId);
                expect(event.eventFields[3].value).toEqual(expect.stringMatching(/.+/));
                expect(event.eventFields[4].value).toBeInstanceOf(Date);
                expect(event.eventFields[5].value).toBeInstanceOf(Date);
                expect(event.eventFields[6].value).toHaveProperty('text', expect.any(String));
                expect(event.eventFields[7].value).toEqual(expect.any(Number));
            }
        } finally {
            await subscription.delete();
        }
    } finally {
        await client.disconnect();
    }
}

const INTEGER = NodeId.newString(2, 'Integer');
const UNKNOWN_NODE = NodeId.newString(2, 'DoesNotExist');
const SERVER_ARRAY = NodeId.newNumeric(0, 2254);
const NAMESPACE_ARRAY = NodeId.newNumeric(0, 2255);
const CURRENT_TIME = NodeId.newNumeric(0, 2258);
const SECONDS_TILL_SHUTDOWN = NodeId.newNumeric(0, 2992);
const ESTIMATED_RETURN_TIME = NodeId.newNumeric(0, 12885);

/** Runs `action` with a connected {@link RawClient} and disconnects it afterwards. */
export async function withRawClient(endpointUrl: string, action: (client: RawClient) => Promise<void>): Promise<void> {
    const client = new RawClient();
    try {
        await client.connect(endpointUrl);
        await action(client);
    } finally {
        await client.disconnect();
    }
}

/**
 * Returns the service result of a request. A failed service may be answered with a ServiceFault
 * (uaNet1; `issueServiceRequest` rejects) or with the regular response type (opcjs-server).
 */
export async function serviceResultOf(request: Promise<{ responseHeader?: { serviceResult?: number } }>): Promise<number | undefined> {
    try {
        return (await request).responseHeader?.serviceResult;
    } catch (error) {
        const serviceResult = /"serviceResult":(\d+)/.exec((error as Error).message)?.[1];
        if (serviceResult === undefined) throw error;
        return Number(serviceResult);
    }
}

/** A request without any operation is refused (OPC 10000-4 §5.11.2.3 and §7.38.2), and the session goes on. */
export async function verifyEmptyRead(client: Client): Promise<void> {
    try {
        await client.connect();
        await expect(client.read([])).rejects.toMatchObject({ statusCode: StatusCode.BadNothingToDo });
        expect((await client.read([CURRENT_TIME]))[0]?.statusCode).toBe(StatusCode.Good);
    } finally {
        await client.disconnect();
    }
}

/** The server enforces the limits that it reports in ServerCapabilities (OPC 10000-5 §6.3.2 and §6.3.11). */
export async function verifyServerLimits(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [maxRead, maxItemsPerCall, maxSubscriptions, maxItems] = await readStandardValues(client, [11705, 11714, 24098, 24104]) as number[];
        const repeat = (count: number): NodeId[] => new Array<NodeId>(count).fill(CURRENT_TIME);

        expect(await client.read(repeat(maxRead))).toHaveLength(maxRead);
        expect(await serviceResultOf(client.read(repeat(maxRead + 1)).then(() => ({})))).toBe(StatusCode.BadTooManyOperations);

        const subscriptionId = await client.createSubscription();
        for (let count = 1; count < maxSubscriptions; count++) {
            await client.createSubscription();
        }
        await expect(client.createSubscription()).rejects.toThrow(StatusCode.BadTooManySubscriptions.toString(16));

        const createItems = (count: number) => client.createMonitoredItems(
            subscriptionId, repeat(count).map((nodeId, clientHandle) => ({ nodeId, clientHandle })));
        expect(await serviceResultOf(createItems(maxItemsPerCall + 1))).toBe(StatusCode.BadTooManyOperations);
        for (let created = 0; created < maxItems; created += maxItemsPerCall) {
            const { results } = await createItems(Math.min(maxItemsPerCall, maxItems - created));
            expect(results.every(({ statusCode }) => statusCode === StatusCode.Good)).toBe(true);
        }
        expect((await createItems(1)).results[0].statusCode).toBe(StatusCode.BadTooManyMonitoredItems);
    });
}

/** Creates, activates and closes an anonymous session, checking the server's session count via `control`. */
export async function verifySessionLifecycle(endpointUrl: string, control: ControlCommand): Promise<void> {
    const sessionsBefore = Number(await control('SessionCount'));

    await withRawClient(endpointUrl, async () => {
        expect(Number(await control('SessionCount'))).toBe(sessionsBefore + 1);
    });

    expect(Number(await control('SessionCount'))).toBe(sessionsBefore);
}

/** Opens two sessions and reads from both concurrently. */
export async function verifyIndependentSessions(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (first) => {
        await withRawClient(endpointUrl, async (second) => {
            const [firstResults, secondResults] = await Promise.all([
                first.read([NAMESPACE_ARRAY]),
                second.read([NAMESPACE_ARRAY]),
            ]);
            expect(firstResults[0].statusCode).toBe(StatusCode.Good);
            expect(secondResults[0].statusCode).toBe(StatusCode.Good);
        });
    });
}

/**
 * Whoever knows the authenticationToken of a Session can take it over on a channel without
 * security, so it must be random and at least 32 bytes long (OPC 10000-4 §7.35).
 */
export async function verifySecretAuthenticationTokens(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (victim) => {
        await withRawClient(endpointUrl, async (attacker) => {
            const ownToken = attacker.authenticationToken!;
            const tokens = [victim.authenticationToken!, ownToken];
            for (const token of tokens) {
                expect(token.identifier).toBeInstanceOf(Uint8Array);
                expect((token.identifier as Uint8Array).length).toBeGreaterThanOrEqual(32);
            }
            expect(tokens[0]?.toString()).not.toBe(tokens[1]?.toString());

            // The victim's sessionId is public, and Sessions used to have the next number as token.
            const sessionId = victim.sessionId!;
            const sessionNumber = Number(/\d+$/.exec(String(sessionId.identifier))?.[0]);
            expect(sessionNumber).toBeGreaterThan(0);
            const guesses = [sessionId, ...[0, 1, 2, 3].map((offset) => NodeId.newNumeric(0, sessionNumber + offset))];
            try {
                for (const guess of guesses) {
                    attacker.authenticationToken = guess;
                    await expect(attacker.activateSession())
                        .rejects.toMatchObject({ statusCode: StatusCode.BadSessionIdInvalid });
                    await expect(attacker.read([NAMESPACE_ARRAY]))
                        .rejects.toMatchObject({ statusCode: StatusCode.BadSessionIdInvalid });
                }
            } finally {
                attacker.authenticationToken = ownToken;
            }

            const [result] = await victim.read([NAMESPACE_ARRAY]);
            expect(result?.statusCode).toBe(StatusCode.Good);
        });
    });
}

/** Reads `Server/NamespaceArray`, which must contain the OPC UA namespace. */
export async function verifyReadNamespaceArray(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const results = await client.read([NAMESPACE_ARRAY]);
        expect(results).toHaveLength(1);
        expect(results[0].statusCode).toBe(StatusCode.Good);
        expect(results[0].value?.value).toContain('http://opcfoundation.org/UA/');
    });
}

/** Reads `Server/ServerStatus/CurrentTime` twice (OPC 10000-5 §12.10). Server and client run on the same computer. */
export async function verifyReadCurrentTime(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const readTime = async (): Promise<number> => {
            const [result] = await client.read([CURRENT_TIME]);
            expect(result.statusCode).toBe(StatusCode.Good);
            expect(result.value?.value).toBeInstanceOf(Date);
            return (result.value?.value as Date).getTime();
        };
        const first = await readTime();
        expect(Math.abs(first - Date.now())).toBeLessThan(5_000);
        // The .NET servers may update the value only once per second.
        await vi.waitFor(async () => expect(await readTime()).toBeGreaterThan(first), { timeout: 5_000, interval: 100 });
    });
}

/** Reads variables of the standard namespace, which all must have a value. */
async function readStandardValues(client: RawClient, ids: number[]): Promise<unknown[]> {
    const results: DataValue[] = await client.read(ids.map((id) => NodeId.newNumeric(0, id)));
    expect(results.map(({ statusCode }) => statusCode)).toEqual(ids.map(() => StatusCode.Good));
    return results.map(({ value }) => value?.value);
}

/** The components of `Server/ServerStatus` have the values of its structure (OPC 10000-5 §7.6 and §7.7). */
export async function verifyReadServerStatus(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [status, buildInfo, ...values] = await readStandardValues(
            client, [2256, 2260, 2257, 2259, 2261, 2262, 2263, 2264, 2265, 2266]);

        const expected = (status as ExtensionObject).data as ServerStatusDataType;
        expect((buildInfo as ExtensionObject).data).toEqual(expected.buildInfo);
        const { productName, productUri, manufacturerName, softwareVersion, buildNumber, buildDate } = expected.buildInfo;
        expect(values).toEqual([
            expected.startTime, expected.state,
            productName, productUri, manufacturerName, softwareVersion, buildNumber, buildDate,
        ]);
        expect(expected.startTime.getTime()).toBeLessThanOrEqual(Date.now());
        // Has no text while the server is running.
        const [shutdownReason] = await client.read([NodeId.newNumeric(0, 2993)]);
        expect(shutdownReason.statusCode).toBe(StatusCode.Good);
        expect((shutdownReason.value?.value as LocalizedText | undefined)?.text ?? '').toBe('');
    });
}

/** `Server/ServerStatus/BuildInfo` has the values that the server was configured with (OPC 10000-5 §12.4). */
export async function verifyReadBuildInfo(endpointUrl: string, expected: Record<string, unknown>): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [buildInfo] = await readStandardValues(client, [2260]);
        expect((buildInfo as ExtensionObject).data).toMatchObject(expected);
    });
}

/** A server that announces its shutdown tells the time that is left, and the reason (OPC 10000-5 §12.10). */
export async function verifyReadShutdownAnnouncement(
    endpointUrl: string,
    setServerState: (state: ServerState) => Promise<void>,
): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        await setServerState('Shutdown');
        try {
            const [seconds, reason] = await readStandardValues(client, [2992, 2993]);
            expect(seconds).toBeGreaterThan(50);
            expect(seconds).toBeLessThanOrEqual(60);
            expect(reason).toMatchObject({ text: 'Simulated by a test' });
        } finally {
            await setServerState('Running');
        }
    });
}

/** While the server is running, `Server/ServerStatus/SecondsTillShutdown` is 0 (OPC 10000-5 §12.10). */
export async function verifyReadSecondsTillShutdown(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [result] = await client.read([SECONDS_TILL_SHUTDOWN]);
        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.value?.type).toBe(BuiltInType.UInt32);
        expect(result.value?.value).toBe(0);
    });
}

/** While the server is running, `Server/EstimatedReturnTime` has the null value `MinDateTime` (OPC 10000-5 §9.4). */
export async function verifyReadEstimatedReturnTime(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [result] = await client.read([ESTIMATED_RETURN_TIME]);
        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.value?.value).toEqual(new Date('1601-01-01T00:00:00Z'));
    });
}

/** The first entry of `Server/ServerArray` and the URI of namespace 1 are the ApplicationUri that the server tells in its endpoints (OPC 10000-5 §6.3.1). */
export async function verifyReadServerArray(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const results = await client.read([SERVER_ARRAY]);
        expect(results).toHaveLength(1);
        expect(results[0].statusCode).toBe(StatusCode.Good);
        const uris = results[0].value?.value as string[];
        expect(Array.isArray(uris)).toBe(true);
        expect(uris.length).toBeGreaterThan(0);

        const [endpoint] = await (await createClientFor(endpointUrl)).getEndpoints();
        expect(uris[0]).toBe(endpoint.server?.applicationUri);
        // Namespace 1 has the same URI.
        const [namespaceArray] = await client.read([NAMESPACE_ARRAY]);
        expect((namespaceArray.value?.value as string[])[1]).toBe(endpoint.server?.applicationUri);
    });
}

/** Standard nodes that a server may leave out, from https://github.com/OPCFoundation/UA-Nodeset/blob/latest/Schema/NodeIds.csv */
const OPTIONAL_STANDARD_NODES: Readonly<Record<number, string>> = {
    2274: 'ServerDiagnostics',
    2289: 'SamplingIntervalDiagnosticsArray',
    2294: 'EnabledFlag',
    2996: 'ModellingRules',
    2997: 'AggregateFunctions',
    11487: 'OptionSetType',
    11704: 'OperationLimits',
    11705: 'MaxNodesPerRead',
    11707: 'MaxNodesPerWrite',
    11709: 'MaxNodesPerMethodCall',
    11710: 'MaxNodesPerBrowse',
    11711: 'MaxNodesPerRegisterNodes',
    11712: 'MaxNodesPerTranslateBrowsePathsToNodeIds',
    11714: 'MaxMonitoredItemsPerCall',
    11715: 'Namespaces',
    12885: 'EstimatedReturnTime',
    15957: 'http://opcfoundation.org/UA/',
    16309: 'SelectionListType',
    17604: 'HasAddIn',
    17634: 'LocalTime',
    24095: 'MaxSessions',
    24096: 'MaxSubscriptions',
    24097: 'MaxMonitoredItems',
    24098: 'MaxSubscriptionsPerSession',
    24104: 'MaxMonitoredItemsPerSubscription',
    31915: 'Locations',
    31916: 'MaxMonitoredItemsQueueSize',
};

/** Clients find the standard nodes with their NodeIds. */
export async function verifyStandardNodeNames(endpointUrl: string, { requireAll = false } = {}): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const entries = Object.entries(OPTIONAL_STANDARD_NODES);
        const results = await client.read(entries.map(([id]) => NodeId.newNumeric(0, Number(id))), undefined, { attributeId: 3 });
        const found = results.flatMap(({ statusCode, value }, index) =>
            statusCode === StatusCode.BadNodeIdUnknown ? [] : [[entries[index][0], (value?.value as QualifiedName).name]]);
        expect(found.length).toBeGreaterThan(10);
        expect(found).toEqual(requireAll ? entries : entries.filter(([id]) => found.some(([foundId]) => foundId === id)));
    });
}

/** The metadata of namespace 0 has all mandatory properties (OPC 10000-5 §6.3.13). */
export async function verifyReadNamespaceMetadata(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [uri, version, publicationDate, isSubset, idTypes, range, pattern] = await readStandardValues(
            client, [15958, 15959, 15960, 15961, 15962, 15963, 15964]);
        expect(uri).toBe('http://opcfoundation.org/UA/');
        expect(version).toMatch(/^1\.05\.\d+$/);
        expect(publicationDate).toBeInstanceOf(Date);
        expect(isSubset).toBe(true);
        expect(idTypes).toEqual([0]);
        expect(range).toEqual([]);
        expect(pattern ?? '').toBe('');
    });
}

/** Reads an absent node. */
export async function verifyReadUnknownNode(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const results = await client.read([UNKNOWN_NODE]);
        expect(results[0].statusCode).toBe(StatusCode.BadNodeIdUnknown);
    });
}

/** Reads an existing and an absent node in one request: each gets its own status. */
export async function verifyReadMultipleNodes(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const results = await client.read([SERVER_ARRAY, UNKNOWN_NODE]);
        expect(results).toHaveLength(2);
        expect(results[0].statusCode).toBe(StatusCode.Good);
        expect(results[1].statusCode).toBe(StatusCode.BadNodeIdUnknown);
    });
}

/** The client reads more nodes than the server may accept in one request (OPC 10000-5 §6.3.11). */
export async function verifyLargeRead(endpointUrl: string): Promise<void> {
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect();
        const isUnknown = (index: number): boolean => index % 7 === 0;
        const ids = Array.from({ length: 2_500 }, (_, index) => (isUnknown(index) ? UNKNOWN_NODE : CURRENT_TIME));

        const results = await client.read(ids);

        expect(results.map(({ statusCode }) => statusCode)).toEqual(
            ids.map((_, index) => (isUnknown(index) ? StatusCode.BadNodeIdUnknown : StatusCode.Good)));
    } finally {
        await client.disconnect();
    }
}

/**
 * The client monitors more nodes than the server may accept in one request.
 *
 * @param maxItems - Number of items that the server allows in one subscription.
 */
export async function verifyLargeSubscription(endpointUrl: string, maxItems = Infinity): Promise<void> {
    const client = await createClientFor(endpointUrl);
    try {
        await client.connect();
        const ids = new Array<NodeId>(1_500).fill(CURRENT_TIME);
        const onValues = vi.fn<ValueSubscriptionCallback>();
        const { failedItems } = await client.subscribe(ids, onValues, { requestedPublishingInterval: 100 });

        const failedCount = Math.max(0, ids.length - maxItems);
        expect(failedItems.map(({ statusCode }) => statusCode)).toEqual(
            new Array(failedCount).fill(StatusCode.BadTooManyMonitoredItems));
        await vi.waitFor(() => {
            const reportedCount = onValues.mock.calls.reduce((sum, [values]) => sum + values.length, 0);
            expect(reportedCount).toBeGreaterThanOrEqual(ids.length - failedCount);
        }, { timeout: 10_000 });
    } finally {
        await client.disconnect();
    }
}

/** Reads `ServerArray` with `timestampsToReturn` and asserts which timestamps are (not) returned. */
export async function verifyTimestampsToReturn(endpointUrl: string, timestampsToReturn: TimestampsToReturnEnum): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const [result] = await client.read([SERVER_ARRAY], timestampsToReturn);
        expect(result.statusCode).toBe(StatusCode.Good);
        expect(result.value?.value).toBeDefined();

        // A source timestamp is optional even if requested: the node may not carry one.
        if (timestampsToReturn === TimestampsToReturnEnum.Neither || timestampsToReturn === TimestampsToReturnEnum.Server) {
            expect(result.sourceTimestamp).toBeUndefined();
        }
        if (timestampsToReturn === TimestampsToReturnEnum.Server || timestampsToReturn === TimestampsToReturnEnum.Both) {
            expect(result.serverTimestamp).toBeInstanceOf(Date);
        } else {
            expect(result.serverTimestamp).toBeUndefined();
        }
    });
}

function dataChangeOf(notification: ExtensionObject): DataChangeNotification {
    const typeId = notification.typeId instanceof ExpandedNodeId ? notification.typeId.nodeId : notification.typeId;
    expect(typeId.namespace).toBe(0);
    expect(typeId.identifier).toBe(811); // DataChangeNotification_Encoding_DefaultBinary
    return notification.data as DataChangeNotification;
}

/**
 * Subscription lifecycle (OPC UA Part 4, §§5.13 & 5.14): monitors `Integer`, receives its initial
 * value, acknowledges it, receives a server-side change and deletes the subscription.
 */
export async function verifyPublishDataChanges(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription({
            requestedPublishingInterval: 100,
            requestedMaxKeepAliveCount: 20,
            requestedLifetimeCount: 100,
        });
        expect(subscriptionId).toBeGreaterThan(0);

        const created = await client.createMonitoredItems(subscriptionId, [{ nodeId: INTEGER, clientHandle: 42 }]);
        expect(created.responseHeader?.serviceResult).toBe(StatusCode.Good);
        expect(created.results).toHaveLength(1);
        expect(created.results[0].statusCode).toBe(StatusCode.Good);
        expect(created.results[0].monitoredItemId).toBeGreaterThan(0);

        const nextValue = async (acknowledge: number[]): Promise<{ value: number; sequenceNumber: number }> => {
            const response = await client.publish(acknowledge.map((sequenceNumber) => ({ subscriptionId, sequenceNumber })));
            expect(response.subscriptionId).toBe(subscriptionId);
            expect(response.results ?? []).toEqual(acknowledge.map(() => StatusCode.Good));
            expect(response.notificationMessage.notificationData).toHaveLength(1);
            const { monitoredItems } = dataChangeOf(response.notificationMessage.notificationData[0]);
            expect(monitoredItems).toHaveLength(1);
            expect(monitoredItems[0].clientHandle).toBe(42);
            const value = monitoredItems[0].value.value?.value;
            expect(typeof value).toBe('number');
            return { value: value as number, sequenceNumber: response.notificationMessage.sequenceNumber };
        };

        const initial = await nextValue([]);
        // The RefServers increment Integer every 200 ms.
        const changed = await nextValue([initial.sequenceNumber]);
        expect(changed.value).toBeGreaterThan(initial.value);

        const deleted = await client.deleteSubscriptions([subscriptionId]);
        expect(deleted.responseHeader?.serviceResult).toBe(StatusCode.Good);
        expect(deleted.results[0]).toBe(StatusCode.Good);
    });
}

/** Creating monitored items on an unknown subscription fails with Bad_SubscriptionIdInvalid. */
export async function verifyMonitorUnknownSubscription(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const result = await serviceResultOf(client.createMonitoredItems(99999, [{ nodeId: INTEGER, clientHandle: 1 }]));
        expect(result).toBe(StatusCode.BadSubscriptionIdInvalid);
    });
}

/**
 * Publishing without any subscription fails with Bad_NoSubscription. The .NET servers answer
 * Bad_SessionClosed instead while any other Session has a subscription, so there must be none.
 */
export async function verifyPublishWithoutSubscription(endpointUrl: string, control: ControlCommand): Promise<void> {
    await control('CloseSessions');
    await withRawClient(endpointUrl, async (client) => {
        expect(await serviceResultOf(client.publish())).toBe(StatusCode.BadNoSubscription);
    });
}

/** The first message tells the client that the subscription works, long before a keep-alive is due (§5.14.1.1). */
export async function verifyFirstMessage(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription({
            requestedPublishingInterval: 100,
            requestedMaxKeepAliveCount: 1_000,
            requestedLifetimeCount: 3_000,
        });
        const response = await client.publish();
        expect(response.subscriptionId).toBe(subscriptionId);
        expect(response.notificationMessage.sequenceNumber).toBe(1);
        expect(response.notificationMessage.notificationData ?? []).toHaveLength(0);
        await client.deleteSubscriptions([subscriptionId]);
    });
}

/** Every acknowledgement has its own result (§5.14.5.4). */
export async function verifyAcknowledgementResults(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription({
            requestedPublishingInterval: 100,
            requestedMaxKeepAliveCount: 2,
            requestedLifetimeCount: 100,
        });
        const { results } = await client.publish([
            { subscriptionId, sequenceNumber: 4711 },
            { subscriptionId: 99999, sequenceNumber: 1 },
        ]);
        expect(results).toEqual([StatusCode.BadSequenceNumberUnknown, StatusCode.BadSubscriptionIdInvalid]);
        await client.deleteSubscriptions([subscriptionId]);
    });
}

/** Subscriptions without notifications do not expire while the client sends Publish requests (§5.14.1.1). */
export async function verifyIdleSubscriptionsKept(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const settings = { requestedPublishingInterval: 50, requestedMaxKeepAliveCount: 5, requestedLifetimeCount: 15 };
        const subscriptionIds = [await client.createSubscription(settings), await client.createSubscription(settings)];
        // Several times the lifetime.
        const end = performance.now() + 3_000;
        while (performance.now() < end) {
            await Promise.all([client.publish(), client.publish()]);
        }
        const { results } = await client.deleteSubscriptions(subscriptionIds);
        expect(results).toEqual([StatusCode.Good, StatusCode.Good]);
    });
}

/** A subscription without monitored items delivers a keep-alive (an empty NotificationMessage). */
export async function verifyKeepAlive(endpointUrl: string): Promise<void> {
    await withRawClient(endpointUrl, async (client) => {
        const subscriptionId = await client.createSubscription({
            requestedPublishingInterval: 80,
            requestedMaxKeepAliveCount: 2,
            requestedLifetimeCount: 50,
        });
        const response = await client.publish();
        expect(response.subscriptionId).toBe(subscriptionId);
        expect(response.notificationMessage.notificationData ?? []).toHaveLength(0);
        await client.deleteSubscriptions([subscriptionId]);
    });
}
