using System.Text;
using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// Checks with the UA-.NETStandard client that the opcjs RefServer applies the permissions of a node to
/// the roles of the user, and its access restrictions to the channel (OPC 10000-3 §5.2.9 and §5.2.11).
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsPermissionTests(OpcjsServerFixture server)
{
    private const string protectedVariable = "Protected_Int32";
    private const string hiddenVariable = "Hidden_Int32";
    private const string encryptedVariable = "Encrypted_Int32";

    /// <summary>A user name is null for an anonymous session. The server gives the user "operator" that role.</summary>
    [Theory]
    [InlineData(null, false, false, false)]
    [InlineData("netPlainUser", true, false, false)]
    [InlineData("operator", true, true, true)]
    public async Task GrantsAccessByRole(string? userName, bool canRead, bool canWrite, bool canCall)
    {
        using ISession session = await Login(userName);
        try
        {
            Assert.Equal(Expected(canRead), (await Read(session, protectedVariable, Attributes.Value)).StatusCode);
            Assert.Equal(Expected(canWrite), await Write(session, protectedVariable, 42));
            Assert.Equal(Expected(canCall), await Call(session));

            // Permissions only apply to the attribute they are meant for: all of the users may see the node.
            Assert.Equal(StatusCodes.Good, (await Read(session, protectedVariable, Attributes.DisplayName)).StatusCode);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Theory]
    [InlineData(null, false)]
    [InlineData("netPlainUser", true)]
    public async Task HidesNodesThatTheUserMayNotBrowse(string? userName, bool isVisible)
    {
        using ISession session = await Login(userName);
        try
        {
            var folder = new BrowseDescription
            {
                NodeId = Id(session, "Permissions"),
                BrowseDirection = BrowseDirection.Forward,
                ReferenceTypeId = ReferenceTypeIds.HierarchicalReferences,
                IncludeSubtypes = true,
                ResultMask = (uint)BrowseResultMask.All,
            };
            BrowseResponse response = await session.BrowseAsync(null, null, 0, [folder], CancellationToken.None);

            string[] names = [.. response.Results[0].References.ToArray()!.Select(reference => reference.BrowseName.Name!)];
            Assert.Contains(protectedVariable, names);
            Assert.Equal(isVisible, names.Contains(hiddenVariable));
            Assert.Equal(
                Expected(isVisible), (await Read(session, hiddenVariable, Attributes.DisplayName)).StatusCode);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task TellsUsersWhatTheyMayDo()
    {
        using ISession anonymous = await Login(null);
        using ISession @operator = await Login("operator");
        try
        {
            Assert.Equal(
                new Variant(AccessLevels.None),
                (await Read(anonymous, protectedVariable, Attributes.UserAccessLevel)).WrappedValue);
            Assert.Equal(
                new Variant(AccessLevels.CurrentReadOrWrite),
                (await Read(@operator, protectedVariable, Attributes.UserAccessLevel)).WrappedValue);
            Assert.Equal(
                new Variant(false), (await Read(anonymous, "Permissions.Protected", Attributes.UserExecutable)).WrappedValue);
            Assert.Equal(
                new Variant(true), (await Read(@operator, "Permissions.Protected", Attributes.UserExecutable)).WrappedValue);

            RolePermissionType[] permissions =
                ToRolePermissions(await Read(@operator, protectedVariable, Attributes.UserRolePermissions));
            Assert.Equal(
                (uint)(PermissionType.Browse | PermissionType.Read | PermissionType.Write),
                permissions.Single(entry => entry.RoleId == ObjectIds.WellKnownRole_Operator).Permissions);
            Assert.DoesNotContain(permissions, entry => entry.RoleId == ObjectIds.WellKnownRole_SecurityAdmin);

            // Only administrators see the permissions of all roles.
            Assert.Equal(
                StatusCodes.BadUserAccessDenied,
                (await Read(@operator, protectedVariable, Attributes.RolePermissions)).StatusCode);
        }
        finally
        {
            await anonymous.CloseAsync(CancellationToken.None);
            await @operator.CloseAsync(CancellationToken.None);
        }
    }

    [Theory]
    [InlineData(MessageSecurityMode.None, false)]
    [InlineData(MessageSecurityMode.Sign, false)]
    [InlineData(MessageSecurityMode.SignAndEncrypt, true)]
    public async Task RequiresEncryptionForSomeNodes(MessageSecurityMode mode, bool isAllowed)
    {
        using ISession session = await server.ConnectAsync(mode);
        try
        {
            StatusCode expected = isAllowed ? StatusCodes.Good : StatusCodes.BadSecurityModeInsufficient;
            Assert.Equal(expected, (await Read(session, encryptedVariable, Attributes.Value)).StatusCode);
            Assert.Equal(expected, await Write(session, encryptedVariable, 42));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    private static StatusCode Expected(bool isAllowed) =>
        isAllowed ? StatusCodes.Good : StatusCodes.BadUserAccessDenied;

    private async Task<ISession> Login(string? userName)
    {
        if (userName is null)
        {
            return await server.ConnectAsync();
        }
        string password = await server.SendCommand($"CreateUser {userName} 20");
        return await server.ConnectAsync(
            server.Configuration,
            server.EndpointUrl,
            MessageSecurityMode.SignAndEncrypt,
            identity: new UserIdentity(userName, Encoding.UTF8.GetBytes(password)));
    }

    private static async Task<DataValue> Read(ISession session, string name, uint attributeId)
    {
        ReadResponse response = await session.ReadAsync(
            null,
            0,
            TimestampsToReturn.Neither,
            [new ReadValueId { NodeId = Id(session, name), AttributeId = attributeId }],
            CancellationToken.None);
        return response.Results[0];
    }

    private static async Task<StatusCode> Write(ISession session, string name, int value)
    {
        WriteResponse response = await session.WriteAsync(
            null,
            [new WriteValue { NodeId = Id(session, name), AttributeId = Attributes.Value, Value = new DataValue(new Variant(value)) }],
            CancellationToken.None);
        return response.Results[0];
    }

    private static async Task<StatusCode> Call(ISession session)
    {
        CallResponse response = await session.CallAsync(
            null,
            [new CallMethodRequest { ObjectId = Id(session, "Permissions"), MethodId = Id(session, "Permissions.Protected") }],
            CancellationToken.None);
        return response.Results[0].StatusCode;
    }

    private static RolePermissionType[] ToRolePermissions(DataValue value) =>
        (RolePermissionType[])ExtensionObject.ToArray(value.Value, typeof(RolePermissionType));

    private static NodeId Id(ISession session, string name) =>
        new(name, (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri));
}
