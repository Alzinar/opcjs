using System.Text;
using Opc.Ua;
using Opc.Ua.Client;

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
        using ISession first = await server.ConnectAsync();
        using ISession second = await server.ConnectAsync(MessageSecurityMode.SignAndEncrypt);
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
        using ISession session = await server.ConnectAsync();
        try
        {
            await server.SendCommand($"SetMaxSessions {await server.CountSessions()}");

            var rejection = await Assert.ThrowsAsync<ServiceResultException>(() => server.ConnectAsync());

            Assert.Equal(StatusCodes.BadTooManySessions, rejection.StatusCode);
            await ReadInteger(session);
        }
        finally
        {
            await server.SendCommand("SetMaxSessions 100");
            await session.CloseAsync(CancellationToken.None);
        }
        using ISession next = await server.ConnectAsync();
        await next.CloseAsync(CancellationToken.None);
    }

    /// <summary>The server closes a session without any requests after its timeout (OPC 10000-4 §5.7.2).</summary>
    [Fact]
    public async Task LosesAnIdleSession()
    {
        using ISession owner = await server.ConnectAsync();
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
                () => idle.Client.ReadAsync(idle.Header, 0, TimestampsToReturn.Neither, [ServerState()], CancellationToken.None));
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
        using ISession session = await server.ConnectAsync(mode, securityPolicy, tokenLifetimeMs);
        try
        {
            var channel = (ISecureChannel)session.TransportChannel;
            Assert.NotNull(channel.CurrentToken);
            uint channelId = channel.CurrentToken.ChannelId;
            var tokenIds = new HashSet<uint>();
            using var timeLimit = new CancellationTokenSource(timeout);
            while (tokenIds.Count < 3)
            {
                await ReadInteger(session);
                Assert.Equal(tokenLifetimeMs, channel.CurrentToken.Lifetime);
                tokenIds.Add(channel.CurrentToken.TokenId);
                await Task.Delay(50, timeLimit.Token);
            }

            await ReadInteger(session);
            // A client that reconnects instead would have opened a new channel.
            Assert.Equal(channelId, channel.CurrentToken.ChannelId);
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
        using ISession session = await server.ConnectAsync(mode, securityPolicy);
        try
        {
            NodeId sessionId = session.SessionId;
            int sessionCount = await server.CountSessions();
            using var received = new SemaphoreSlim(0);
            var subscription = new Subscription(server.Telemetry, new SubscriptionOptions
            {
                PublishingInterval = 200,
                PublishingEnabled = true,
            })
            {
                FastDataChangeCallback = (_, _, _) => received.Release(),
            };
            session.AddSubscription(subscription);
            await subscription.CreateAsync();
            subscription.AddItem(new MonitoredItem(server.Telemetry, new MonitoredItemOptions
            {
                StartNodeId = new NodeId("Integer", NamespaceIndex(session)),
                AttributeId = Attributes.Value,
                SamplingInterval = 200,
            }));
            await subscription.ApplyChangesAsync();
            await WaitForNotifications(received, 2);

            await server.SendCommand("DropConnections");
            await session.ReconnectAsync(null, null, CancellationToken.None);
            // More than those that may have arrived before the connection was lost.
            await WaitForNotifications(received, received.CurrentCount + 3);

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
    /// This version of the stack sends passwords of any length in the legacy format.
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

        Task<ISession> Login(string password) => server.ConnectAsync(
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
        using ISession owner = await server.ConnectAsync();
        try
        {
            RawSession session = await RawSession.Open(owner, server);
            CreateSubscriptionResponse subscription = await session.Client.CreateSubscriptionAsync(
                session.Header, 100, 50, 2, 0, true, 0, CancellationToken.None);

            for (int message = 0; message < 2; message++)
            {
                PublishResponse response = await session.Client.PublishAsync(session.Header, null, CancellationToken.None);

                Assert.Equal(subscription.SubscriptionId, response.SubscriptionId);
                Assert.Empty(response.NotificationMessage.NotificationData);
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
        using ISession owner = await server.ConnectAsync();
        try
        {
            RawSession session = await RawSession.Open(owner, server);

            var publish = await Assert.ThrowsAsync<ServiceResultException>(
                () => session.Client.PublishAsync(session.Header, null, CancellationToken.None));
            Assert.Equal(StatusCodes.BadNoSubscription, publish.StatusCode);

            var item = new MonitoredItemCreateRequest
            {
                ItemToMonitor = ServerState(),
                MonitoringMode = MonitoringMode.Reporting,
                RequestedParameters = new MonitoringParameters { ClientHandle = 1, SamplingInterval = 100, QueueSize = 1 },
            };
            var monitor = await Assert.ThrowsAsync<ServiceResultException>(
                () => session.Client.CreateMonitoredItemsAsync(
                    session.Header, 99_999, TimestampsToReturn.Both, [item], CancellationToken.None));
            Assert.Equal(StatusCodes.BadSubscriptionIdInvalid, monitor.StatusCode);

            await session.Close();
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    private static async Task WaitForNotifications(SemaphoreSlim received, int count)
    {
        for (int index = 0; index < count; index++)
        {
            Assert.True(await received.WaitAsync(timeout), "No notification arrived.");
        }
    }

    /// <summary>
    /// Another session of the same application takes over a subscription, and gets the current values if it
    /// wants to. The previous one is told (OPC 10000-4 §5.14.7).
    /// </summary>
    [Fact]
    public async Task TransfersASubscription()
    {
        using ISession previous = await server.ConnectAsync(MessageSecurityMode.SignAndEncrypt);
        using ISession next = await server.ConnectAsync(MessageSecurityMode.SignAndEncrypt);
        try
        {
            uint id = await CreateSubscription(previous);
            PublishResponse first = await previous.PublishAsync(null, null, CancellationToken.None);
            var changes = (DataChangeNotification)ExtensionObject.ToEncodeable(
                Assert.Single(first.NotificationMessage.NotificationData));
            Assert.Equal(7, Assert.Single(changes.MonitoredItems).Value.Value);

            TransferSubscriptionsResponse transfer =
                await next.TransferSubscriptionsAsync(null, [id], true, CancellationToken.None);

            TransferResult result = Assert.Single(transfer.Results);
            Assert.Equal(StatusCodes.Good, result.StatusCode);
            Assert.Equal([1u], result.AvailableSequenceNumbers);
            PublishResponse notice = await previous.PublishAsync(null, null, CancellationToken.None);
            var change = (StatusChangeNotification)ExtensionObject.ToEncodeable(
                Assert.Single(notice.NotificationMessage.NotificationData));
            Assert.Equal(id, notice.SubscriptionId);
            Assert.Equal(StatusCodes.GoodSubscriptionTransferred, change.Status);
            PublishResponse repeated = await next.PublishAsync(null, null, CancellationToken.None);
            Assert.Equal(id, repeated.SubscriptionId);
            Assert.Equal(2u, repeated.NotificationMessage.SequenceNumber);
            var repeatedChanges = (DataChangeNotification)ExtensionObject.ToEncodeable(
                Assert.Single(repeated.NotificationMessage.NotificationData));
            Assert.Equal(7, Assert.Single(repeatedChanges.MonitoredItems).Value.Value);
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
        using ISession previous = await server.ConnectAsync();
        using ISession next = await server.ConnectAsync();
        try
        {
            uint id = await CreateSubscription(previous);

            TransferSubscriptionsResponse transfer =
                await next.TransferSubscriptionsAsync(null, [id], true, CancellationToken.None);

            Assert.Equal(StatusCodes.BadUserAccessDenied, Assert.Single(transfer.Results).StatusCode);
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
        using ISession owner = await server.ConnectAsync();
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
                created.Results.Select(result => result.StatusCode));

            var values = new List<double>();
            while (values.Count < 4)
            {
                PublishResponse response = await session.Client.PublishAsync(session.Header, [], CancellationToken.None);
                foreach (ExtensionObject data in response.NotificationMessage.NotificationData)
                {
                    var changes = (DataChangeNotification)ExtensionObject.ToEncodeable(data);
                    foreach (MonitoredItemNotification item in changes!.MonitoredItems)
                    {
                        if (item.ClientHandle == TriangleHandle)
                        {
                            values.Add((double)item.Value.Value);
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
