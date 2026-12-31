/**
 * What users may do depends on their roles and on the security of the channel (OPC 10000-3 §4.9, §5.2.9 to
 * §5.2.11). All RefServers have the same nodes in the folder `Permissions`, see ref/README.md.
 */

import { AccessRestrictionFlags, MessageSecurityModeEnum, NodeId, PermissionFlags, ServiceError, StatusCode, WellKnownRoles, uaInt32 } from 'opcjs-base';
import { type Client, SECURITY_POLICY_BASIC256SHA256_URI, UserIdentity } from 'opcjs-client';
import { expect, vi } from 'vitest';
import { discoverEndpoint } from './securedChannels.js';
import { createClientFor } from './shared.js';

const id = (name: string): NodeId => NodeId.newString(2, name);
const FOLDER = id('Permissions');
const PROTECTED = id('Protected_Int32');
const HIDDEN = id('Hidden_Int32');
const ENCRYPTED = id('Encrypted_Int32');
const PROTECTED_METHOD = id('Permissions.Protected');
const { Browse, Call, Read, ReadRolePermissions, Write } = PermissionFlags;
const { Good, BadSecurityModeInsufficient, BadUserAccessDenied } = StatusCode;

export type Credentials = { userName: string; password: string };

const toIdentity = ({ userName, password }: Credentials): UserIdentity => UserIdentity.newWithUserName(userName, password);

async function withClient(client: Client, action: (client: Client) => Promise<void>): Promise<void> {
    try {
        await client.connect();
        await action(client);
    } finally {
        await client.disconnect();
    }
}

async function getAccess(client: Client): Promise<Record<string, unknown>> {
    const [read, readHidden] = await client.read([PROTECTED, HIDDEN]);
    const { statusCode: call } = await client.callMethod(FOLDER, PROTECTED_METHOD);
    const browsed = await client.browse(FOLDER);
    return {
        read: read?.statusCode,
        readHidden: readHidden?.statusCode,
        write: await client.write(PROTECTED, uaInt32(42)),
        call,
        names: browsed.map(({ browseName }) => browseName.name).sort(),
    };
}

const ANONYMOUS_ACCESS = {
    read: BadUserAccessDenied,
    readHidden: BadUserAccessDenied,
    write: BadUserAccessDenied,
    call: BadUserAccessDenied,
    names: ['Encrypted_Int32', 'Protected', 'Protected_Int32'],
};
const OPERATOR_ACCESS = {
    read: Good,
    readHidden: Good,
    write: Good,
    call: Good,
    names: ['Encrypted_Int32', 'Hidden_Int32', 'Protected', 'Protected_Int32'],
};

/** The access follows the user of the session, also when the user changes. */
export async function verifyAccessOfRoles(endpointUrl: string, operator: Credentials): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        expect(await getAccess(client)).toEqual(ANONYMOUS_ACCESS);
        await client.impersonate(toIdentity(operator));
        expect(await getAccess(client)).toEqual(OPERATOR_ACCESS);
        await client.impersonate(UserIdentity.newAnonymous());
        expect(await getAccess(client)).toEqual(ANONYMOUS_ACCESS);
    });
}

/** `getPermissions()` tells beforehand what the user may do. */
export async function verifyGetPermissions(endpointUrl: string, operator: Credentials): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        expect(await client.getPermissions(PROTECTED)).toMatchObject({ userPermissions: Browse, userAccessLevel: 0 });
        expect(await client.getPermissions(PROTECTED_METHOD)).toMatchObject({ userPermissions: Browse, isUserExecutable: false });
        expect((await client.getPermissions(PROTECTED)).rolePermissions).toBeUndefined();
        const hidden = client.getPermissions(HIDDEN);
        await expect(hidden).rejects.toBeInstanceOf(ServiceError);
        await expect(hidden).rejects.toMatchObject({ statusCode: BadUserAccessDenied });

        await client.impersonate(toIdentity(operator));
        expect(await client.getPermissions(PROTECTED)).toMatchObject({ userPermissions: Browse | Read | Write, userAccessLevel: 3 });
        expect(await client.getPermissions(PROTECTED_METHOD)).toMatchObject({ userPermissions: Browse | Call, isUserExecutable: true });
        expect(await client.getPermissions(HIDDEN)).toMatchObject({ userPermissions: Browse | Read });
    });
}

/** The client can find out why it cannot read a value. uaNet1 hides that as well. */
export async function verifyReadAccessRestrictions(endpointUrl: string): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        expect((await client.getPermissions(ENCRYPTED)).accessRestrictions).toBe(AccessRestrictionFlags.EncryptionRequired);
    });
}

/** `browse()` does not pretend that a node without permission has no children. */
export async function verifyBrowseHiddenNode(endpointUrl: string): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        await expect(client.browse(HIDDEN)).rejects.toMatchObject({ statusCode: BadUserAccessDenied });
    });
}

/** A node can require a channel that encrypts, whoever the user is. */
export async function verifyEncryptionRequired(endpointUrl: string): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        expect((await client.read([ENCRYPTED]))[0]?.statusCode).toBe(BadSecurityModeInsufficient);
        expect(await client.write(ENCRYPTED, uaInt32(42))).toBe(BadSecurityModeInsufficient);
    });
    const { Sign, SignAndEncrypt } = MessageSecurityModeEnum;
    for (const [mode, statusCode] of [[Sign, BadSecurityModeInsufficient], [SignAndEncrypt, Good]] as const) {
        const client = await createClientFor(endpointUrl);
        try {
            await client.connect(await discoverEndpoint(client, endpointUrl, { policyUri: SECURITY_POLICY_BASIC256SHA256_URI, mode }));
            expect((await client.read([ENCRYPTED]))[0]?.statusCode).toBe(statusCode);
        } finally {
            await client.disconnect();
        }
    }
}

/** A user without a special role has the permissions of AuthenticatedUser, and an administrator sees those of all roles. */
export async function verifyPlainUserAndAdministrator(endpointUrl: string, user: Credentials, administrator: Credentials): Promise<void> {
    await withClient(await createClientFor(endpointUrl, undefined, toIdentity(user)), async (client) => {
        expect(await getAccess(client)).toEqual({ ...OPERATOR_ACCESS, write: BadUserAccessDenied, call: BadUserAccessDenied });
    });
    await withClient(await createClientFor(endpointUrl, undefined, toIdentity(administrator)), async (client) => {
        const { rolePermissions = [] } = await client.getPermissions(PROTECTED);
        expect(rolePermissions.map(({ roleId, permissions }) => [roleId.toString(), permissions])).toEqual([
            [WellKnownRoles.Anonymous.toString(), Browse],
            [WellKnownRoles.AuthenticatedUser.toString(), Browse | Read],
            [WellKnownRoles.Operator.toString(), Browse | Read | Write],
            [WellKnownRoles.SecurityAdmin.toString(), Browse | ReadRolePermissions],
        ]);
    });
}

/** Without own permissions, a node has those of its namespace. */
export async function verifyNamespacePermissions(endpointUrl: string): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        const { userPermissions = 0, accessRestrictions } = await client.getPermissions(id('Integer'));
        expect(userPermissions & (Browse | Read | Write | Call)).toBe(Browse | Read | Write | Call);
        expect(accessRestrictions).toBe(0);
    });
}

/** Subscriptions report values as long as the user may read them. */
export async function verifySubscriptionFollowsUser(endpointUrl: string, operator: Credentials): Promise<void> {
    await withClient(await createClientFor(endpointUrl), async (client) => {
        const received: number[] = [];
        await client.subscribe([PROTECTED], (updates) => received.push(...updates.map(({ statusCode }) => statusCode ?? Good)), {
            requestedPublishingInterval: 100,
        });
        const expectReceived = (expected: number[]) => vi.waitFor(() => expect(received).toEqual(expected), { timeout: 5_000 });
        await expectReceived([BadUserAccessDenied]);
        await client.impersonate(toIdentity(operator));
        await expectReceived([BadUserAccessDenied, Good]);
        await client.impersonate(UserIdentity.newAnonymous());
        await expectReceived([BadUserAccessDenied, Good, BadUserAccessDenied]);
    });
}
