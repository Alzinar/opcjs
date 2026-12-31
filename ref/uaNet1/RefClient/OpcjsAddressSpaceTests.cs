using System.Xml;
using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// Checks how the UA-.NETStandard client sees the address space of the opcjs RefServer: the Browse,
/// BrowseNext and Read services, and the values described in "Common address space" in ref/README.md.
/// </summary>
[Collection(OpcjsServerCollection.Name)]
public sealed class OpcjsAddressSpaceTests(OpcjsServerFixture server)
{
    private static readonly Guid[] guidValues =
        [new("72962b91-fa75-4ae6-8d28-b404dc7daf63"), new("1b4e28ba-2fa1-11d2-883f-b9a761bde3fb")];

    private static readonly NodeId unknownNode = new("DoesNotExist", 1);

    [Fact]
    public async Task ReadsTheCommonAddressSpace()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            ushort ns = NamespaceIndex(session);
            (NodeId NodeId, object Value)[] expected = [.. ScalarsAndArrays(ns), .. OtherValues(ns)];

            ReadResponse response = await session.ReadAsync(
                null, 0, TimestampsToReturn.Neither, ToReadValueIds(expected.Select(item => item.NodeId)), CancellationToken.None);

            Assert.Equal(expected.Length, response.Results.Count);
            // Lists all differences instead of only the first one.
            Assert.Empty(expected.Zip(response.Results)
                .Where(pair => pair.Second.StatusCode != StatusCodes.Good || !Utils.IsEqual(ToComparable(pair.Second.Value), pair.First.Value))
                .Select(pair => $"{pair.First.NodeId}: expected {pair.First.Value}, got {pair.Second.Value} ({pair.Second.StatusCode})"));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task BrowsesTheObjectsFolder()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            ushort ns = NamespaceIndex(session);

            List<ReferenceDescription> references = await Browse(session, ObjectIds.ObjectsFolder);

            string[] names = [.. references.Where(reference => reference.BrowseName.NamespaceIndex == ns).Select(reference => reference.BrowseName.Name)];
            string[] expected =
            [
                "Integer", "Int64Array", "Scalars", "Arrays", "NodeIds", "ReadOnly_Int32", "WriteOnly_Int32",
                "Timestamped_Int32", "Historizing_Int32", "Static_Int32", "Triangle", "ManyChildren",
                "Temperature", "Price", "Mode", "Methods", "Permissions",
            ];
            Assert.Empty(expected.Except(names));
            ReferenceDescription integer = references.Single(reference => reference.BrowseName == new QualifiedName("Integer", ns));
            Assert.Equal(new ExpandedNodeId("Integer", ns), integer.NodeId);
            Assert.Equal(NodeClass.Variable, integer.NodeClass);
            Assert.Equal(ReferenceTypeIds.Organizes, integer.ReferenceTypeId);
            Assert.True(integer.IsForward);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>The server returns no more references than requested, and the rest with BrowseNext (OPC 10000-4 §5.9.3).</summary>
    [Fact]
    public async Task BrowsesInSeveralSteps()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            var manyChildren = new NodeId("ManyChildren", NamespaceIndex(session));

            List<ReferenceDescription> references = await Browse(session, manyChildren, maxReferences: 40, expectedSteps: 4);

            Assert.Equal(
                Enumerable.Range(0, 150).Select(index => $"Child_{index:D3}"),
                references.Select(reference => reference.BrowseName.Name).Order());
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task BrowsesTheTypesRecursively()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            var visited = new HashSet<NodeId>();
            var pending = new Queue<NodeId>([ObjectIds.TypesFolder]);
            while (pending.TryDequeue(out NodeId? nodeId))
            {
                foreach (ReferenceDescription reference in await Browse(session, nodeId))
                {
                    NodeId target = ExpandedNodeId.ToNodeId(reference.NodeId, session.NamespaceUris);
                    if (visited.Add(target))
                    {
                        pending.Enqueue(target);
                    }
                }
            }

            Assert.Contains(ObjectTypeIds.BaseObjectType, visited);
            Assert.Contains(VariableTypeIds.BaseDataVariableType, visited);
            Assert.Contains(ReferenceTypeIds.HierarchicalReferences, visited);
            Assert.Contains(DataTypeIds.BaseDataType, visited);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task ReportsAnUnknownNode()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            BrowseResponse browsed = await session.BrowseAsync(
                null, null, 0, [new BrowseDescription { NodeId = unknownNode }], CancellationToken.None);
            Assert.Equal(StatusCodes.BadNodeIdUnknown, browsed.Results[0].StatusCode);

            // Each node gets its own status code.
            ReadResponse read = await session.ReadAsync(
                null, 0, TimestampsToReturn.Neither, ToReadValueIds([VariableIds.Server_ServerArray, unknownNode]), CancellationToken.None);
            Assert.Equal(2, read.Results.Count);
            Assert.Equal(StatusCodes.Good, read.Results[0].StatusCode);
            Assert.Equal(StatusCodes.BadNodeIdUnknown, read.Results[1].StatusCode);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>
    /// A Variant must not contain a DiagnosticInfo (OPC 10000-6 §5.1.9). This stack fails to decode the whole
    /// response if it does, so the server must return a status code for that node instead.
    /// </summary>
    [Fact]
    public async Task RefusesADiagnosticInfoValue()
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            ushort ns = NamespaceIndex(session);

            ReadResponse read = await session.ReadAsync(
                null, 0, TimestampsToReturn.Neither,
                ToReadValueIds([new NodeId("Scalar_DiagnosticInfo", ns), new NodeId("ReadOnly_Int32", ns)]), CancellationToken.None);

            Assert.Equal(2, read.Results.Count);
            Assert.Equal(StatusCodes.BadEncodingError, read.Results[0].StatusCode);
            Assert.Equal(StatusCodes.Good, read.Results[1].StatusCode);
            Assert.Equal(new Variant(42), read.Results[1].WrappedValue);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>The server returns the timestamps that were requested (OPC 10000-4 §5.11.2 and §7.40).</summary>
    [Theory]
    [InlineData(TimestampsToReturn.Neither, false, false)]
    [InlineData(TimestampsToReturn.Server, true, false)]
    [InlineData(TimestampsToReturn.Source, false, true)]
    [InlineData(TimestampsToReturn.Both, true, true)]
    public async Task ReturnsTheRequestedTimestamps(TimestampsToReturn timestamps, bool hasServerTimestamp, bool hasSourceTimestamp)
    {
        using ISession session = await server.ConnectAsync();
        try
        {
            // Changes all the time, so its source timestamp is known.
            var integer = new NodeId("Integer", NamespaceIndex(session));

            ReadResponse response = await session.ReadAsync(
                null, 0, timestamps, ToReadValueIds([integer]), CancellationToken.None);

            DataValue value = response.Results[0];
            Assert.Equal(StatusCodes.Good, value.StatusCode);
            Assert.Equal(hasServerTimestamp, value.ServerTimestamp != DateTime.MinValue);
            Assert.Equal(hasSourceTimestamp, value.SourceTimestamp != DateTime.MinValue);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    /// <summary>Returns the structure in an ExtensionObject, and any other value as it is.</summary>
    private static object? ToComparable(object? value) => value is ExtensionObject { Body: { } body } ? body : value;

    private static XmlElement ToXml(string text)
    {
        var document = new XmlDocument();
        document.LoadXml(text);
        return document.DocumentElement!;
    }

    private static ushort NamespaceIndex(ISession session) =>
        (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri);

    private static ReadValueIdCollection ToReadValueIds(IEnumerable<NodeId> nodeIds) =>
        [.. nodeIds.Select(nodeId => new ReadValueId { NodeId = nodeId, AttributeId = Attributes.Value })];

    /// <summary>
    /// Returns the forward hierarchical references of a node, requesting at most
    /// <paramref name="maxReferences"/> at once, or as many as the server likes if it is 0.
    /// </summary>
    private static async Task<List<ReferenceDescription>> Browse(
        ISession session, NodeId nodeId, uint maxReferences = 0, int? expectedSteps = null)
    {
        var description = new BrowseDescription
        {
            NodeId = nodeId,
            BrowseDirection = BrowseDirection.Forward,
            ReferenceTypeId = ReferenceTypeIds.HierarchicalReferences,
            IncludeSubtypes = true,
            ResultMask = (uint)BrowseResultMask.All,
        };
        BrowseResult result = (await session.BrowseAsync(null, null, maxReferences, [description], CancellationToken.None)).Results[0];
        var references = new List<ReferenceDescription>();
        for (int step = 1; ; step++)
        {
            Assert.Equal(StatusCodes.Good, result.StatusCode);
            Assert.True(maxReferences == 0 || result.References.Count <= maxReferences);
            references.AddRange(result.References);
            if (result.ContinuationPoint is null or { Length: 0 })
            {
                Assert.Equal(expectedSteps ?? step, step);
                return references;
            }
            result = (await session.BrowseNextAsync(null, false, [result.ContinuationPoint], CancellationToken.None)).Results[0];
        }
    }

    /// <summary>One scalar and one array of each built-in type.</summary>
    private static IEnumerable<(NodeId NodeId, object Value)> ScalarsAndArrays(ushort ns)
    {
        DateTime[] dateTimes =
        [
            new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            new DateTime(2021, 6, 15, 12, 30, 45, DateTimeKind.Utc),
        ];
        Uuid[] guids = [new Uuid(guidValues[0]), new Uuid(guidValues[1])];
        byte[][] byteStrings = [[1, 2, 3, 4], [5, 6]];
        XmlElement[] xmlElements = [ToXml("<a>b</a>"), ToXml("<c>d</c>")];
        NodeId[] nodeIds = [new NodeId("Integer", ns), new NodeId(85u)];
        ExpandedNodeId[] expandedNodeIds = [new ExpandedNodeId(nodeIds[0]), new ExpandedNodeId(nodeIds[1])];
        StatusCode[] statusCodes = [new StatusCode(StatusCodes.BadUnexpectedError), new StatusCode(StatusCodes.Good)];
        QualifiedName[] qualifiedNames = [new QualifiedName("qname", ns), new QualifiedName("other", 0)];
        LocalizedText[] localizedTexts = [new LocalizedText("en", "text"), new LocalizedText("de", "Text")];

        (string Name, object Scalar, object Array)[] types =
        [
            ("Boolean", true, new[] { true, false }),
            ("SByte", (sbyte)-5, new sbyte[] { -5, 5 }),
            ("Byte", (byte)5, new byte[] { 5, 250 }),
            ("Int16", (short)-300, new short[] { -300, 300 }),
            ("UInt16", (ushort)300, new ushort[] { 300, 60000 }),
            ("Int32", -70000, new[] { -70000, 70000 }),
            ("UInt32", 70000u, new[] { 70000u, 4000000000u }),
            ("Int64", -5000000000L, new[] { -5000000000L, 5000000000L }),
            ("UInt64", 5000000000UL, new[] { 5000000000UL, 10000000000UL }),
            ("Float", 1.5f, new[] { 1.5f, -2.5f }),
            ("Double", 2.25, new[] { 2.25, -4.5 }),
            ("String", "hello", new[] { "hello", "world" }),
            ("DateTime", dateTimes[0], dateTimes),
            ("Guid", guids[0], guids),
            ("ByteString", byteStrings[0], byteStrings),
            ("XmlElement", xmlElements[0], xmlElements),
            ("NodeId", nodeIds[0], nodeIds),
            ("ExpandedNodeId", expandedNodeIds[0], expandedNodeIds),
            ("StatusCode", statusCodes[0], statusCodes),
            ("QualifiedName", qualifiedNames[0], qualifiedNames),
            ("LocalizedText", localizedTexts[0], localizedTexts),
        ];
        return types.SelectMany(type => new[]
        {
            (new NodeId($"Scalar_{type.Name}", ns), type.Scalar),
            (new NodeId($"Array_{type.Name}", ns), type.Array),
        });
    }

    /// <summary>
    /// Structures, the kinds of NodeIds and properties. Leaves out <c>Scalar_DiagnosticInfo</c>,
    /// see <see cref="RefusesADiagnosticInfoValue"/>.
    /// </summary>
    private static IEnumerable<(NodeId NodeId, object Value)> OtherValues(ushort ns) =>
    [
        (new NodeId("Scalar_Variant", ns), "variant"),
        (new NodeId("Scalar_ExtensionObject", ns), new Opc.Ua.Range { Low = 1.5, High = 9.5 }),
        (new NodeId("Scalar_DataValue", ns), new DataValue(new Variant(7), StatusCodes.Good)),
        (new NodeId(1000u, ns), 1),
        (new NodeId("Id_String", ns), 2),
        (new NodeId(guidValues[1], ns), 3),
        (new NodeId(new byte[] { 1, 2, 3, 4 }, ns), 4),
        (new NodeId("ReadOnly_Int32", ns), 42),
        (new NodeId("Timestamped_Int32", ns), 42),
        (new NodeId("Historizing_Int32", ns), 42),
        (new NodeId("Static_Int32", ns), 7),
        (new NodeId("Temperature", ns), 20.0),
        (new NodeId("Temperature.EngineeringUnits", ns), new EUInformation
        {
            NamespaceUri = "http://www.opcfoundation.org/UA/units/un/cefact",
            UnitId = 4408652,
            DisplayName = new LocalizedText("°C"),
            Description = new LocalizedText("degree Celsius"),
        }),
        (new NodeId("Temperature.EURange", ns), new Opc.Ua.Range { Low = 0, High = 100 }),
        (new NodeId("Price", ns), 0.0),
        (new NodeId("Price.CurrencyUnit", ns), new CurrencyUnitType
        {
            NumericCode = 978,
            Exponent = 2,
            AlphabeticCode = "EUR",
            Currency = new LocalizedText("Euro"),
        }),
        (new NodeId("Mode", ns), "Auto"),
        (new NodeId("Mode.Selections", ns), new[] { "Auto", "Manual", "Off" }),
        (new NodeId("Mode.SelectionDescriptions", ns), new[]
        {
            new LocalizedText("Automatic control"), new LocalizedText("Manual control"), new LocalizedText("Disabled"),
        }),
        (new NodeId("Mode.RestrictToList", ns), true),
        (new NodeId("Child_000", ns), 0),
        (new NodeId("Child_149", ns), 149),
    ];
}
