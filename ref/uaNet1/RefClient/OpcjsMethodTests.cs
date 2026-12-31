using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// Calls the methods of the opcjs RefServer with the UA-.NETStandard client, and subscribes to its events.
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsMethodTests(OpcjsServerFixture server)
{
    private static readonly string[] fieldNames =
        ["EventId", "EventType", "SourceNode", "SourceName", "Time", "ReceiveTime", "Message", "Severity"];

    [Fact]
    public async Task CallsMethods()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            CallMethodResult sum = await Call(session, "Add", new Variant(2), new Variant(3));
            Assert.Equal(StatusCodes.Good, sum.StatusCode);
            Assert.Equal(new Variant(5), Assert.Single(sum.OutputArguments));

            CallMethodResult hash = await Call(session, "HashStringToMd5", new Variant("abc"));
            CallMethodResult hex = await Call(session, "Md5HashToHex", hash.OutputArguments[0]);
            Assert.Equal(new Variant("900150983cd24fb0d6963f7d28e17f72"), hex.OutputArguments[0]);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task IsToldWhatIsWrongWithACall()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            CallMethodResult wrongType = await Call(session, "Add", new Variant(2), new Variant("3"));
            Assert.Equal(StatusCodes.BadInvalidArgument, wrongType.StatusCode);
            Assert.Equal(
                new StatusCode[] { StatusCodes.Good, StatusCodes.BadTypeMismatch }, wrongType.InputArgumentResults);

            Assert.Equal(StatusCodes.BadArgumentsMissing, (await Call(session, "Add", new Variant(2))).StatusCode);
            Assert.Equal(StatusCodes.BadInvalidArgument, (await Call(session, "HexToBytes", new Variant("xyz"))).StatusCode);
            Assert.Equal(StatusCodes.BadMethodInvalid, (await Call(session, "Unknown")).StatusCode);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task ReadsTheArgumentsOfAMethod()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            DataValue value = await session.ReadValueAsync(
                new NodeId("Methods.SumDoubleArray.InputArguments", NamespaceIndex(session)));

            var argument = (Argument)ExtensionObject.ToEncodeable(Assert.Single((ExtensionObject[])value.Value));
            Assert.Equal("values", argument.Name);
            Assert.Equal(DataTypeIds.Double, argument.DataType);
            Assert.Equal(ValueRanks.OneDimension, argument.ValueRank);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// ConditionRefresh reports a start and an end event, even if the filter excludes them (OPC 10000-9 §4.5).
    /// </summary>
    [Fact]
    public async Task ReceivesTheEventsOfAConditionRefresh()
    {
        using ISession owner = await server.ConnectAsync();
        try
        {
            RawSession session = await RawSession.Open(owner, server);
            CreateSubscriptionResponse subscription = await session.Client.CreateSubscriptionAsync(
                session.Header, 100, 1000, 100, 0, true, 0, CancellationToken.None);

            CreateMonitoredItemsResponse created = await session.Client.CreateMonitoredItemsAsync(
                session.Header, subscription.SubscriptionId, TimestampsToReturn.Both, [CreateEventItem()], CancellationToken.None);
            MonitoredItemCreateResult item = Assert.Single(created.Results);
            Assert.Equal(StatusCodes.Good, item.StatusCode);
            var filterResult = ExtensionObject.ToEncodeable(item.FilterResult) as EventFilterResult;
            Assert.Equal(fieldNames.Length, filterResult!.SelectClauseResults.Count);
            Assert.All(filterResult.SelectClauseResults, status => Assert.Equal(StatusCodes.Good, status));

            CallResponse refresh = await session.Client.CallAsync(
                session.Header,
                [
                    new CallMethodRequest
                    {
                        ObjectId = ObjectTypeIds.ConditionType,
                        MethodId = MethodIds.ConditionType_ConditionRefresh,
                        InputArguments = [new Variant(subscription.SubscriptionId)],
                    },
                    new CallMethodRequest
                    {
                        ObjectId = ObjectTypeIds.ConditionType,
                        MethodId = MethodIds.ConditionType_ConditionRefresh,
                        InputArguments = [new Variant(99_999u)],
                    },
                ],
                CancellationToken.None);
            Assert.Equal(
                new StatusCode[] { StatusCodes.Good, StatusCodes.BadSubscriptionIdInvalid },
                refresh.Results.Select(result => result.StatusCode));

            var types = new List<Variant>();
            while (types.Count < 2)
            {
                PublishResponse response = await session.Client.PublishAsync(session.Header, [], CancellationToken.None);
                foreach (ExtensionObject data in response.NotificationMessage.NotificationData)
                {
                    var events = ExtensionObject.ToEncodeable(data) as EventNotificationList;
                    foreach (EventFieldList fields in events!.Events)
                    {
                        Assert.Equal(7u, fields.ClientHandle);
                        Assert.Equal(new Variant("Server"), fields.EventFields[3]);
                        types.Add(fields.EventFields[1]);
                    }
                }
            }
            Assert.Equal(
                [new Variant(ObjectTypeIds.RefreshStartEventType), new Variant(ObjectTypeIds.RefreshEndEventType)], types);
            await session.Close();
        }
        finally
        {
            await owner.CloseAsync(CancellationToken.None);
        }
    }

    private static MonitoredItemCreateRequest CreateEventItem()
    {
        var filter = new EventFilter();
        foreach (string name in fieldNames)
        {
            filter.AddSelectClause(ObjectTypeIds.BaseEventType, new QualifiedName(name));
        }
        // No event has a severity above 1000.
        filter.WhereClause.Push(
            FilterOperator.GreaterThan,
            new SimpleAttributeOperand(ObjectTypeIds.BaseEventType, new QualifiedName("Severity")),
            new LiteralOperand(new Variant(1000)));
        return new MonitoredItemCreateRequest
        {
            ItemToMonitor = new ReadValueId { NodeId = ObjectIds.Server, AttributeId = Attributes.EventNotifier },
            MonitoringMode = MonitoringMode.Reporting,
            RequestedParameters = new MonitoringParameters
            {
                ClientHandle = 7,
                QueueSize = 100,
                DiscardOldest = true,
                Filter = new ExtensionObject(filter),
            },
        };
    }

    private static async Task<CallMethodResult> Call(ISession session, string name, params Variant[] arguments)
    {
        ushort ns = NamespaceIndex(session);
        CallResponse response = await session.CallAsync(
            null,
            [
                new CallMethodRequest
                {
                    ObjectId = new NodeId("Methods", ns),
                    MethodId = new NodeId($"Methods.{name}", ns),
                    InputArguments = [.. arguments],
                },
            ],
            CancellationToken.None);
        return Assert.Single(response.Results);
    }

    private static ushort NamespaceIndex(ISession session) =>
        (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri);
}
