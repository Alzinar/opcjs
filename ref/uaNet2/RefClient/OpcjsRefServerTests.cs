using Opc.Ua;
using Opc.Ua.Client;
using Opc.Ua.Client.Subscriptions;
using Opc.Ua.Client.Subscriptions.Streaming;
using MonitoredItemOptions = Opc.Ua.Client.Subscriptions.MonitoredItems.MonitoredItemOptions;
using SubscriptionOptions = Opc.Ua.Client.Subscriptions.SubscriptionOptions;

namespace RefClient;

/// <summary>
/// The same interop checks as tst/node/tests/opcjs.test.ts, but driven by the
/// OPC Foundation UA-.NETStandard client, version 2, against the opcjs RefServer.
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsRefServerTests(OpcjsServerFixture server)
{
    private static readonly TimeSpan timeout = TimeSpan.FromSeconds(15);

    [Fact]
    public async Task DiscoversTheEndpointsExposedByTheOpcjsRefServer()
    {
        EndpointDescription[] endpoints = (await server.GetEndpoints()).ToArray()!;

        Assert.NotEmpty(endpoints);
        foreach (EndpointDescription endpoint in endpoints)
        {
            Assert.False(string.IsNullOrEmpty(endpoint.EndpointUrl));
            Assert.False(string.IsNullOrEmpty(endpoint.SecurityPolicyUri));
            Assert.False(string.IsNullOrEmpty(endpoint.Server?.ApplicationUri));
        }
        // The server advertises its own host/port, not the TLS proxy's.
        Assert.Contains(endpoints, e =>
            e.EndpointUrl!.Contains($":{OpcjsServerFixture.ServerPort}") && e.EndpointUrl.Contains("/RefServer"));
    }

    [Fact]
    public async Task ReadsTheIntegerVariableFromTheOpcjsRefServer()
    {
        using ISession session = await server.Connect();
        try
        {
            DataValue value = await session.ReadValueAsync(IntegerNodeId(session));

            Assert.True(StatusCode.IsGood(value.StatusCode));
            Assert.True(value.WrappedValue.TryGetValue(out int _));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Theory]
    [InlineData(MessageSecurityMode.Sign)]
    [InlineData(MessageSecurityMode.SignAndEncrypt)]
    public async Task ExchangesDataWithTheOpcjsRefServerUsingBasic256Sha256(MessageSecurityMode mode)
    {
        using ISession session = await server.Connect(mode);
        try
        {
            Assert.Equal(SecurityPolicies.Basic256Sha256, session.Endpoint.SecurityPolicyUri);
            Assert.Equal(mode, session.Endpoint.SecurityMode);

            DataValue integer = await session.ReadValueAsync(IntegerNodeId(session));
            Assert.True(StatusCode.IsGood(integer.StatusCode));

            // Does not fit into a single chunk, so several of them have to be secured.
            var arrayNodeId = new NodeId("LargeDoubleArray", (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri));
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

    /// <summary>
    /// The server must refuse the secure channel of an untrusted client, and tell it no more than
    /// Bad_SecurityChecksFailed (OPC 10000-4 §6.1.3, OPC 10000-6 §6.7.3).
    /// </summary>
    [Theory]
    [InlineData(MessageSecurityMode.Sign)]
    [InlineData(MessageSecurityMode.SignAndEncrypt)]
    public async Task IsRejectedByTheOpcjsRefServerUntilItTrustsTheClientCertificate(MessageSecurityMode mode)
    {
        // A directory of its own gives this run a certificate that the server has never seen.
        ApplicationConfiguration configuration = await server.CreateConfiguration($"untrusted-pki-{Guid.NewGuid():N}");

        var rejection = await Assert.ThrowsAsync<ServiceResultException>(
            () => server.Connect(configuration, server.StrictEndpointUrl, mode));
        Assert.Equal(StatusCodes.BadSecurityChecksFailed, rejection.StatusCode);

        await server.TrustClient(configuration);

        using ISession session = await server.Connect(configuration, server.StrictEndpointUrl, mode);
        try
        {
            Assert.Equal(mode, session.Endpoint.SecurityMode);
            DataValue value = await session.ReadValueAsync(VariableIds.Server_ServerStatus_State);
            Assert.True(StatusCode.IsGood(value.StatusCode));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// A user identity token that does not conform to an offered UserTokenPolicy is invalid
    /// (OPC 10000-4 §7.40 and §7.41), as is one that the server cannot decode. The channel stays usable.
    /// Without a token, the user is anonymous (§5.7.3.2).
    /// </summary>
    [Fact]
    public async Task RejectsUserIdentityTokensThatTheOpcjsRefServerDoesNotSupport()
    {
        using ISession owner = await server.Connect();
        try
        {
            var client = new SessionClient(owner.TransportChannel, server.Telemetry);
            RequestHeader session = await CreateUnactivatedSession(client);
            // Announces a string of 200 bytes, but ends before it.
            ByteString malformedBody = ByteString.From([200, 0, 0, 0, 1]);
            ExtensionObject[] tokens =
            [
                new(new UserNameIdentityToken { PolicyId = "unknown", UserName = "nobody", Password = ByteString.From([1]) }),
                new(new IssuedIdentityToken { PolicyId = "unknown", TokenData = ByteString.From([1]) }),
                new(new AnonymousIdentityToken { PolicyId = "unknown" }),
                new(new ExpandedNodeId(999_999u), malformedBody),
                new(ObjectIds.UserNameIdentityToken_Encoding_DefaultBinary, malformedBody),
                new(ObjectIds.AnonymousIdentityToken_Encoding_DefaultBinary, malformedBody),
            ];

            foreach (ExtensionObject token in tokens)
            {
                var rejection = await Assert.ThrowsAsync<ServiceResultException>(
                    () => ActivateSession(client, session, token));
                Assert.Equal(StatusCodes.BadIdentityTokenInvalid, rejection.StatusCode);
            }

            await ActivateSession(client, session, ExtensionObject.Null);
            await client.CloseSessionAsync(session, true, CancellationToken.None);
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// A session that was not activated can be closed, but only from the secure channel that created
    /// it (OPC 10000-4 §5.7.4.1).
    /// </summary>
    [Fact]
    public async Task ClosesASessionOfTheOpcjsRefServerThatWasNotActivated()
    {
        using ISession owner = await server.Connect();
        using ISession stranger = await server.Connect();
        try
        {
            var client = new SessionClient(owner.TransportChannel, server.Telemetry);
            int sessionsBefore = await server.CountSessions();
            RequestHeader session = await CreateUnactivatedSession(client);

            var otherClient = new SessionClient(stranger.TransportChannel, server.Telemetry);
            var rejection = await Assert.ThrowsAsync<ServiceResultException>(
                () => otherClient.CloseSessionAsync(session, true, CancellationToken.None).AsTask());
            Assert.Equal(StatusCodes.BadSecureChannelIdInvalid, rejection.StatusCode);
            Assert.Equal(sessionsBefore + 1, await server.CountSessions());

            await client.CloseSessionAsync(session, true, CancellationToken.None);

            Assert.Equal(sessionsBefore, await server.CountSessions());
        }
        finally
        {
            await stranger.CloseAsync(CancellationToken.None);
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task WritesAndReadsBackAnInt64ArrayOnTheOpcjsRefServer()
    {
        using ISession session = await server.Connect();
        try
        {
            ArrayOf<long> values = [0, -1, 9007199254740993, long.MaxValue, long.MinValue];
            var nodeId = new NodeId("Int64Array", (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri));

            WriteResponse response = await session.WriteAsync(
                null,
                [new WriteValue { NodeId = nodeId, AttributeId = Attributes.Value, Value = new DataValue(Variant.From(values)) }],
                CancellationToken.None);
            Assert.True(StatusCode.IsGood(response.Results[0]));

            DataValue value = await session.ReadValueAsync(nodeId);
            Assert.True(StatusCode.IsGood(value.StatusCode));
            Assert.True(value.WrappedValue.TryGetValue(out ArrayOf<long> readValues));
            Assert.Equal(values.ToArray(), readValues.ToArray());
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task ReceivesChangingValuesForTheIntegerVariableFromTheOpcjsRefServer()
    {
        using ISession session = await server.Connect();
        try
        {
            Assert.True(session.TryGetSubscriptionManager(out ISubscriptionManager? subscriptions));
            await using var streaming = new StreamingSubscription(
                subscriptions, new SubscriptionOptions { PublishingInterval = TimeSpan.FromMilliseconds(200) });
            using var timeLimit = new CancellationTokenSource(timeout);
            var received = new HashSet<int>();

            await foreach (DataValueChange change in streaming.SubscribeDataChangesAsync(
                IntegerNodeId(session),
                new MonitoredItemOptions { SamplingInterval = TimeSpan.FromMilliseconds(200) },
                timeLimit.Token))
            {
                Assert.True(change.Value.WrappedValue.TryGetValue(out int number));
                received.Add(number);
                if (received.Count >= 2)
                {
                    break;
                }
            }

            Assert.Equal(2, received.Count);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task DetectsAServerShutdownAnnouncementAndCanReadAgainAfterwards()
    {
        using ISession session = await server.Connect();
        // Poll far faster than the SDK's 5 s default so the test doesn't have to wait that long.
        session.KeepAliveInterval = 200;
        var shutdownDetected = new TaskCompletionSource();
        session.KeepAlive += (_, e) =>
        {
            if (e.CurrentState == ServerState.Shutdown)
            {
                shutdownDetected.TrySetResult();
            }
        };

        try
        {
            NodeId integerNodeId = IntegerNodeId(session);
            Assert.True(StatusCode.IsGood((await session.ReadValueAsync(integerNodeId)).StatusCode));

            // Announce a shutdown that "returns" 500 ms from now.
            await server.SetServerState("Shutdown", DateTimeOffset.UtcNow.AddMilliseconds(500));

            await shutdownDetected.Task.WaitAsync(timeout);

            await server.SetServerState("Running");
            Assert.True(StatusCode.IsGood((await session.ReadValueAsync(integerNodeId)).StatusCode));
        }
        finally
        {
            await server.SetServerState("Running");
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>Creates a session and returns the header for its requests.</summary>
    private async Task<RequestHeader> CreateUnactivatedSession(SessionClient client)
    {
        CreateSessionResponse response = await client.CreateSessionAsync(
            null,
            new ApplicationDescription { ApplicationUri = "urn:opcjs:RefClient", ApplicationType = ApplicationType.Client },
            null,
            server.EndpointUrl,
            "Unactivated",
            default,
            default,
            60_000,
            0,
            CancellationToken.None);
        return new RequestHeader { AuthenticationToken = response.AuthenticationToken };
    }

    /// <summary>Activates a session on a channel without security, which needs no signatures.</summary>
    private static Task ActivateSession(SessionClient client, RequestHeader session, ExtensionObject userIdentityToken) =>
        client.ActivateSessionAsync(
            session, new SignatureData(), [], [], userIdentityToken, new SignatureData(), CancellationToken.None).AsTask();

    private static NodeId IntegerNodeId(ISession session) =>
        new("Integer", (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri));
}
