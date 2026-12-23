/**
 * Integration test – Discovery Client Configure Endpoint conformance unit
 * (OPC UA Part 4, §5.4.3): `Client.getEndpoints()` against RefServer
 * (ref/uaNet/RefServer).
 *
 * The server is started automatically by the global setup (globalSetup.ts)
 * before Vitest executes any test in this suite.
 */

import { describe, expect, it } from 'vitest';
import { securedModes, verifyAutomaticEndpointSelection, verifySecuredChunks, verifySecuredRead, verifySecuredReconnect, verifyTokenRenewal, verifyUntrustedServerRejected } from './basic256Sha256.js';
import { verifyUntrustedClientRejected } from './clientTrust.js';
import { GIVE_UP_TIMEOUT_MS, verifyClientGivesUp, verifyClientGivesUpReconnecting, verifyReconnectAfterRejections } from './helloRejection.js';
import { verifyCloseUnactivatedSession, verifyInvalidUserTokens, verifySessionClosedAfterReconnect, verifySessionClosedAfterRejectedLogin, verifySingleSessionOfOverlappingCalls } from './sessionClosing.js';
import { createClientFor, verifyBrowse, verifyCallAdd, verifyConditionRefreshEvents, verifyEchoLargeByteString, verifyEchoLocalizedText, verifyEchoLocalizedTextArray, verifyHashRoundTrip, verifyHashStringToMd5, verifyHexToBytes, verifyMd5HashToHex, verifySumDoubleArray, verifyCommonAddressSpaceOf, verifyControlChannel, verifyDetectShutdown, verifyDropConnections, verifyGetEndpoints, verifyImpersonate, verifyReadInteger, verifyReadWriteInt64Array, verifySessionLimit, verifySessionTimeout, verifySubscribeChangingNumber, verifyIndependentSessions, verifyKeepAlive, verifyMonitorUnknownSubscription, verifyPublishDataChanges, verifyPublishWithoutSubscription, verifyReadMultipleNodes, verifyReadNamespaceArray, verifyReadServerArray, verifyReadUnknownNode, verifySecretAuthenticationTokens, verifySessionLifecycle, verifyTimestampsToReturn } from './shared.js';
import { downgradeWssToWs, sendControlCommandHttp, setServerStateHttp, type ServerState } from './platform.js';
import { Client } from 'opcjs-client';
import { StatusCode, TimestampsToReturnEnum } from 'opcjs-base';

// opcjs-server only exposes an unencrypted ws:// listener.
downgradeWssToWs();

const endpointUrl = 'wss://localhost:62547/RefServer';
/** The second server of the same process, which only accepts trusted clients. */
const strictEndpointUrl = 'wss://localhost:62550/RefServer';
/** Another endpoint of the first server, which rejects connections on demand. */
const busyEndpointUrl = 'wss://localhost:62553/RefServer';
// Test-only, localhost-only HTTP control endpoint (see startControlServer in
// ref/opcjs/RefServer/index.ts), used only by the "detect shutdown" suite below.
const controlUrl = 'http://127.0.0.1:62548/server-state';
const controlCommandUrl = 'http://127.0.0.1:62548/control';

async function createClient(): Promise<Client> {
    return createClientFor(endpointUrl);
}

async function control(line: string): Promise<string> {
    return sendControlCommandHttp(controlCommandUrl, line);
}

async function setServerState(state: ServerState, estimatedReturnTime?: number): Promise<void> {
    return setServerStateHttp(controlUrl, state, estimatedReturnTime);
}

// Runs first: DropConnections also severs connections lingering from earlier tests of this file,
// which would surface as unhandled rejections inside their (already finished) clients.
describe('drop connections', () => {
    it('drops open connections of the opcjs RefServer', async () => {
        await verifyDropConnections(endpointUrl, control);
    });
});

describe.each(securedModes)('Basic256Sha256 with %s', (_name, mode) => {
    it('reads a value', async () => {
        await verifySecuredRead(endpointUrl, mode);
    });

    it('writes and reads a value that spans several chunks', async () => {
        await verifySecuredChunks(endpointUrl, mode);
    }, 20_000);

    it('keeps working when the security token is renewed', async () => {
        await verifyTokenRenewal(endpointUrl, mode);
    }, 40_000);

    it('reconnects after the connection was dropped', async () => {
        await verifySecuredReconnect(endpointUrl, mode, control);
    }, 20_000);
});

describe('Basic256Sha256', () => {
    it('is selected when the client does not allow SecurityPolicy None', async () => {
        await verifyAutomaticEndpointSelection(endpointUrl);
    });

    it('is not used with a server that the client does not trust', async () => {
        await verifyUntrustedServerRejected(endpointUrl, control);
    });
});

describe.each(securedModes)('client certificate with %s', (_name, mode) => {
    it('is rejected until the server trusts it', async () => {
        await verifyUntrustedClientRejected(strictEndpointUrl, mode, control);
    }, 20_000);
});

describe('getEndpoints', () => {
    it('discovers the endpoints exposed by the opcjs RefServer', async () => {
        const client = await createClient();

        await verifyGetEndpoints(client, endpointUrl);
    });

    it('reads the Integer variable from the opcjs RefServer', async () => {
        const client = await createClient();

        await verifyReadInteger(client);
    });
});

// opcjs-server has no user authentication, so this test is skipped.

describe.skip('impersonate', () => {
    it('rejects bad credentials and reconnects with the configured identity', async () => {
        await verifyImpersonate(await createClient(), 'user', 'password');
    });
});

describe('session', () => {
    it('creates, activates and closes an anonymous session', async () => {
        await verifySessionLifecycle(endpointUrl, control);
    });

    it('serves multiple independent sessions', async () => {
        await verifyIndependentSessions(endpointUrl);
    });

    it('uses authentication tokens that cannot be guessed', async () => {
        await verifySecretAuthenticationTokens(endpointUrl);
    });

    it('keeps a single session when calls overlap connect()', async () => {
        await verifySingleSessionOfOverlappingCalls(endpointUrl, control);
    });

    it('is closed by a client that reconnected in the meantime', async () => {
        await verifySessionClosedAfterReconnect(endpointUrl, control);
    }, 20_000);

    it('is closed when the login is rejected', async () => {
        // The client notices on its own that the server does not support user names.
        await verifySessionClosedAfterRejectedLogin(endpointUrl, control, {
            message: expect.stringContaining('not supported by server'),
        });
    });

    it('can be closed before its activation, but only from its own channel', async () => {
        await verifyCloseUnactivatedSession(endpointUrl, control, StatusCode.BadSecureChannelIdInvalid);
    });

    it('is not activated with an invalid user identity token', async () => {
        await verifyInvalidUserTokens(endpointUrl);
    });
});

describe('rejected Hello message', () => {
    it('makes the client give up after 10 attempts', async () => {
        await verifyClientGivesUp(busyEndpointUrl, control);
    }, GIVE_UP_TIMEOUT_MS);

    it('makes the client give up reconnecting after 10 attempts', async () => {
        await verifyClientGivesUpReconnecting(busyEndpointUrl, control);
    }, GIVE_UP_TIMEOUT_MS);

    it('does not prevent a reconnect once the server accepts connections again', async () => {
        await verifyReconnectAfterRejections(busyEndpointUrl, control);
    }, 20_000);
});

describe('attribute read', () => {
    it('reads NamespaceArray', async () => {
        await verifyReadNamespaceArray(endpointUrl);
    });

    it('reads ServerArray', async () => {
        await verifyReadServerArray(endpointUrl);
    });

    it('returns BadNodeIdUnknown for an absent node', async () => {
        await verifyReadUnknownNode(endpointUrl);
    });

    it('reads multiple nodes in a single request', async () => {
        await verifyReadMultipleNodes(endpointUrl);
    });

    it.each([
        ['Neither', TimestampsToReturnEnum.Neither],
        ['Server', TimestampsToReturnEnum.Server],
        ['Source', TimestampsToReturnEnum.Source],
        ['Both', TimestampsToReturnEnum.Both],
    ])('honours timestampsToReturn %s', async (_name, timestampsToReturn) => {
        await verifyTimestampsToReturn(endpointUrl, timestampsToReturn);
    });
});

describe('publish', () => {
    it('delivers the initial value and changes of a monitored item', async () => {
        await verifyPublishDataChanges(endpointUrl);
    }, 20_000);

    it('returns BadSubscriptionIdInvalid when monitoring on an unknown subscription', async () => {
        await verifyMonitorUnknownSubscription(endpointUrl);
    });

    it('returns BadNoSubscription when publishing without a subscription', async () => {
        await verifyPublishWithoutSubscription(endpointUrl);
    });

    it('delivers a keep-alive when no data changed', async () => {
        await verifyKeepAlive(endpointUrl);
    }, 20_000);
});

describe('write', () => {
    it('writes and reads back an Int64 array on the opcjs RefServer', async () => {
        const client = await createClient();

        await verifyReadWriteInt64Array(client);
    });
});

describe('subscribe', () => {
    it('receives changing values for the Integer variable from the opcjs RefServer', async () => {
        const client = await createClient();

        await verifySubscribeChangingNumber(client);
    }, 15_000);
});

describe('detect shutdown', () => {
    it('detects a server shutdown announcement and reconnects afterwards', async () => {
        const client = await createClientFor(endpointUrl, (configuration) => {
            // Poll far faster than the 25 s production default so the test doesn't
            // have to wait that long for the keep-alive read to observe the shutdown.
            configuration.keepAliveIntervalMs = 200;
            configuration.minReconnectDelayMs = 100;
        });

        await verifyDetectShutdown(client, setServerState);
    }, 20_000);
});

describe('common address space', () => {
    it('exposes the common address space on the opcjs RefServer', async () => {
        const client = await createClient();

        // opcjs-server has no Call service yet, so the Methods object is absent.
        await verifyCommonAddressSpaceOf(client, { hasMethods: false });
    }, 30_000);
});

describe('control channel', () => {
    it('tracks sessions, adds namespaces and closes sessions of the opcjs RefServer', async () => {
        const client = await createClient();

        await verifyControlChannel(client, control);
    }, 30_000);

    it('rejects sessions above the limit set via SetMaxSessions on the opcjs RefServer', async () => {
        await verifySessionLimit(createClient, control);
    }, 30_000);

    it('expires idle sessions after the timeout set via SetMaxSessionTimeout on the opcjs RefServer', async () => {
        const client = await createClient();

        await verifySessionTimeout(client, control);
    }, 40_000);
});

describe('browse', () => {
    it('browses Root, Types recursively and a leaf variable on the opcjs RefServer', async () => {
        await verifyBrowse(await createClient());
    }, 30_000);
});

// opcjs-server has no Call service yet, so the method suite is skipped.

describe.skip('callMethod', () => {
    it('Add returns the sum of two Int32 arguments', async () => {
        await verifyCallAdd(await createClient());
    });

    it('HashStringToMd5 returns MD5 hash of input string as ByteString', async () => {
        await verifyHashStringToMd5(await createClient());
    });

    it('Md5HashToHex converts MD5 ByteString to lowercase hex string', async () => {
        await verifyMd5HashToHex(await createClient());
    });

    it('HexToBytes converts hex string back to ByteString', async () => {
        await verifyHexToBytes(await createClient());
    });

    it('round-trip: HashStringToMd5 -> Md5HashToHex -> HexToBytes reproduces original hash', async () => {
        await verifyHashRoundTrip(await createClient());
    });

    it('EchoByteString round-trips a large payload (> 66000 bytes) correctly', async () => {
        await verifyEchoLargeByteString(await createClient());
    }, 30_000);

    it('EchoLocalizedText round-trips a LocalizedText with locale and text', async () => {
        await verifyEchoLocalizedText(await createClient());
    });

    it('SumDoubleArray sums an array of doubles passed as a single array argument', async () => {
        await verifySumDoubleArray(await createClient());
    });

    it('EchoLocalizedTextArray round-trips an array of LocalizedText values', async () => {
        await verifyEchoLocalizedTextArray(await createClient());
    });
});

// opcjs-server has no event support (no event subscriptions / ConditionRefresh), so this test is skipped.

describe.skip('subscribeEvent', () => {
    it('receives ordered condition refresh events with default fields', async () => {
        await verifyConditionRefreshEvents(await createClient());
    }, 15_000);
});
