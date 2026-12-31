/**
 * Assertions for servers that only accept clients whose certificate they trust
 * (OPC 10000-4 §6.1.3, OPC 10000-6 §6.7.7), shared by the RefServer test files.
 */

import { expect } from 'vitest';
import type { Client } from 'opcjs-client';
import {
    type CertificateKeyType, ChannelClosedError, EndpointDescription, findSecurityPolicy, type ICertificateStore, NodeId,
    SecureChannelError, StatusCode,
} from 'opcjs-base';
import { type ChannelSettings, discoverEndpoint } from './securedChannels.js';
import { createTemporaryCertificateStore } from './platform.js';
import { type ControlCommand, createClientFor } from './shared.js';

/** `Server/ServerStatus/State`, which every server provides. */
const serverState = NodeId.newNumeric(0, 2259);

/** Runs `check` with a certificate store that holds a new certificate, unknown to every server. */
export async function withNewClientCertificate(
    check: (store: ICertificateStore) => Promise<void>,
    keyType?: CertificateKeyType,
): Promise<void> {
    const { store, dispose } = await createTemporaryCertificateStore('trust');
    try {
        await store.generateOwn({ applicationUri: 'urn:opcjs:RefClient', commonName: 'RefClient' }, keyType);
        await check(store);
    } finally {
        await dispose();
    }
}

/** Pause between two attempts to receive an Error message. */
const RETRY_DELAY_MS = 20;

function wait(durationMs: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, durationMs));
}

/** Adds the certificate of a client to the trust list of the server. */
export async function trustClient(
    store: ICertificateStore,
    control: ControlCommand,
    keyType?: CertificateKeyType,
): Promise<void> {
    const certificate = (await store.getOwn(keyType))!.certificate;
    await control(`TrustClient ${btoa(String.fromCharCode(...certificate))}`);
}

export async function expectServerStateReadable(client: Client): Promise<void> {
    const [result] = await client.read([serverState]);
    expect(result?.statusCode).toBe(StatusCode.Good);
}

/** Returns the endpoint with the address of a relay in front of the server, which does not know it. */
function addressAs(endpoint: EndpointDescription, endpointUrl: string): EndpointDescription {
    return new URL(endpoint.endpointUrl ?? '').port === new URL(endpointUrl).port
        ? endpoint
        // A copy, since the client compares the discovered endpoints with those of the Session.
        : Object.assign(new EndpointDescription(), endpoint, { endpointUrl });
}

/**
 * A server must not open a channel to a client whose certificate it does not trust, and reports
 * nothing but Bad_SecurityChecksFailed. The same client is accepted once it is trusted.
 *
 * @param options.retryForMs - How long to repeat the attempt until the status code is received. Needed for a
 * server that aborts the connection right after its Error message, which then often gets lost on the way.
 * @param options.isErrorOptional - For a server that loses nearly all of these messages: the client only has
 * to be refused.
 */
export async function verifyUntrustedClientRejected(
    endpointUrl: string,
    settings: ChannelSettings,
    control: ControlCommand,
    { retryForMs = 0, isErrorOptional = false }: { retryForMs?: number; isErrorOptional?: boolean } = {},
): Promise<void> {
    const keyType = findSecurityPolicy(settings.policyUri)?.certificateKeyType;
    await withNewClientCertificate(async (store) => {
        const client = await createClientFor(endpointUrl, (configuration) => {
            configuration.securityConfiguration = { certificateStore: store };
        });
        // Discovery needs no security, so it works for untrusted clients, too.
        const endpoint = addressAs(await discoverEndpoint(client, endpointUrl, settings), endpointUrl);

        const connectRejected = async (): Promise<unknown> => {
            const error: unknown = await client.connect(endpoint).then(() => undefined, (reason: unknown) => reason);
            expect(error).toBeInstanceOf(Error);
            return error;
        };
        const retryUntil = performance.now() + retryForMs;
        let rejection = await connectRejected();
        while (rejection instanceof ChannelClosedError && performance.now() < retryUntil) {
            await wait(RETRY_DELAY_MS);
            rejection = await connectRejected();
        }
        if (!isErrorOptional || !(rejection instanceof ChannelClosedError)) {
            expect(rejection).toBeInstanceOf(SecureChannelError);
            expect((rejection as SecureChannelError).statusCode).toBe(StatusCode.BadSecurityChecksFailed);
        }

        await trustClient(store, control, keyType);
        // Connects twice, as the server has to accept every new channel of the client.
        for (let connection = 0; connection < 2; connection++) {
            try {
                await client.connect(endpoint);
                await expectServerStateReadable(client);
            } finally {
                await client.disconnect();
            }
        }
    }, keyType);
}
