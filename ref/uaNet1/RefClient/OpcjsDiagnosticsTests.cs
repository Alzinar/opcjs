using System.Text;
using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// Reads the diagnostics of the opcjs RefServer with the UA-.NETStandard client (OPC 10000-5 §6.3.3), and
/// asks why operations failed (OPC 10000-4 §7.32).
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsDiagnosticsTests(OpcjsServerFixture server)
{
    private const string administrator = "admin";

    [Fact]
    public async Task ShowsTheSessionAndItsRequests()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            SessionDiagnosticsDataType diagnostics = Assert.Single(
                ToStructures<SessionDiagnosticsDataType>(await Read(
                    session, VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionDiagnosticsArray)),
                entry => entry.SessionId == session.SessionId);
            Assert.Equal(session.SessionName, diagnostics.SessionName);
            Assert.Equal(server.Configuration.ApplicationUri, diagnostics.ClientDescription.ApplicationUri);
            Assert.True(diagnostics.ReadCount.TotalCount >= 1);

            // The SessionId is the NodeId of the diagnostics (OPC 10000-4 §5.7.2.2).
            ReadResponse name = await ReadAttribute(session, session.SessionId, Attributes.DisplayName);
            Assert.Equal(StatusCodes.Good, name.Results[0].StatusCode);

            DataValue count = await Read(
                session, VariableIds.Server_ServerDiagnostics_ServerDiagnosticsSummary_CurrentSessionCount);
            Assert.True(Convert.ToUInt32(count.WrappedValue.ToString()) >= 1);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task ShowsOnlyAdministratorsWhoIsLoggedIn()
    {
        NodeId nodeId = VariableIds.Server_ServerDiagnostics_SessionsDiagnosticsSummary_SessionSecurityDiagnosticsArray;
        string password = await server.SendCommand($"CreateUser {administrator} 20");
        using ISession anonymous = await server.ConnectAsync();
        using ISession session = await server.ConnectAsync(
            server.Configuration,
            server.EndpointUrl,
            MessageSecurityMode.SignAndEncrypt,
            identity: new UserIdentity(administrator, Encoding.UTF8.GetBytes(password)));
        try
        {
            Assert.True(StatusCode.IsBad((await Read(anonymous, nodeId)).StatusCode));

            SessionSecurityDiagnosticsDataType diagnostics = Assert.Single(
                ToStructures<SessionSecurityDiagnosticsDataType>(await Read(session, nodeId)),
                entry => entry.SessionId == session.SessionId);
            Assert.Equal(administrator, diagnostics.ClientUserIdOfSession);
            Assert.Equal(MessageSecurityMode.SignAndEncrypt, diagnostics.SecurityMode);
            Assert.NotEmpty(diagnostics.ClientCertificate);
        }
        finally
        {
            await anonymous.CloseAsync(CancellationToken.None);
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Theory]
    [InlineData(DiagnosticsMasks.None, false)]
    [InlineData(DiagnosticsMasks.OperationLocalizedText, true)]
    public async Task ExplainsFailedOperationsOnRequest(DiagnosticsMasks mask, bool isExplained)
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            ReadResponse response = await ReadAttribute(session, new NodeId("DoesNotExist", 2), Attributes.Value, mask);

            Assert.Equal(StatusCodes.BadNodeIdUnknown, response.Results[0].StatusCode);
            Assert.Equal(isExplained ? 1 : 0, response.DiagnosticInfos.Count);
            if (isExplained)
            {
                Assert.Contains(
                    "does not exist", response.ResponseHeader.StringTable[response.DiagnosticInfos[0].LocalizedText]);
            }
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    private static async Task<DataValue> Read(ISession session, NodeId nodeId) =>
        (await ReadAttribute(session, nodeId, Attributes.Value)).Results[0];

    private static async Task<ReadResponse> ReadAttribute(
        ISession session, NodeId nodeId, uint attributeId, DiagnosticsMasks mask = DiagnosticsMasks.None) =>
        await session.ReadAsync(
            new RequestHeader { ReturnDiagnostics = (uint)mask },
            0,
            TimestampsToReturn.Neither,
            [new ReadValueId { NodeId = nodeId, AttributeId = attributeId }],
            CancellationToken.None);

    private static T[] ToStructures<T>(DataValue value) where T : class, IEncodeable, new()
    {
        Assert.Equal(StatusCodes.Good, value.StatusCode);
        return (T[])ExtensionObject.ToArray(value.Value, typeof(T));
    }
}
