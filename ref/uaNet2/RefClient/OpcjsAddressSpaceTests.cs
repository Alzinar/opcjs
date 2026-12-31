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
        using ISession session = await server.Connect();
        try
        {
            ushort ns = NamespaceIndex(session);
            (NodeId NodeId, Variant Value)[] expected = [.. ScalarsAndArrays(ns), .. OtherValues(ns)];

            ReadResponse response = await session.ReadAsync(
                null, 0, TimestampsToReturn.Neither, ToReadValueIds(expected.Select(item => item.NodeId)), CancellationToken.None);

            Assert.Equal(expected.Length, response.Results.Count);
            // Lists all differences instead of only the first one.
            Assert.Empty(expected.Zip(response.Results.ToArray()!)
                .Where(pair => pair.Second.StatusCode != StatusCodes.Good || pair.Second.WrappedValue != pair.First.Value)
                .Select(pair => $"{pair.First.NodeId}: expected {pair.First.Value}, got {pair.Second.WrappedValue} ({pair.Second.StatusCode})"));
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    [Fact]
    public async Task BrowsesTheObjectsFolder()
    {
        using ISession session = await server.Connect();
        try
        {
            ushort ns = NamespaceIndex(session);

            List<ReferenceDescription> references = await Browse(session, ObjectIds.ObjectsFolder);

            string[] names = [.. references.Where(reference => reference.BrowseName.NamespaceIndex == ns).Select(reference => reference.BrowseName.Name!)];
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
        using ISession session = await server.Connect();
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
        using ISession session = await server.Connect();
        try
        {
            var visited = new HashSet<NodeId>();
            var pending = new Queue<NodeId>([ObjectIds.TypesFolder]);
            while (pending.TryDequeue(out NodeId nodeId))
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
        using ISession session = await server.Connect();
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
        using ISession session = await server.Connect();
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
        using ISession session = await server.Connect();
        try
        {
            // Changes all the time, so its source timestamp is known.
            var integer = new NodeId("Integer", NamespaceIndex(session));

            ReadResponse response = await session.ReadAsync(
                null, 0, timestamps, ToReadValueIds([integer]), CancellationToken.None);

            DataValue value = response.Results[0];
            Assert.Equal(StatusCodes.Good, value.StatusCode);
            Assert.Equal(hasServerTimestamp, value.ServerTimestamp != DateTimeUtc.MinValue);
            Assert.Equal(hasSourceTimestamp, value.SourceTimestamp != DateTimeUtc.MinValue);
        }
        finally
        {
            await session.CloseAsync(CancellationToken.None);
        }
    }

    private static ushort NamespaceIndex(ISession session) =>
        (ushort)session.NamespaceUris.GetIndex(OpcjsServerFixture.NamespaceUri);

    private static ArrayOf<ReadValueId> ToReadValueIds(IEnumerable<NodeId> nodeIds) =>
        nodeIds.Select(nodeId => new ReadValueId { NodeId = nodeId, AttributeId = Attributes.Value }).ToArray().ToArrayOf();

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
            references.AddRange(result.References.ToArray()!);
            if (result.ContinuationPoint.IsNull || result.ContinuationPoint.Length == 0)
            {
                Assert.Equal(expectedSteps ?? step, step);
                return references;
            }
            result = (await session.BrowseNextAsync(null, false, [result.ContinuationPoint], CancellationToken.None)).Results[0];
        }
    }

    /// <summary>One scalar and one array of each built-in type.</summary>
    private static IEnumerable<(NodeId NodeId, Variant Value)> ScalarsAndArrays(ushort ns)
    {
        DateTimeUtc[] dateTimes =
        [
            new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            new DateTime(2021, 6, 15, 12, 30, 45, DateTimeKind.Utc),
        ];
        Uuid[] guids = [new Uuid(guidValues[0]), new Uuid(guidValues[1])];
        ByteString[] byteStrings = [ByteString.From([1, 2, 3, 4]), ByteString.From([5, 6])];
        XmlElement[] xmlElements = [XmlElement.From("<a>b</a>"), XmlElement.From("<c>d</c>")];
        NodeId[] nodeIds = [new NodeId("Integer", ns), new NodeId(85u)];
        ExpandedNodeId[] expandedNodeIds = [new ExpandedNodeId(nodeIds[0]), new ExpandedNodeId(nodeIds[1])];
        StatusCode[] statusCodes = [StatusCodes.BadUnexpectedError, StatusCodes.Good];
        QualifiedName[] qualifiedNames = [new QualifiedName("qname", ns), new QualifiedName("other", 0)];
        LocalizedText[] localizedTexts = [new LocalizedText("en", "text"), new LocalizedText("de", "Text")];

        (string Name, Variant Scalar, Variant Array)[] types =
        [
            ("Boolean", Variant.From(true), Variant.From(new[] { true, false }.ToArrayOf())),
            ("SByte", Variant.From((sbyte)-5), Variant.From(new sbyte[] { -5, 5 }.ToArrayOf())),
            ("Byte", Variant.From((byte)5), Variant.From(new byte[] { 5, 250 }.ToArrayOf())),
            ("Int16", Variant.From((short)-300), Variant.From(new short[] { -300, 300 }.ToArrayOf())),
            ("UInt16", Variant.From((ushort)300), Variant.From(new ushort[] { 300, 60000 }.ToArrayOf())),
            ("Int32", Variant.From(-70000), Variant.From(new[] { -70000, 70000 }.ToArrayOf())),
            ("UInt32", Variant.From(70000u), Variant.From(new[] { 70000u, 4000000000u }.ToArrayOf())),
            ("Int64", Variant.From(-5000000000L), Variant.From(new[] { -5000000000L, 5000000000L }.ToArrayOf())),
            ("UInt64", Variant.From(5000000000UL), Variant.From(new[] { 5000000000UL, 10000000000UL }.ToArrayOf())),
            ("Float", Variant.From(1.5f), Variant.From(new[] { 1.5f, -2.5f }.ToArrayOf())),
            ("Double", Variant.From(2.25), Variant.From(new[] { 2.25, -4.5 }.ToArrayOf())),
            ("String", Variant.From("hello"), Variant.From(new[] { "hello", "world" }.ToArrayOf())),
            ("DateTime", Variant.From(dateTimes[0]), Variant.From(dateTimes.ToArrayOf())),
            ("Guid", Variant.From(guids[0]), Variant.From(guids.ToArrayOf())),
            ("ByteString", Variant.From(byteStrings[0]), Variant.From(byteStrings.ToArrayOf())),
            ("XmlElement", Variant.From(xmlElements[0]), Variant.From(xmlElements.ToArrayOf())),
            ("NodeId", Variant.From(nodeIds[0]), Variant.From(nodeIds.ToArrayOf())),
            ("ExpandedNodeId", Variant.From(expandedNodeIds[0]), Variant.From(expandedNodeIds.ToArrayOf())),
            ("StatusCode", Variant.From(statusCodes[0]), Variant.From(statusCodes.ToArrayOf())),
            ("QualifiedName", Variant.From(qualifiedNames[0]), Variant.From(qualifiedNames.ToArrayOf())),
            ("LocalizedText", Variant.From(localizedTexts[0]), Variant.From(localizedTexts.ToArrayOf())),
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
    private static IEnumerable<(NodeId NodeId, Variant Value)> OtherValues(ushort ns) =>
    [
        (new NodeId("Scalar_Variant", ns), "variant"),
        (new NodeId("Scalar_ExtensionObject", ns), Variant.FromStructure(new Opc.Ua.Range { Low = 1.5, High = 9.5 })),
        (new NodeId("Scalar_DataValue", ns), Variant.From(new DataValue(new Variant(7), StatusCodes.Good))),
        (new NodeId(1000u, ns), 1),
        (new NodeId("Id_String", ns), 2),
        (new NodeId(guidValues[1], ns), 3),
        (new NodeId(ByteString.From([1, 2, 3, 4]), ns), 4),
        (new NodeId("ReadOnly_Int32", ns), 42),
        (new NodeId("Timestamped_Int32", ns), 42),
        (new NodeId("Historizing_Int32", ns), 42),
        (new NodeId("Static_Int32", ns), 7),
        (new NodeId("Temperature", ns), 20.0),
        (new NodeId("Temperature.EngineeringUnits", ns), Variant.FromStructure(new EUInformation
        {
            NamespaceUri = "http://www.opcfoundation.org/UA/units/un/cefact",
            UnitId = 4408652,
            DisplayName = new LocalizedText("°C"),
            Description = new LocalizedText("degree Celsius"),
        })),
        (new NodeId("Temperature.EURange", ns), Variant.FromStructure(new Opc.Ua.Range { Low = 0, High = 100 })),
        (new NodeId("Price", ns), 0.0),
        (new NodeId("Price.CurrencyUnit", ns), Variant.FromStructure(new CurrencyUnitType
        {
            NumericCode = 978,
            Exponent = 2,
            AlphabeticCode = "EUR",
            Currency = new LocalizedText("Euro"),
        })),
        (new NodeId("Mode", ns), "Auto"),
        (new NodeId("Mode.Selections", ns), Variant.From(new[] { "Auto", "Manual", "Off" }.ToArrayOf())),
        (new NodeId("Mode.SelectionDescriptions", ns), Variant.From(new[]
        {
            new LocalizedText("Automatic control"), new LocalizedText("Manual control"), new LocalizedText("Disabled"),
        }.ToArrayOf())),
        (new NodeId("Mode.RestrictToList", ns), true),
        (new NodeId("Child_000", ns), 0),
        (new NodeId("Child_149", ns), 149),
    ];
}
