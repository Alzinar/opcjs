using System.Collections.Concurrent;
using System.Text;
using Opc.Ua;
using Opc.Ua.Client;
using Opc.Ua.Client.Subscriptions;
using Opc.Ua.Client.Subscriptions.Streaming;
using MonitoredItemOptions = Opc.Ua.Client.Subscriptions.MonitoredItems.MonitoredItemOptions;
using SubscriptionOptions = Opc.Ua.Client.Subscriptions.SubscriptionOptions;

namespace RefClient;

/// <summary>
/// Checks the sessions, secure channels and subscriptions of the opcjs RefServer with the
/// UA-.NETStandard client: limits, renewal of security tokens, reconnecting and error codes.
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsSessionTests(OpcjsServerFixture server)
{
    private const uint TriangleHandle = 1;

    private static readonly TimeSpan timeout = TimeSpan.FromSeconds(15);

    [Fact]
    public async Task ServesSeveralSessionsAtTheSameTime()
    {
        int sessionsBefore = await server.CountSessions();
        using ISession first = await server.Connect();
        using ISession second = await server.Connect(MessageSecurityMode.SignAndEncrypt);
        try
        {
            Assert.Equal(sessionsBefore + 2, await server.CountSessions());
            Assert.NotEqual(first.SessionId, second.SessionId);

            await Task.WhenAll(Enumerable.Range(0, 20).Select(index => ReadInteger(index % 2 == 0 ? first : second)));

            // Closing one session does not affect the other one.
            await first.CloseAsync(CancellationToken.None);
            await ReadInteger(second);
        }
        finally
        {
            await first.CloseAsync(CancellationToken.None);
            await second.CloseAsync(CancellationToken.None);
        }
        Assert.Equal(sessionsBefore, await server.CountSessions());
    }

    [Fact]
    public async Task IsRejectedAboveTheSessionLimit()
    {
        using ISession session = await server.Connect();
        try
        {
            await server.SendCommand($"SetMaxSessions {await server.CountSessions()}");

            var rejection = await Assert.ThrowsAsync<ServiceResultException>(() => server.Connect());

            Assert.Equal(StatusCodes.BadTooManySessions, rejection.StatusCode);
            await ReadInteger(session);
        }
        finally
        {
            await server.SendCommand("SetMaxSessions 100");
            await session.CloseAsync(CancellationToken.None);
        }
        using ISession next = await server.Connect();
        await next.CloseAsync(CancellationToken.None);
    }

    /// <summary>The server closes a session without any requests after its timeout (OPC 10000-4 §5.7.2).</summary>
    [Fact]
    public async Task LosesAnIdleSession()
    {
        using ISession owner = await server.Connect();
        try
        {
            int sessionsBefore = await server.CountSessions();
            await server.SendCommand("SetMaxSessionTimeout 1000");
            RawSession idle = await RawSession.Open(owner, server);
            Assert.Equal(sessionsBefore + 1, await server.CountSessions());

            using var timeLimit = new CancellationTokenSource(timeout);
            while (await server.CountSessions() > sessionsBefore)
            {
                await Task.Delay(100, timeLimit.Token);
            }

            var rejection = await Assert.ThrowsAsync<ServiceResultException>(
                () => idle.Client.ReadAsync(idle.Header, 0, TimestampsToReturn.Neither, [ServerState()], CancellationToken.None).AsTask());
            Assert.Equal(StatusCodes.BadSessionIdInvalid, rejection.StatusCode);
        }
        finally
        {
            await server.SendCommand("SetMaxSessionTimeout 3600000");
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// The client renews the security token before it expires, and the server accepts the new one
    /// (OPC 10000-4 §5.6.2).
    /// </summary>
    [Theory]
    [InlineData(SecurityPolicies.None, MessageSecurityMode.None)]
    [MemberData(nameof(SecuredChannels.All), MemberType = typeof(SecuredChannels))]
    public async Task KeepsWorkingWhenTheSecurityTokenIsRenewed(string securityPolicy, MessageSecurityMode mode)
    {
        const int tokenLifetimeMs = 2_000;
        var tokens = new ConcurrentQueue<TransportChannelDiagnostic>();
        using ISession session = await server.Connect(
            server.Configuration, server.EndpointUrl, mode, securityPolicy, tokenLifetimeMs, tokens.Enqueue);
        try
        {
            // The stack does not report the first token of a channel, only the renewed ones.
            using var timeLimit = new CancellationTokenSource(timeout);
            while (tokens.Count < 2)
            {
                await ReadInteger(session);
                await Task.Delay(50, timeLimit.Token);
            }

            await ReadInteger(session);
            // A client that reconnects instead would have opened a new channel.
            Assert.Single(tokens.Select(token => token.ChannelId).Distinct());
            Assert.Equal(tokens.Count, tokens.Select(token => token.TokenId).Distinct().Count());
            Assert.All(tokens, token => Assert.Equal(TimeSpan.FromMilliseconds(tokenLifetimeMs), token.Lifetime));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// A client that lost its connection activates its session on a new channel, and its subscription goes
    /// on (OPC 10000-4 §5.7.3 and §6.7).
    /// </summary>
    [Theory]
    [InlineData(SecurityPolicies.None, MessageSecurityMode.None)]
    [MemberData(nameof(SecuredChannels.Encrypted), MemberType = typeof(SecuredChannels))]
    public async Task ResumesItsSessionAfterAConnectionLoss(string securityPolicy, MessageSecurityMode mode)
    {
        using ISession session = await server.Connect(mode, securityPolicy);
        try
        {
            Assert.True(session.TryGetSubscriptionManager(out ISubscriptionManager? subscriptions));
            await using var streaming = new StreamingSubscription(
                subscriptions, new SubscriptionOptions { PublishingInterval = TimeSpan.FromMilliseconds(200) });
            using var timeLimit = new CancellationTokenSource(timeout);
            NodeId sessionId = session.SessionId;
            int sessionCount = await server.CountSessions();
            int received = 0;

            await foreach (DataValueChange _ in streaming.SubscribeDataChangesAsync(
                new NodeId("Integer", NamespaceIndex(session)),
                new MonitoredItemOptions { SamplingInterval = TimeSpan.FromMilliseconds(200) },
                timeLimit.Token))
            {
                received++;
                if (received == 2)
                {
                    await server.SendCommand("DropConnections");
                    await session.ReconnectAsync(null, null, timeLimit.Token);
                }
                if (received == 5)
                {
                    break;
                }
            }

            await ReadInteger(session);
            Assert.Equal(sessionId, session.SessionId);
            Assert.Equal(sessionCount, await server.CountSessions());
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// Users log in with a password, which the client encrypts as the server demands on every kind of
    /// channel (OPC 10000-4 §7.40.2 and §7.41).
    /// </summary>
    /// <remarks>
    /// The long password does not fit the legacy format, so the stack sends it as EncryptedSecret.
    /// </remarks>
    [Theory]
    [InlineData(SecurityPolicies.None, MessageSecurityMode.None)]
    [MemberData(nameof(SecuredChannels.All), MemberType = typeof(SecuredChannels))]
    public async Task AcceptsUsersWithTheRightPassword(string securityPolicy, MessageSecurityMode mode)
    {
        foreach (int passwordLength in new[] { 20, 100 })
        {
            string password = await server.SendCommand($"CreateUser netUser {passwordLength}");
            int sessionsBefore = await server.CountSessions();

            var rejection = await Assert.ThrowsAsync<ServiceResultException>(() => Login($"{password}x"));
            Assert.Equal(StatusCodes.BadUserAccessDenied, rejection.StatusCode);
            Assert.Equal(sessionsBefore, await server.CountSessions());

            using ISession session = await Login(password);
            try
            {
                await ReadInteger(session);

                // The same user moves the session to another channel, with the password encrypted again.
                NodeId sessionId = session.SessionId;
                await server.SendCommand("DropConnections");
                await session.ReconnectAsync(null, null, CancellationToken.None);
                await ReadInteger(session);
                Assert.Equal(sessionId, session.SessionId);
            }
            finally
            {
                await session.CloseAsync(CancellationToken.None);
            }
        }

        Task<ISession> Login(string password) => server.Connect(
            server.Configuration,
            server.EndpointUrl,
            mode,
            securityPolicy,
            identity: new UserIdentity("netUser", Encoding.UTF8.GetBytes(password)));
    }

    /// <summary>A subscription without notifications sends keep-alive messages (OPC 10000-4 §5.14.1.1).</summary>
    [Fact]
    public async Task ReceivesKeepAliveMessages()
    {
        using ISession owner = await server.Connect();
        try
        {
            RawSession session = await RawSession.Open(owner, server);
            CreateSubscriptionResponse subscription = await session.Client.CreateSubscriptionAsync(
                session.Header, 100, 50, 2, 0, true, 0, CancellationToken.None);

            for (int message = 0; message < 2; message++)
            {
                PublishResponse response = await session.Client.PublishAsync(session.Header, [], CancellationToken.None);

                Assert.Equal(subscription.SubscriptionId, response.SubscriptionId);
                Assert.Equal(0, response.NotificationMessage.NotificationData.Count);
            }
            await session.Close();
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task ReportsAMissingSubscription()
    {
        using ISession owner = await server.Connect();
        try
        {
            RawSession session = await RawSession.Open(owner, server);

            var publish = await Assert.ThrowsAsync<ServiceResultException>(
                () => session.Client.PublishAsync(session.Header, [], CancellationToken.None).AsTask());
            Assert.Equal(StatusCodes.BadNoSubscription, publish.StatusCode);

            var item = new MonitoredItemCreateRequest
            {
                ItemToMonitor = ServerState(),
                MonitoringMode = MonitoringMode.Reporting,
                RequestedParameters = new MonitoringParameters { ClientHandle = 1, SamplingInterval = 100, QueueSize = 1 },
            };
            var monitor = await Assert.ThrowsAsync<ServiceResultException>(
                () => session.Client.CreateMonitoredItemsAsync(
                    session.Header, 99_999, TimestampsToReturn.Both, [item], CancellationToken.None).AsTask());
            Assert.Equal(StatusCodes.BadSubscriptionIdInvalid, monitor.StatusCode);

            await session.Close();
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// Another session of the same application takes over a subscription, and gets the current values if it
    /// wants to. The previous one is told (OPC 10000-4 §5.14.7).
    /// </summary>
    [Fact]
    public async Task TransfersASubscription()
    {
        using ISession previous = await server.Connect(MessageSecurityMode.SignAndEncrypt);
        using ISession next = await server.Connect(MessageSecurityMode.SignAndEncrypt);
        try
        {
            uint id = await CreateSubscription(previous);
            PublishResponse first = await previous.PublishAsync(null, [], CancellationToken.None);
            Assert.True(first.NotificationMessage.NotificationData[0].TryGetValue(out DataChangeNotification? changes));
            Assert.Equal(7, changes.MonitoredItems[0].Value.WrappedValue.GetInt32());

            TransferSubscriptionsResponse transfer =
                await next.TransferSubscriptionsAsync(null, [id], true, CancellationToken.None);

            TransferResult result = transfer.Results[0];
            Assert.Equal(StatusCodes.Good, result.StatusCode);
            Assert.Equal([1u], result.AvailableSequenceNumbers.ToArray()!);
            PublishResponse notice = await previous.PublishAsync(null, [], CancellationToken.None);
            Assert.True(notice.NotificationMessage.NotificationData[0].TryGetValue(out StatusChangeNotification? change));
            Assert.Equal(id, notice.SubscriptionId);
            Assert.Equal(StatusCodes.GoodSubscriptionTransferred, change.Status);
            PublishResponse repeated = await next.PublishAsync(null, [], CancellationToken.None);
            Assert.Equal(id, repeated.SubscriptionId);
            Assert.Equal(2u, repeated.NotificationMessage.SequenceNumber);
            Assert.True(repeated.NotificationMessage.NotificationData[0].TryGetValue(out DataChangeNotification? repeatedChanges));
            Assert.Equal(7, repeatedChanges.MonitoredItems[0].Value.WrappedValue.GetInt32());
        }
        finally
        {
            await previous.CloseAsync(CancellationToken.None);
            await next.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>Without security, anybody could claim to be the same application (OPC 10000-4 §5.14.7.1).</summary>
    [Fact]
    public async Task TransfersNoSubscriptionWithoutSecurity()
    {
        using ISession previous = await server.Connect();
        using ISession next = await server.Connect();
        try
        {
            uint id = await CreateSubscription(previous);

            TransferSubscriptionsResponse transfer =
                await next.TransferSubscriptionsAsync(null, [id], true, CancellationToken.None);

            Assert.Equal(StatusCodes.BadUserAccessDenied, transfer.Results[0].StatusCode);
        }
        finally
        {
            await previous.CloseAsync(CancellationToken.None);
            await next.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>Creates a subscription for a value that never changes, without the publishing of the stack.</summary>
    private static async Task<uint> CreateSubscription(ISession session)
    {
        CreateSubscriptionResponse subscription = await session.CreateSubscriptionAsync(
            null, 100, 1000, 100, 0, true, 0, CancellationToken.None);
        var item = new MonitoredItemCreateRequest
        {
            ItemToMonitor = new ReadValueId
            {
                NodeId = new NodeId("Static_Int32", NamespaceIndex(session)),
                AttributeId = Attributes.Value,
            },
            MonitoringMode = MonitoringMode.Reporting,
            RequestedParameters = new MonitoringParameters { ClientHandle = 1, SamplingInterval = 100, QueueSize = 1 },
        };
        await session.CreateMonitoredItemsAsync(
            null, subscription.SubscriptionId, TimestampsToReturn.Both, [item], CancellationToken.None);
        return subscription.SubscriptionId;
    }

    /// <summary>
    /// Changes up to the deadband are not reported (OPC 10000-4 §7.22.2). A deadband in percent needs an
    /// EURange (OPC 10000-8 §7.2).
    /// </summary>
    [Fact]
    public async Task HoldsBackSmallChanges()
    {
        using ISession owner = await server.Connect();
        try
        {
            ushort ns = NamespaceIndex(owner);
            RawSession session = await RawSession.Open(owner, server);
            CreateSubscriptionResponse subscription = await session.Client.CreateSubscriptionAsync(
                session.Header, 100, 1000, 100, 0, true, 0, CancellationToken.None);

            CreateMonitoredItemsResponse created = await session.Client.CreateMonitoredItemsAsync(
                session.Header,
                subscription.SubscriptionId,
                TimestampsToReturn.Both,
                [
                    CreateItem("Triangle", DeadbandType.Absolute, 4.5),
                    CreateItem("Temperature", DeadbandType.Percent, 10),
                    CreateItem("Triangle", DeadbandType.Percent, 10),
                    CreateItem("Triangle", DeadbandType.Absolute, -1),
                ],
                CancellationToken.None);
            Assert.Equal(
                new StatusCode[]
                {
                    StatusCodes.Good, StatusCodes.Good,
                    StatusCodes.BadMonitoredItemFilterUnsupported, StatusCodes.BadDeadbandFilterInvalid,
                },
                created.Results.ToArray()!.Select(result => result.StatusCode));

            var values = new List<double>();
            while (values.Count < 4)
            {
                PublishResponse response = await session.Client.PublishAsync(session.Header, [], CancellationToken.None);
                foreach (ExtensionObject data in response.NotificationMessage.NotificationData)
                {
                    Assert.True(data.TryGetValue(out DataChangeNotification? changes));
                    foreach (MonitoredItemNotification item in changes!.MonitoredItems)
                    {
                        if (item.ClientHandle == TriangleHandle)
                        {
                            values.Add(item.Value.WrappedValue.GetDouble());
                        }
                    }
                }
            }
            // The value changes by 1 every 200 ms.
            Assert.All(values.Zip(values.Skip(1)), pair => Assert.True(Math.Abs(pair.Second - pair.First) > 4.5));
            await session.Close();

            MonitoredItemCreateRequest CreateItem(string name, DeadbandType type, double deadband) => new()
            {
                ItemToMonitor = new ReadValueId { NodeId = new NodeId(name, ns), AttributeId = Attributes.Value },
                MonitoringMode = MonitoringMode.Reporting,
                RequestedParameters = new MonitoringParameters
                {
                    ClientHandle = name == "Triangle" ? TriangleHandle : 2,
                    QueueSize = 10,
                    DiscardOldest = true,
                    Filter = new ExtensionObject(new DataChangeFilter
                    {
                        Trigger = DataChangeTrigger.StatusValue, DeadbandType = (uint)type, DeadbandValue = deadband,
                    }),
                },
            };
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    private static ushort NamespaceIndex(ISession session) =>
        (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri);

    private static ReadValueId ServerState() =>
        new() { NodeId = VariableIds.Server_ServerStatus_State, AttributeId = Attributes.Value };

    private static async Task ReadInteger(ISession session)
    {
        DataValue value = await session.ReadValueAsync(new NodeId("Integer", NamespaceIndex(session)));
        Assert.True(StatusCode.IsGood(value.StatusCode));
    }
}
