using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// Connects to the opcjs RefServer over TCP (OPC 10000-6 §7.2). The other tests use WebSockets.
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsTcpTests(OpcjsServerFixture server)
{
    /// <summary>The endpoints for TCP are the same as those for WebSockets, except for the transport.</summary>
    [Fact]
    public async Task DiscoversTheEndpointsForTcp()
    {
        EndpointDescription[] endpoints = (await server.GetEndpoints()).ToArray()!;
        EndpointDescription[] tcp = [.. endpoints.Where(e => e.EndpointUrl!.StartsWith("opc.tcp:", StringComparison.Ordinal))];

        Assert.Equal(endpoints.Length, 2 * tcp.Length);
        Assert.All(tcp, e =>
        {
            Assert.Equal(OpcjsServerFixture.TcpEndpointUrl, e.EndpointUrl);
            Assert.Equal(Profiles.UaTcpTransport, e.TransportProfileUri);
        });
        Assert.All(endpoints.Except(tcp), e => Assert.Equal(
            Profiles.UaWssTransport, e.TransportProfileUri));
    }

    /// <summary>Reads and writes on every kind of channel, also with messages of several chunks.</summary>
    [Theory]
    [InlineData(SecurityPolicies.None, MessageSecurityMode.None)]
    [MemberData(nameof(SecuredChannels.All), MemberType = typeof(SecuredChannels))]
    public async Task ExchangesDataOverTcp(string securityPolicy, MessageSecurityMode mode)
    {
        using ISession session = await server.Connect(
            server.Configuration, OpcjsServerFixture.TcpEndpointUrl, mode, securityPolicy);
        try
        {
            Assert.Equal(OpcjsServerFixture.TcpEndpointUrl, session.Endpoint.EndpointUrl);
            Assert.Equal(securityPolicy, session.Endpoint.SecurityPolicyUri);
            Assert.Equal(mode, session.Endpoint.SecurityMode);

            var arrayNodeId = new NodeId(
                "LargeDoubleArray", (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri));
            DataValue array = await session.ReadValueAsync(arrayNodeId);
            Assert.True(array.WrappedValue.TryGetValue(out ArrayOf<double> values));
            Assert.Equal(20_000, values.Count);

            WriteResponse response = await session.WriteAsync(
                null,
                [new WriteValue { NodeId = arrayNodeId, AttributeId = Attributes.Value, Value = new DataValue(Variant.From(values)) }],
                CancellationToken.None);
            Assert.True(StatusCode.IsGood(response.Results[0]));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>The session goes on after the connection was lost (OPC 10000-4 §6.7).</summary>
    [Fact]
    public async Task ResumesItsSessionAfterLosingTheTcpConnection()
    {
        using ISession session = await server.Connect(
            server.Configuration, OpcjsServerFixture.TcpEndpointUrl, MessageSecurityMode.SignAndEncrypt);
        try
        {
            NodeId sessionId = session.SessionId;
            await server.SendCommand("DropConnections");
            await session.ReconnectAsync(null, null, CancellationToken.None);

            DataValue state = await session.ReadValueAsync(VariableIds.Server_ServerStatus_State);
            Assert.True(StatusCode.IsGood(state.StatusCode));
            Assert.Equal(sessionId, session.SessionId);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }
}
