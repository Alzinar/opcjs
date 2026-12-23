/**
 * Integration test – trusted clients and encrypted user tokens against ref/uaNet/SecurityRefServer,
 * which uses version 2 of the UA-.NETStandard stack. See ref/README.md for the reason.
 */

import { describe, it } from 'vitest';
import { MessageSecurityModeEnum } from 'opcjs-base';
import { securedModes } from './basic256Sha256.js';
import { verifyUntrustedClientRejected } from './clientTrust.js';
import { verifyIssuedToken, verifyLongPassword } from './encryptedSecrets.js';
import { GIVE_UP_TIMEOUT_MS, verifyUnknownEndpointUrl } from './helloRejection.js';
import { sendControlCommandTcp } from './platform.js';

const endpointUrl = 'opc.wss://localhost:62551/SecurityRefServer';
const controlPort = 62552;

async function control(line: string): Promise<string> {
    return sendControlCommandTcp(controlPort, line);
}

describe.each(securedModes)('client certificate with %s', (_name, mode) => {
    it('is rejected until the server trusts it', async () => {
        await verifyUntrustedClientRejected(endpointUrl, mode, control, 5);
    }, 20_000);
});

describe('rejected Hello message', () => {
    it('makes the client give up', async () => {
        // The server only knows its URL with the scheme opc.wss.
        await verifyUnknownEndpointUrl(endpointUrl.replace('opc.wss:', 'wss:'));
    }, GIVE_UP_TIMEOUT_MS);
});

describe.each([['None', MessageSecurityModeEnum.None], ...securedModes] as const)(
    'encrypted user token on a channel with %s',
    (_name, mode) => {
        it('accepts a password of more than 64 bytes', async () => {
            await verifyLongPassword(endpointUrl, mode, control);
        }, 20_000);

        it('accepts an issued token', async () => {
            await verifyIssuedToken(endpointUrl, mode, control);
        }, 20_000);
    },
);
