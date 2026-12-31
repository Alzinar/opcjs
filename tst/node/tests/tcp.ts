/**
 * Suites for `opcjs-client` over TCP (`opc.tcp://`, OPC 10000-6 §7.2), shared by the RefServer test files.
 * Each server is tested in its own file, because files run at the same time and some checks close all
 * sessions of a server.
 *
 * Everything above the transport works like over WebSockets, so this file concentrates on what depends on
 * it: channels, large messages, and the loss of connections. Browsers have no TCP sockets, see
 * `hasTcpSockets` in platform.ts.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChannelClosedError, StatusCode } from 'opcjs-base';
import { type Client, HelloRejectedError } from 'opcjs-client';
import { verifyUntrustedClientRejected } from './clientTrust.js';
import { connectionLosses, verifyConnectWithoutNetwork, verifyConnectionReplaced, verifyRecoveryFromLossDuringLogin, verifySubscriptionResumed } from './connectionLoss.js';
import { verifyEncryptionRequired } from './permissions.js';
import { sendProxyCommand, startConnectionProxy } from './platform.js';
import { countedCall, countedWrite, verifyInterruptedRequestNotRepeated, verifyRequestSentAfterReconnect } from './recovery.js';
import { type allPolicies, securedChannels, verifyAutomaticEndpointSelection, verifySecuredChunks, verifySecuredRead, verifyTokenRenewal } from './securedChannels.js';
import { type ControlCommand, createClientFor, verifyBrowse, verifyEchoLargeByteString, verifyGetEndpoints, verifyIndependentSessions, verifyPublishDataChanges, verifyReadInteger, verifySessionLifecycle } from './shared.js';
import { verifyForcedDisconnect } from './unresponsiveServer.js';

type SecurityPolicies = typeof allPolicies;

type TcpServer = {
    endpointUrl: string;
    control: ControlCommand;
    policies: SecurityPolicies;
    /** Port of the proxy that loses connections (see connectionProxy.ts). */
    proxyPort: number;
};

/** Registers the suites for a server. */
export function describeTcp({ endpointUrl, control, policies, proxyPort }: TcpServer): void {
    describe('over TCP', () => {
        const createClient = (): Promise<Client> => createClientFor(endpointUrl);

        describe('without security', () => {
            it('discovers the endpoints, including the ones for TCP', async () => {
                const client = await createClient();
                await verifyGetEndpoints(client, endpointUrl);

                const profileUris = (await client.getEndpoints())
                    .filter((endpoint) => endpoint.endpointUrl?.startsWith('opc.tcp://'))
                    .map((endpoint) => endpoint.transportProfileUri);
                expect(new Set(profileUris)).toEqual(
                    new Set(['http://opcfoundation.org/UA-Profile/Transport/uatcp-uasc-uabinary']),
                );
            });

            it('reads a value', async () => {
                await verifyReadInteger(await createClient());
            });

            // Not every server applies the restriction to WebSockets, which are encrypted by TLS.
            it('cannot access a node that requires encryption, unlike with it', async () => {
                await verifyEncryptionRequired(endpointUrl);
            });

            it('browses the address space', async () => {
                await verifyBrowse(await createClient());
            }, 30_000);

            it('transfers a message that spans several chunks', async () => {
                await verifyEchoLargeByteString(await createClient());
            }, 30_000);

            it('delivers data changes', async () => {
                await verifyPublishDataChanges(endpointUrl);
            }, 20_000);

            it('creates, activates and closes a session', async () => {
                await verifySessionLifecycle(endpointUrl, control);
            });

            it('serves multiple independent sessions', async () => {
                await verifyIndependentSessions(endpointUrl);
            });

            it('drops the connection on a forced disconnect', async () => {
                await verifyForcedDisconnect(endpointUrl, control);
            });
        });

        describe.each(securedChannels(policies))('%s', (_channel, settings) => {
            it('reads a value', async () => {
                await verifySecuredRead(endpointUrl, settings);
            });

            it('writes and reads a value that spans several chunks', async () => {
                await verifySecuredChunks(endpointUrl, settings);
            }, 20_000);
        });

        it('keeps working when the security token is renewed', async () => {
            const [[, settings]] = securedChannels(policies);
            await verifyTokenRenewal(endpointUrl, settings);
        }, 40_000);

        it('selects a secured endpoint when the client does not allow SecurityPolicy None', async () => {
            await verifyAutomaticEndpointSelection(endpointUrl);
        });

        describe('connection loss', () => {
            beforeAll(() => startConnectionProxy(proxyPort, Number(new URL(endpointUrl).port)));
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
                await verifyConnectWithoutNetwork(endpointUrl, proxyPort, control);
            }, 20_000);

            const countedRequests = [['write()', countedWrite], ['callMethod()', countedCall]] as const;

            it.each(countedRequests)('does not repeat %s if the server may have executed it', async (_name, request) => {
                await verifyInterruptedRequestNotRepeated(endpointUrl, proxyPort, control, request);
            }, 20_000);

            it.each(countedRequests)('makes %s wait for the new connection if it was not sent yet', async (_name, request) => {
                await verifyRequestSentAfterReconnect(endpointUrl, proxyPort, control, request);
            }, 20_000);
        });
    });
}

/** Registers the suites that need a server with a trust list, or none. */
export function describeTcpRejections({ strictEndpointUrl, webSocketAddress, control, policies }: {
    /** Server that only accepts trusted clients. */
    strictEndpointUrl: string;
    /** `opc.tcp://` URL with the port of a WebSocket server. */
    webSocketAddress: string;
    control: ControlCommand;
    policies: SecurityPolicies;
}): void {
    describe('client certificate over TCP', () => {
        it.each(securedChannels(policies))('is rejected for %s until the server trusts it', async (_name, settings) => {
            await verifyUntrustedClientRejected(strictEndpointUrl, settings, control);
        }, 20_000);
    });

    describe('TCP address without an OPC UA server', () => {
        it('makes connect() fail if nobody listens there', async () => {
            const client = await createClientFor('opc.tcp://localhost:62566/RefServer');
            await expect(client.connect()).rejects.toBeInstanceOf(ChannelClosedError);
            await client.disconnect();
        }, 40_000);

        it('makes connect() fail if a WebSocket server listens there', async () => {
            // It answers with an HTTP error, or closes the connection without an answer.
            const client = await createClientFor(webSocketAddress);
            const error: unknown = await client.connect().catch((reason: unknown) => reason);
            expect(error).toBeInstanceOf(Error);
            expect(error).not.toBeInstanceOf(HelloRejectedError);
            expect((error as { statusCode?: number }).statusCode).not.toBe(StatusCode.Good);
            await client.disconnect();
        }, 40_000);
    });
}
