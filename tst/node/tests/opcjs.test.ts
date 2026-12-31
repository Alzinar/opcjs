/**
 * Integration test – Discovery Client Configure Endpoint conformance unit
 * (OPC UA Part 4, §5.4.3): `Client.getEndpoints()` against RefServer
 * (ref/uaNet1/RefServer).
 *
 * The server is started automatically by the global setup (globalSetup.ts)
 * before Vitest executes any test in this suite.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { verifyUntrustedClientRejected } from './clientTrust.js';
import { isBusyCommand } from './busyCommands.js';
import { connectionLosses, verifyConnectWithoutNetwork, verifyConnectionReplaced, verifyRecoveryFromLossDuringLogin, verifySubscriptionResumed } from './connectionLoss.js';
import { verifyDiagnosticsOfClosedSession, verifyReturnDiagnostics, verifySecurityDiagnostics, verifyServerDiagnostics } from './diagnostics.js';
import { unsecuredChannel, verifyLongPassword } from './encryptedSecrets.js';
import { GIVE_UP_TIMEOUT_MS, verifyClientGivesUp, verifyClientGivesUpReconnecting, verifyReconnectAfterRejections, verifyUnknownEndpointUrl } from './helloRejection.js';
import { verifyFailedItems, verifyInvalidItems, verifyItemTimestamps, verifyMonitoringModes, verifyQueueOverflow, verifyTriggering } from './monitoredItems.js';
import { type Credentials, verifyAccessOfRoles, verifyBrowseHiddenNode, verifyEncryptionRequired, verifyGetPermissions, verifyNamespacePermissions, verifyReadAccessRestrictions, verifyPlainUserAndAdministrator, verifySubscriptionFollowsUser } from './permissions.js';
import { countedCall, countedWrite, verifyInterruptedRequestNotRepeated, verifyLostSubscriptionsRestored, verifyRecoveryFromSessionLimit, verifyRefusedLoginReported, verifyRejectedHelloReported, verifyRequestSentAfterReconnect, verifySubscriptionsAfterRestart } from './recovery.js';
import { allPolicies, securedChannels, verifyAutomaticEndpointSelection, verifySecuredChunks, verifySecuredRead, verifySecuredReconnect, verifySecuredUserName, verifyTokenRenewal, verifyUntrustedServerRejected } from './securedChannels.js';
import { verifyCloseUnactivatedSession, verifyInvalidUserTokens, verifySessionClosedAfterReconnect, verifySessionClosedAfterRejectedLogin, verifySingleSessionOfOverlappingCalls } from './sessionClosing.js';
import { verifyLoginLockout } from './loginLockout.js';
import { verifySubscriptionTransferred, verifyTransferRefused } from './transferSubscriptions.js';
import { verifyConnectTimeout, verifyDeadConnectionReplaced, verifyForcedDisconnect, verifyForcedDisconnectFromSilentServer, verifyRequestTimeout, verifySocketClosedByForcedDisconnect, verifySubscriptionOfDeadConnectionResumed, verifySubscriptionLostWithSession, verifySubscriptionOutlivesRequestTimeout } from './unresponsiveServer.js';
import { createClientFor, verifyBrowse, verifyCallAdd, verifyConditionRefreshEvents, verifyEchoLargeByteString, verifyEchoLocalizedText, verifyEchoLocalizedTextArray, verifyHashRoundTrip, verifyHashStringToMd5, verifyHexToBytes, verifyMd5HashToHex, verifySumDoubleArray, verifyCommonAddressSpaceOf, verifyControlChannel, verifyDetectShutdown, verifyDropConnections, verifyGetEndpoints, verifyImpersonate, verifyReadInteger, verifyReadWriteInt64Array, verifySessionLimit, verifySessionTimeout, verifySubscribeChangingNumber, verifyIndependentSessions, verifyAcknowledgementResults, verifyFirstMessage, verifyIdleSubscriptionsKept, verifyKeepAlive, verifyMonitorUnknownSubscription, verifyPublishDataChanges, verifyPublishWithoutSubscription, verifyLargeRead, verifyLargeSubscription, verifyReadMultipleNodes, verifyEmptyRead, verifyReconnectAfterShutdown, verifyReadCurrentTime, verifyReadEstimatedReturnTime, verifyReadSecondsTillShutdown, verifyReadServerStatus, verifyReadBuildInfo, verifyReadShutdownAnnouncement, verifyReadNamespaceArray, verifyReadServerArray, verifyStandardNodeNames, verifyReadNamespaceMetadata, verifyServerLimits, verifyReadUnknownNode, verifySecretAuthenticationTokens, verifySessionLifecycle, verifyTimestampsToReturn } from './shared.js';
import { describeTcp, describeTcpRejections } from './tcp.js';
import { hasTcpSockets, downgradeWssToWs, redialsAfterTlsHello, sendControlCommandHttp, sendBusyCommand, sendProxyCommand, setServerStateHttp, startBusyEndpoint, startConnectionProxy, type ServerState, webSocketImplementations } from './platform.js';
import { Client } from 'opcjs-client';
import { StatusCode, TimestampsToReturnEnum } from 'opcjs-base';

const endpointUrl = 'wss://localhost:62547/RefServer';
/** The second server of the same process, which only accepts trusted clients. */
const strictPort = 62550;
const strictEndpointUrl = `wss://localhost:${strictPort}/RefServer`;
/** Port of the relay that rejects connections or stops answering on demand (see busyEndpoint.ts). */
const busyPort = 62553;
const busyEndpointUrl = `wss://localhost:${busyPort}/RefServer`;
/** The strict server shows that `opcjs-server` works without TLS as well, e.g. behind a TLS proxy. */
const portsWithoutTls = [strictPort, busyPort];
/** Port of the proxy that loses connections (see connectionProxy.ts). */
const proxyPort = 62554;
// Test-only, localhost-only HTTP control endpoint (see startControlServer in
// ref/opcjs/RefServer/index.ts), used only by the "detect shutdown" suite below.
const controlUrl = 'http://127.0.0.1:62548/server-state';
const controlCommandUrl = 'http://127.0.0.1:62548/control';

downgradeWssToWs(portsWithoutTls);

async function createClient(): Promise<Client> {
    return createClientFor(endpointUrl);
}

async function control(line: string): Promise<string> {
    return sendControlCommandHttp(controlCommandUrl, line);
}

/** Control commands for tests that connect through the relay. */
async function busyControl(line: string): Promise<string> {
    return isBusyCommand(line) ? sendBusyCommand(busyPort, line) : control(line);
}

async function setServerState(state: ServerState, estimatedReturnTime?: number): Promise<void> {
    return setServerStateHttp(controlUrl, state, estimatedReturnTime);
}

beforeAll(() => startBusyEndpoint(busyPort, endpointUrl));
afterAll(() => sendBusyCommand(busyPort, 'Stop'));

const channels = securedChannels(allPolicies);

// Runs first: DropConnections also severs connections lingering from earlier tests of this file,
// which would surface as unhandled rejections inside their (already finished) clients.
describe('drop connections', () => {
    it('drops open connections of the opcjs RefServer', async () => {
        await verifyDropConnections(endpointUrl, control);
    });
});

describe.each(channels)('%s', (_name, settings) => {
    it('reads a value', async () => {
        await verifySecuredRead(endpointUrl, settings);
    });

    it('writes and reads a value that spans several chunks', async () => {
        await verifySecuredChunks(endpointUrl, settings);
    }, 20_000);

    it('keeps working when the security token is renewed', async () => {
        await verifyTokenRenewal(endpointUrl, settings);
    }, 40_000);

    it('reconnects after the connection was dropped', async () => {
        await verifySecuredReconnect(endpointUrl, settings, control);
    }, 20_000);

    it('accepts a user name and password', async () => {
        const password = await control('CreateUser refUser 20');
        await verifySecuredUserName(endpointUrl, settings, 'refUser', password);
    });
});

describe('secured channel', () => {
    it('is selected when the client does not allow SecurityPolicy None', async () => {
        await verifyAutomaticEndpointSelection(endpointUrl);
    });

    it('is not used with a server that the client does not trust', async () => {
        await verifyUntrustedServerRejected(endpointUrl, control);
    });
});

describe.each(channels)('client certificate for %s', (_name, settings) => {
    it('is rejected until the server trusts it', async () => {
        await verifyUntrustedClientRejected(strictEndpointUrl, settings, control);
    }, 20_000);
});

describe.each([['no security', unsecuredChannel] as const, ...channels])('encrypted user token with %s', (_name, settings) => {
    it('accepts a password of more than 64 bytes', async () => {
        await verifyLongPassword(endpointUrl, settings, control);
    }, 20_000);
});

describe('failed logins', () => {
    it('lock out the client for a while, but no other one', async () => {
        await verifyLoginLockout(endpointUrl, control);
    }, 30_000);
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

    // The server returns its endpoints without a trailing slash. It accepts no other path, but the relay does.
    it('connects with an endpoint URL with a trailing slash', async () => {
        await verifyReadInteger(await createClientFor(`${busyEndpointUrl}/`));
    });
});

describe('impersonate', () => {
    it('rejects bad credentials and reconnects with the configured identity', async () => {
        await verifyImpersonate(await createClient(), 'refUser', await control('CreateUser refUser 20'));
    });
});

async function createUser(userName: string): Promise<Credentials> {
    return { userName, password: await control(`CreateUser ${userName} 20`) };
}

describe('permissions', () => {
    it('decide what a user may read, write, call and browse', async () => {
        await verifyAccessOfRoles(endpointUrl, await createUser('operator'));
    });

    it('can be read beforehand', async () => {
        await verifyGetPermissions(endpointUrl, await createUser('operator'));
    });

    it('tell which security a node requires', async () => {
        await verifyReadAccessRestrictions(endpointUrl);
    });

    it('make browse() fail for a hidden node', async () => {
        await verifyBrowseHiddenNode(endpointUrl);
    });

    it('can require an encrypted channel', async () => {
        await verifyEncryptionRequired(endpointUrl);
    });

    it('distinguish the roles, and are only shown completely to administrators', async () => {
        await verifyPlainUserAndAdministrator(endpointUrl, await createUser('plainUser'), await createUser('admin'));
    });

    it('come from the namespace for other nodes', async () => {
        await verifyNamespacePermissions(endpointUrl);
    });

    it('are checked again for subscriptions when the user changes', async () => {
        await verifySubscriptionFollowsUser(endpointUrl, await createUser('operator'));
    });
});

describe('diagnostics', () => {
    it('follow what a client does', async () => {
        await verifyServerDiagnostics(endpointUrl);
    });

    it('do not contain closed sessions', async () => {
        await verifyDiagnosticsOfClosedSession(endpointUrl);
    });

    it('only show administrators who is logged in', async () => {
        await verifySecurityDiagnostics(endpointUrl, await createUser('admin'));
    });

    it('explain failed operations if the client asks for it', async () => {
        await verifyReturnDiagnostics(endpointUrl);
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
        await verifySessionClosedAfterRejectedLogin(endpointUrl, control, {
            statusCode: StatusCode.BadUserAccessDenied,
        });
    });

    it('can be closed before its activation, but only from its own channel', async () => {
        await verifyCloseUnactivatedSession(endpointUrl, control, StatusCode.BadSecureChannelIdInvalid);
    });

    it('is not activated with an invalid user identity token', async () => {
        await verifyInvalidUserTokens(endpointUrl);
    });
});

describe('unknown path', () => {
    it('makes connect() fail', async () => {
        await verifyUnknownEndpointUrl(endpointUrl.replace(/RefServer$/, 'Unknown'));
    }, GIVE_UP_TIMEOUT_MS);
});

describe('rejected Hello message', () => {
    it('makes the client give up after 10 attempts', async () => {
        await verifyClientGivesUp(busyEndpointUrl, busyControl);
    }, GIVE_UP_TIMEOUT_MS);

    it('makes the client give up reconnecting after 10 attempts', async () => {
        await verifyClientGivesUpReconnecting(busyEndpointUrl, busyControl);
    }, GIVE_UP_TIMEOUT_MS);

    it('does not prevent a reconnect once the server accepts connections again', async () => {
        await verifyReconnectAfterRejections(busyEndpointUrl, busyControl);
    }, 20_000);
});

describe('lost session', () => {
    it('does not make the client reconnect repeatedly because of its subscriptions', async () => {
        await verifySubscriptionLostWithSession(endpointUrl, control);
    }, 20_000);
});

describe.each(webSocketImplementations)('with the %s WebSocket', (implementation) => {
    beforeAll(() => downgradeWssToWs(portsWithoutTls, implementation));
    afterAll(() => downgradeWssToWs(portsWithoutTls));

    describe('connection loss', () => {
        beforeAll(() => startConnectionProxy(proxyPort, 62547));
        afterAll(() => sendProxyCommand(proxyPort, 'Stop'));

        it.each(connectionLosses)('is repaired without a subscription if the connection %s', async (_name, loseConnection) => {
            await verifyConnectionReplaced(endpointUrl, proxyPort, control, loseConnection);
        }, 20_000);

        it.each(connectionLosses)('is repaired with a subscription if the connection %s', async (_name, loseConnection) => {
            await verifySubscriptionResumed(endpointUrl, proxyPort, control, loseConnection);
        }, 20_000);

        it.each([
            ['without', { hasSubscription: false }],
            ['with', { hasSubscription: true }],
        ])('is repaired %s a subscription if the connection is lost again during the login', async (_name, options) => {
            await verifyRecoveryFromLossDuringLogin(endpointUrl, proxyPort, control, options);
        }, 40_000);

        it('makes connect() fail at once', async () => {
            await verifyConnectWithoutNetwork(endpointUrl, proxyPort, control, redialsAfterTlsHello ? 2 : 1);
        }, 20_000);

        const countedRequests = [['write()', countedWrite], ['callMethod()', countedCall]] as const;

        it.each(countedRequests)('does not repeat %s if the server may have executed it', async (_name, request) => {
            await verifyInterruptedRequestNotRepeated(endpointUrl, proxyPort, control, request);
        }, 20_000);

        it.each(countedRequests)('makes %s wait for the new connection if it was not sent yet', async (_name, request) => {
            await verifyRequestSentAfterReconnect(endpointUrl, proxyPort, control, request);
        }, 20_000);
    });

    describe('reconnecting', () => {
        it('continues while the server has too many sessions', async () => {
            await verifyRecoveryFromSessionLimit(endpointUrl, control);
        }, 20_000);

        it('ends if the server refuses the login, which is reported', async () => {
            await verifyRefusedLoginReported(endpointUrl, control);
        }, 20_000);

        it('ends if the server rejects the connection ten times, which is reported', async () => {
            await verifyRejectedHelloReported(busyEndpointUrl, busyControl);
        }, GIVE_UP_TIMEOUT_MS);

        it('creates subscriptions again that ended with their session', async () => {
            await verifyLostSubscriptionsRestored(endpointUrl, control);
        }, 20_000);

        it.each([
            ['the same', { hasOtherNamespaces: false }],
            ['other', { hasOtherNamespaces: true }],
        ])('continues subscriptions after a restart of the server with %s namespaces', async (_name, options) => {
            await verifySubscriptionsAfterRestart(endpointUrl, control, options);
        }, 20_000);
    });

    describe('request timeout', () => {
        it('makes requests fail that the server does not answer', async () => {
            await verifyRequestTimeout(busyEndpointUrl, busyControl);
        });

        it('makes connect() and getEndpoints() fail if the server does not answer', async () => {
            await verifyConnectTimeout(busyEndpointUrl, busyControl);
        });

        it('makes the client replace a dead connection', async () => {
            await verifyDeadConnectionReplaced(busyEndpointUrl, busyControl);
        }, 20_000);

        it('resumes the subscriptions of a dead connection', async () => {
            await verifySubscriptionOfDeadConnectionResumed(busyEndpointUrl, busyControl);
        }, 20_000);

        it('does not apply to waiting for notifications', async () => {
            await verifySubscriptionOutlivesRequestTimeout(endpointUrl, control);
        }, 20_000);
    });

    describe('forced disconnect', () => {
        it('drops the connection without waiting for the server', async () => {
            await verifyForcedDisconnect(endpointUrl, control);
        });

        it('ends everything that waits for a server that does not answer', async () => {
            await verifyForcedDisconnectFromSilentServer(busyEndpointUrl, busyControl);
        });

        it('closes the WebSocket', async () => {
            await verifySocketClosedByForcedDisconnect(busyEndpointUrl, busyControl);
        });
    });
});

describe('transferring subscriptions', () => {
    it('is refused for unknown subscriptions and those of other users', async () => {
        await verifyTransferRefused(endpointUrl);
    });

    it('lets the client keep its subscription if its session has expired', async () => {
        await verifySubscriptionTransferred(endpointUrl, control, { isConnectionLost: false });
    }, 20_000);

    it('lets the client keep its subscription if its session has expired while it was disconnected', async () => {
        await verifySubscriptionTransferred(endpointUrl, control, { isConnectionLost: true });
    }, 20_000);
});

describe('attribute read', () => {
    it('reads NamespaceArray', async () => {
        await verifyReadNamespaceArray(endpointUrl);
    });

    it('reads CurrentTime', async () => {
        await verifyReadCurrentTime(endpointUrl);
    });

    it('reads EstimatedReturnTime', async () => {
        await verifyReadEstimatedReturnTime(endpointUrl);
    });

    it('reads SecondsTillShutdown', async () => {
        await verifyReadSecondsTillShutdown(endpointUrl);
    });

    it('reads the components of ServerStatus', async () => {
        await verifyReadServerStatus(endpointUrl);
    });

    it('reads ServerArray', async () => {
        await verifyReadServerArray(endpointUrl);
    });

    it('has the standard nodes at their NodeIds', async () => {
        await verifyStandardNodeNames(endpointUrl, { requireAll: true });
    });

    it('reads the metadata of namespace 0', async () => {
        await verifyReadNamespaceMetadata(endpointUrl);
    });

    it('enforces the limits that it reports', async () => {
        await verifyServerLimits(endpointUrl);
    });

    it('returns BadNodeIdUnknown for an absent node', async () => {
        await verifyReadUnknownNode(endpointUrl);
    });

    it('splits a large read', async () => {
        await verifyLargeRead(endpointUrl);
    });

    it('splits a large subscription', async () => {
        await verifyLargeSubscription(endpointUrl, 1_000);
    });

    it('reads multiple nodes in a single request', async () => {
        await verifyReadMultipleNodes(endpointUrl);
    });

    it('refuses to read nothing', async () => {
        await verifyEmptyRead(await createClientFor(endpointUrl));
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
        await verifyPublishWithoutSubscription(endpointUrl, control);
    });

    it('sends a first message although nothing is monitored', async () => {
        await verifyFirstMessage(endpointUrl);
    });

    it('returns a result for each acknowledgement', async () => {
        await verifyAcknowledgementResults(endpointUrl);
    });

    it('keeps idle subscriptions while the client publishes', async () => {
        await verifyIdleSubscriptionsKept(endpointUrl);
    }, 20_000);

    it('delivers a keep-alive when no data changed', async () => {
        await verifyKeepAlive(endpointUrl);
    }, 20_000);
});

describe('monitored items', () => {
    it('are refused if they are invalid', async () => {
        await verifyInvalidItems(endpointUrl);
    });

    it.each([true, false])('mark lost values if their queue is full (discardOldest: %s)', async (discardOldest) => {
        await verifyQueueOverflow(endpointUrl, discardOldest);
    }, 20_000);

    it('follow their monitoring mode', async () => {
        await verifyMonitoringModes(endpointUrl);
    }, 20_000);

    it('can be triggered by others', async () => {
        await verifyTriggering(endpointUrl);
    }, 20_000);

    it('have the requested timestamps', async () => {
        await verifyItemTimestamps(endpointUrl);
    }, 20_000);

    it('are listed by the client if the server refuses them', async () => {
        await verifyFailedItems(endpointUrl);
    });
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

    it('reads the configured BuildInfo', async () => {
        await verifyReadBuildInfo(endpointUrl, {
            productName: 'RefServer',
            productUri: 'urn:opcjs:RefServer:product',
            manufacturerName: 'opcjs',
            softwareVersion: '1.2.3',
            buildNumber: '45',
            buildDate: new Date('2026-01-01T00:00:00Z'),
        });
    });

    it('reads when and why the server shuts down', async () => {
        await verifyReadShutdownAnnouncement(endpointUrl, setServerState);
    });

    it('reconnects at the estimated return time', async () => {
        await verifyReconnectAfterShutdown(endpointUrl, setServerState, { hasEstimate: true });
    }, 20_000);

    it('reconnects after the configured delay if the server knows no return time', async () => {
        await verifyReconnectAfterShutdown(endpointUrl, setServerState, { hasEstimate: false });
    }, 20_000);
});

describe('common address space', () => {
    it('exposes the common address space on the opcjs RefServer', async () => {
        const client = await createClient();

        await verifyCommonAddressSpaceOf(client, { diagnosticInfo: 'refused' });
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

describe('callMethod', () => {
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

describe('subscribeEvent', () => {
    it('receives ordered condition refresh events with default fields', async () => {
        await verifyConditionRefreshEvents(await createClient());
    }, 15_000);
});

if (hasTcpSockets) {
    describeTcp({ endpointUrl: 'opc.tcp://localhost:62560/RefServer', control, policies: allPolicies, proxyPort: 62565 });
    describeTcpRejections({
        strictEndpointUrl: 'opc.tcp://localhost:62561/RefServer',
        webSocketAddress: 'opc.tcp://localhost:62550/RefServer',
        control,
        policies: allPolicies,
    });
}
