/**
 * Integration test – Discovery Client Configure Endpoint conformance unit
 * (OPC UA Part 4, §5.4.3) and read-Integer interop check against the uaNet2
 * RefServer (ref/uaNet2/RefServer), which uses version 2.0 of the UA-.NETStandard stack.
 *
 * The server is started automatically by the global setup (globalSetup.ts)
 * before Vitest executes any test in this suite.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'opcjs-client';
import { StatusCode, TimestampsToReturnEnum } from 'opcjs-base';
import { isBusyCommand } from './busyCommands.js';
import { verifyUntrustedClientRejected } from './clientTrust.js';
import { connectionLosses, verifyConnectWithoutNetwork, verifyConnectionReplaced, verifyRecoveryFromLossDuringLogin, verifySubscriptionResumed } from './connectionLoss.js';
import { verifyDiagnosticsOfClosedSession, verifyReturnDiagnostics, verifySecurityDiagnostics, verifyServerDiagnostics } from './diagnostics.js';
import { unsecuredChannel, verifyIssuedToken, verifyLongPassword } from './encryptedSecrets.js';
import { GIVE_UP_TIMEOUT_MS, verifyClientGivesUp, verifyClientGivesUpReconnecting, verifyReconnectAfterRejections, verifyUnknownEndpointUrl } from './helloRejection.js';
import { verifyFailedItems, verifyInvalidItems, verifyItemTimestamps, verifyMonitoringModes, verifyQueueOverflow, verifyTriggering } from './monitoredItems.js';
import { type Credentials, verifyAccessOfRoles, verifyBrowseHiddenNode, verifyGetPermissions, verifyReadAccessRestrictions } from './permissions.js';
import { countedCall, countedWrite, verifyInterruptedRequestNotRepeated, verifyLostSubscriptionsRestored, verifyRecoveryFromSessionLimit, verifyRefusedLoginReported, verifyRejectedHelloReported, verifyRequestSentAfterReconnect } from './recovery.js';
import { type ChannelSettings, interoperableAesGcmPolicies, rsaPolicies, securedChannels, verifyAutomaticEndpointSelection, verifySecuredChunks, verifySecuredRead, verifySecuredReconnect, verifySecuredUserName, verifyTokenRenewal, verifyUntrustedServerRejected } from './securedChannels.js';
import { verifyCloseUnactivatedSession, verifyInvalidUserTokens, verifySessionClosedAfterReconnect, verifySessionClosedAfterRejectedLogin, verifySingleSessionOfOverlappingCalls } from './sessionClosing.js';
import { verifySubscriptionTransferred, verifyTransferRefused } from './transferSubscriptions.js';
import { verifyConnectTimeout, verifyDeadConnectionReplaced, verifyForcedDisconnect, verifyForcedDisconnectFromSilentServer, verifyRequestTimeout, verifySocketClosedByForcedDisconnect, verifySubscriptionOfDeadConnectionResumed, verifySubscriptionLostWithSession, verifySubscriptionOutlivesRequestTimeout } from './unresponsiveServer.js';
import { createClientFor, verifyBrowse, verifyCallAdd, verifyConditionRefreshEvents, verifyEchoLargeByteString, verifyEchoLocalizedText, verifyEchoLocalizedTextArray, verifyHashRoundTrip, verifyHashStringToMd5, verifyHexToBytes, verifyMd5HashToHex, verifySumDoubleArray, verifyCommonAddressSpaceOf, verifyControlChannel, verifyDetectShutdown, verifyDropConnections, verifyGetEndpoints, verifyImpersonate, verifyReadInteger, verifyReadWriteInt64Array, verifySessionLimit, verifySessionTimeout, verifySubscribeChangingNumber, verifyIndependentSessions, verifyAcknowledgementResults, verifyFirstMessage, verifyIdleSubscriptionsKept, verifyKeepAlive, verifyMonitorUnknownSubscription, verifyPublishDataChanges, verifyPublishWithoutSubscription, verifyLargeRead, verifyLargeSubscription, verifyReadMultipleNodes, verifyEmptyRead, verifyReadCurrentTime, verifyReadEstimatedReturnTime, verifyReadSecondsTillShutdown, verifyReadServerStatus, verifyReadNamespaceArray, verifyReadServerArray, verifyStandardNodeNames, verifyReadUnknownNode, verifySecretAuthenticationTokens, verifySessionLifecycle, verifyTimestampsToReturn } from './shared.js';
import { describeTcp } from './tcp.js';
import { hasTcpSockets, redialsAfterTlsHello, referenceCredentials, sendControlCommandTcp, sendBusyCommand, sendProxyCommand, setServerStateTcp, startBusyEndpoint, startConnectionProxy, downgradeWssToWs, restoreWebSocket } from './platform.js';

const endpointUrl = 'opc.wss://localhost:62557/RefServer/';
// Test-only, localhost-only control listener (see ControlServer.cs in ref/uaNet2/RefServer).
const controlPort = 62558;
// Port of the proxy that loses connections (see connectionProxy.ts).
const proxyPort = 62559;

/** Port of the relay that rejects connections or stops answering on demand (see busyEndpoint.ts). */
const busyPort = 62552;
// The server only knows its URL with the scheme opc.wss.
const busyEndpointUrl = `opc.wss://localhost:${busyPort}/RefServer/`;

async function control(line: string): Promise<string> {
  return sendControlCommandTcp(controlPort, line);
}

/** Control commands for tests that connect through the relay. */
async function busyControl(line: string): Promise<string> {
  return isBusyCommand(line) ? sendBusyCommand(busyPort, line) : control(line);
}

async function createClient(): Promise<Client> {
  return createClientFor(endpointUrl);
}

const refUserName = referenceCredentials.userName;
const refPassword = referenceCredentials.password;

// UA-.NETStandard 2.0 knows ECC_curve25519_AesGcm, but does not support it on any platform; opcjs.test.ts covers it.
const channels = securedChannels([...rsaPolicies, ...interoperableAesGcmPolicies]);

// Runs first: DropConnections also severs connections lingering from earlier tests of this file,
// which would surface as unhandled rejections inside their (already finished) clients.
describe('drop connections', () => {
  it('drops open connections of the uaNet2 RefServer', async () => {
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

  it.skipIf(!refUserName || !refPassword)('accepts a user name and password', async () => {
    await verifySecuredUserName(endpointUrl, settings, refUserName ?? '', refPassword ?? '');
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
    await control('RequireTrustedClients on');
    try {
      await verifyUntrustedClientRejected(endpointUrl, settings, control, { retryForMs: 10_000 });
    } finally {
      // The other tests use clients that the server does not know.
      await control('RequireTrustedClients off');
    }
  }, 20_000);
});

describe.each<[string, ChannelSettings]>([['None', unsecuredChannel], ...channels])(
  'encrypted user token on a channel with %s',
  (_name, settings) => {
    it('accepts a password of more than 64 bytes', async () => {
      await verifyLongPassword(endpointUrl, settings, control);
    }, 20_000);

    it('accepts an issued token', async () => {
      await verifyIssuedToken(endpointUrl, settings, control);
    }, 20_000);
  },
);

describe('rejected Hello message', () => {
  it('makes the client give up', async () => {
    // The server only knows its URL with the scheme opc.wss.
    await verifyUnknownEndpointUrl(endpointUrl.replace('opc.wss:', 'wss:'));
  }, GIVE_UP_TIMEOUT_MS);
});

describe('getEndpoints', () => {
  it('discovers the endpoints exposed by the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifyGetEndpoints(client, endpointUrl);
  });

  it('reads the Integer variable from the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifyReadInteger(client);
  });

  // The server returns its endpoints with a trailing slash.
  it('connects with an endpoint URL without a trailing slash', async () => {
    await verifyReadInteger(await createClientFor(endpointUrl.replace(/\/$/, '')));
  });
});

describe('impersonate', () => {
  it.skipIf(!refUserName || !refPassword)('rejects bad credentials and reconnects with the configured identity', async () => {
    if (!refUserName || !refPassword) {
      throw new Error('Impersonation test credentials are not configured.');
    }
    await verifyImpersonate(await createClient(), refUserName, refPassword);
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
});

describe('diagnostics', () => {
  it('follow what a client does', async () => {
    await verifyServerDiagnostics(endpointUrl, await createUser('admin'));
  });

  it('do not contain closed sessions', async () => {
    await verifyDiagnosticsOfClosedSession(endpointUrl, await createUser('admin'));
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
    // Without credentials, the server does not offer user names, which the client notices on its own.
    await verifySessionClosedAfterRejectedLogin(endpointUrl, control, refUserName && refPassword
      ? { statusCode: StatusCode.BadIdentityTokenRejected }
      : { message: expect.stringContaining('not supported by server') });
  });

  it('can be closed before its activation, but only from its own channel', async () => {
    await verifyCloseUnactivatedSession(endpointUrl, control, StatusCode.BadSessionIdInvalid);
  });

  it('is not activated with an invalid user identity token', async () => {
    await verifyInvalidUserTokens(endpointUrl, {
      'malformed userName': StatusCode.BadDecodingError,
      'malformed anonymous': StatusCode.BadDecodingError,
    });
  });
});

describe('connection loss', () => {
  beforeAll(() => startConnectionProxy(proxyPort, 62557));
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

  it.each([
    ['write()', countedWrite],
    ['callMethod()', countedCall],
  ])('does not repeat %s if the server may have executed it', async (_name, request) => {
    await verifyInterruptedRequestNotRepeated(endpointUrl, proxyPort, control, request);
  }, 20_000);

  it.each([
    ['write()', countedWrite],
    ['callMethod()', countedCall],
  ])('makes %s wait for the new connection if it was not sent yet', async (_name, request) => {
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

  it('creates subscriptions again that ended with their session', async () => {
    await verifyLostSubscriptionsRestored(endpointUrl, control);
  }, 20_000);
});

// The relay in busyEndpoint.ts pretends that the server has problems.
describe('busy or silent server', () => {
  beforeAll(async () => {
    await startBusyEndpoint(busyPort, endpointUrl.replace(/^(opc\.)?wss:/, 'wss:'));
    downgradeWssToWs();
  });
  afterAll(async () => {
    restoreWebSocket();
    await sendBusyCommand(busyPort, 'Stop');
  });

  it('makes the client give up after 10 rejected Hello messages', async () => {
    await verifyClientGivesUp(busyEndpointUrl, busyControl);
  }, GIVE_UP_TIMEOUT_MS);

  it('makes the client give up reconnecting after 10 rejected Hello messages', async () => {
    await verifyClientGivesUpReconnecting(busyEndpointUrl, busyControl);
  }, GIVE_UP_TIMEOUT_MS);

  it('does not prevent a reconnect once the server accepts connections again', async () => {
    await verifyReconnectAfterRejections(busyEndpointUrl, busyControl);
  }, 20_000);

  it('ends the reconnecting after 10 rejected Hello messages, which is reported', async () => {
    await verifyRejectedHelloReported(busyEndpointUrl, busyControl);
  }, GIVE_UP_TIMEOUT_MS);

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

  it('does not delay a forced disconnect', async () => {
    await verifyForcedDisconnectFromSilentServer(busyEndpointUrl, busyControl);
  });

  it('does not keep the WebSocket open after a forced disconnect', async () => {
    await verifySocketClosedByForcedDisconnect(busyEndpointUrl, busyControl);
  });
});

describe('request timeout', () => {
  it('does not apply to waiting for notifications', async () => {
    await verifySubscriptionOutlivesRequestTimeout(endpointUrl, control);
  }, 20_000);
});

describe('lost session', () => {
  it('does not make the client reconnect repeatedly because of its subscriptions', async () => {
    await verifySubscriptionLostWithSession(endpointUrl, control);
  }, 20_000);
});

describe('forced disconnect', () => {
  it('drops the connection without waiting for the server', async () => {
    await verifyForcedDisconnect(endpointUrl, control);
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
    await verifyStandardNodeNames(endpointUrl);
  });

  it('returns BadNodeIdUnknown for an absent node', async () => {
    await verifyReadUnknownNode(endpointUrl);
  });

  it('splits a large read', async () => {
    await verifyLargeRead(endpointUrl);
  });

  it('splits a large subscription', async () => {
    await verifyLargeSubscription(endpointUrl);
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
  it('writes and reads back an Int64 array on the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifyReadWriteInt64Array(client);
  });
});

describe('subscribe', () => {
  it('receives changing values for the Integer variable from the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifySubscribeChangingNumber(client);
  }, 15_000);
});

describe('detect shutdown', () => {
  it('detects a server shutdown announcement and reconnects afterwards', async () => {
    const client = await createClientFor(endpointUrl, (configuration) => {
      // Poll far faster than the 25 s production default so the test doesn't have to
      // wait that long for the keep-alive read to observe the shutdown. uaNet2
      // rejects every request while it shuts down, so the client cannot read the
      // EstimatedReturnTime and falls back to shutdownReconnectDelayMs; shrink that too.
      configuration.keepAliveIntervalMs = 200;
      configuration.minReconnectDelayMs = 100;
      configuration.shutdownReconnectDelayMs = 200;
    });

    await verifyDetectShutdown(client, (state, estimatedReturnTime) => setServerStateTcp(controlPort, state, estimatedReturnTime));
  }, 20_000);
});

describe('common address space', () => {
  it('exposes the common address space on the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifyCommonAddressSpaceOf(client, { diagnosticInfo: 'missing' });
  }, 30_000);
});

describe('control channel', () => {
  it('tracks sessions, adds namespaces and closes sessions of the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifyControlChannel(client, control);
  }, 30_000);

  it('rejects sessions above the limit set via SetMaxSessions on the uaNet2 RefServer', async () => {
    await verifySessionLimit(createClient, control);
  }, 30_000);

  it('expires idle sessions after the timeout set via SetMaxSessionTimeout on the uaNet2 RefServer', async () => {
    const client = await createClient();

    await verifySessionTimeout(client, control);
  }, 40_000);
});

describe('browse', () => {
  it('browses Root, Types recursively and a leaf variable on the uaNet2 RefServer', async () => {
    await verifyBrowse(await createClient());
    // More than 3000 requests one after another, which take 20 to 30 s in Chromium.
  }, 90_000);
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
  describeTcp({ endpointUrl: 'opc.tcp://localhost:62556/RefServer', control, policies: [...rsaPolicies, ...interoperableAesGcmPolicies], proxyPort: 62564 });
}
