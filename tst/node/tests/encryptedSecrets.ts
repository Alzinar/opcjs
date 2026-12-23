/**
 * Assertions for secrets in the RsaEncryptedSecret format: issued tokens and passwords of more than
 * 64 bytes (OPC 10000-4 §7.40.2.4, §7.40.4 and §7.40.6).
 */

import { expect } from 'vitest';
import { type Client, type IssuerConfiguration, IssuerToken, UserIdentity } from 'opcjs-client';
import { type EndpointDescription, MessageSecurityModeEnum, ServiceError, StatusCode, UserTokenTypeEnum } from 'opcjs-base';
import { discoverEndpoint, isWebSocketEndpoint } from './basic256Sha256.js';
import { expectServerStateReadable, trustClient, withNewClientCertificate } from './clientTrust.js';
import { type ControlCommand, createClientFor } from './shared.js';

const LONG_PASSWORD_LENGTH = 100;

/** Finds the endpoint for `mode`, and checks that it demands encryption for tokens of the given type. */
async function discoverTokenEndpoint(
    client: Client,
    mode: MessageSecurityModeEnum,
    tokenType: UserTokenTypeEnum,
): Promise<EndpointDescription> {
    const endpoint = mode === MessageSecurityModeEnum.None
        ? (await client.getEndpoints()).find((candidate) => candidate.securityMode === mode && isWebSocketEndpoint(candidate))
        : await discoverEndpoint(client, mode);
    const tokenPolicy = endpoint?.userIdentityTokens?.find((policy) => policy.tokenType === tokenType);
    expect(tokenPolicy?.securityPolicyUri).toMatch(/#Basic256Sha256$/);
    return endpoint!;
}

/** Closes the connection of the client without closing its Session, as a network failure would. */
function dropConnection(client: Client): void {
    (client as unknown as { ws: { close(): void } }).ws.close();
}

/** The server accepts `valid`, also after a reconnect, and rejects `invalid` with one of `statusCodes`. */
async function verifyIdentities(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    control: ControlCommand,
    { valid, invalid, statusCodes }: { valid: UserIdentity; invalid: UserIdentity; statusCodes: StatusCode[] },
): Promise<void> {
    await withNewClientCertificate(async (store) => {
        await trustClient(store, control);
        const createClient = (identity: UserIdentity) => createClientFor(endpointUrl, (configuration) => {
            configuration.securityConfiguration = { certificateStore: store };
        }, identity);

        const rejected = await createClient(invalid);
        const endpoint = await discoverTokenEndpoint(rejected, mode, valid.getTokenType());
        const rejection: unknown = await rejected.connect(endpoint).then(() => undefined, (error: unknown) => error);
        expect(rejection).toBeInstanceOf(ServiceError);
        expect(statusCodes).toContain((rejection as ServiceError).statusCode);

        const client = await createClient(valid);
        try {
            await client.connect(endpoint);
            await expectServerStateReadable(client);
            const sessionId = client.getSession().getSessionId();

            // Activates the same Session again, with the secret encrypted for the new server nonce.
            dropConnection(client);
            await expectServerStateReadable(client);
            expect(client.getSession().getSessionId()).toBe(sessionId);
        } finally {
            await client.disconnect();
        }
    });
}

/** Logs in with a password that does not fit the legacy format. */
export async function verifyLongPassword(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    control: ControlCommand,
): Promise<void> {
    const password = await control(`CreateUser longPassword ${LONG_PASSWORD_LENGTH}`);
    expect(password).toHaveLength(LONG_PASSWORD_LENGTH);
    await verifyIdentities(endpointUrl, mode, control, {
        valid: UserIdentity.newWithUserName('longPassword', password),
        invalid: UserIdentity.newWithUserName('longPassword', `${password.slice(1)}x`),
        statusCodes: [StatusCode.BadUserAccessDenied, StatusCode.BadIdentityTokenRejected],
    });
}

/** Logs in with a JSON Web Token. */
export async function verifyIssuedToken(
    endpointUrl: string,
    mode: MessageSecurityModeEnum,
    control: ControlCommand,
): Promise<void> {
    const token = await control('IssueToken');
    let issuer: IssuerConfiguration | undefined;
    const createIdentity = (accessToken: string) => UserIdentity.newWithIssuerToken(async (configuration) => {
        issuer = configuration;
        return new IssuerToken(accessToken);
    });
    await verifyIdentities(endpointUrl, mode, control, {
        valid: createIdentity(token),
        invalid: createIdentity(`${token}x`),
        statusCodes: [StatusCode.BadIdentityTokenRejected],
    });
    // The parameters to request a token are taken from the UserTokenPolicy.
    expect(issuer?.resourceId).toBe('urn:localhost:opcjs:RefServer');
    expect(issuer?.requestTypes).toEqual(['authorization_code']);
}
