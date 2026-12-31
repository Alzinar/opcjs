/**
 * Assertions for the protection of passwords against being guessed (OPC 10000-4 §5.7.3.1 and §7.40.2.1).
 */

import { expect, vi } from 'vitest';
import { UserIdentity } from 'opcjs-client';
import { type ICertificateStore, StatusCode } from 'opcjs-base';
import { expectServerStateReadable, withNewClientCertificate } from './clientTrust.js';
import { basic256Sha256Encrypted, discoverEndpoint } from './securedChannels.js';
import { type ControlCommand, createClientFor } from './shared.js';

const LOCKOUT_MS = 3_000;
/** Failures and duration that do not get in the way of other tests. */
const NO_LOCKOUT = 'SetLoginLockout 1000000 60000';

/** Returns the status code of a login on a new secured channel. */
async function login(endpointUrl: string, store: ICertificateStore, userName: string, password: string): Promise<StatusCode> {
    const client = await createClientFor(endpointUrl, (configuration) => {
        configuration.securityConfiguration = { certificateStore: store };
    }, UserIdentity.newWithUserName(userName, password));
    try {
        await client.connect(await discoverEndpoint(client, endpointUrl, basic256Sha256Encrypted));
        await expectServerStateReadable(client);
        return StatusCode.Good;
    } catch (error) {
        const { statusCode } = error as { statusCode?: StatusCode };
        if (statusCode === undefined) throw error;
        return statusCode;
    } finally {
        await client.disconnect();
    }
}

/**
 * After repeated failures, even the right password is refused for a while. Clients with another
 * certificate are not affected.
 */
export async function verifyLoginLockout(endpointUrl: string, control: ControlCommand): Promise<void> {
    const { Good, BadUserAccessDenied } = StatusCode;
    const userName = 'lockout';
    const password = await control(`CreateUser ${userName} 20`);
    await control(`SetLoginLockout 2 ${LOCKOUT_MS}`);
    try {
        await withNewClientCertificate((attacker) => withNewClientCertificate(async (stranger) => {
            expect(await login(endpointUrl, attacker, userName, password)).toBe(Good);
            for (let failure = 0; failure < 2; failure++) {
                expect(await login(endpointUrl, attacker, userName, 'wrong')).toBe(BadUserAccessDenied);
            }
            expect(await login(endpointUrl, attacker, userName, password)).toBe(BadUserAccessDenied);
            expect(await login(endpointUrl, stranger, userName, password)).toBe(Good);

            await vi.waitFor(
                async () => expect(await login(endpointUrl, attacker, userName, password)).toBe(Good),
                { timeout: 3 * LOCKOUT_MS, interval: 200 },
            );
        }));
    } finally {
        await control(NO_LOCKOUT);
    }
}
