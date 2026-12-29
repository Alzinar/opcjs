using System.Security.Cryptography;
using System.Text;
using Opc.Ua;
using Opc.Ua.Server;

namespace RefServer;

/// <summary>Creates the <see cref="RefNodeManager"/> when the server starts.</summary>
internal sealed class RefNodeManagerFactory(RequestCounts requestCounts) : IAsyncNodeManagerFactory
{
    /// <inheritdoc/>
    public ArrayOf<string> NamespacesUris => [RefNodeManager.NamespaceUri];

    /// <inheritdoc/>
    public ValueTask<IAsyncNodeManager> CreateAsync(
        IServerInternal server, ApplicationConfiguration configuration, CancellationToken cancellationToken = default) =>
        ValueTask.FromResult<IAsyncNodeManager>(new RefNodeManager(server, configuration, requestCounts));
}

/// <summary>
/// Node manager that exposes the address space shared by all RefServers (see "Common address
/// space" in ref/README.md). Expected values are verified by tst/node/tests/commonAddressSpace.ts.
/// </summary>
internal sealed class RefNodeManager : AsyncCustomNodeManager
{
    /// <summary>Namespace of all nodes of this node manager.</summary>
    public const string NamespaceUri = "http://opcjs.dev/UA/RefServer/";

    private const int ManyChildrenCount = 150;
    private const int LargeArrayLength = 20_000;
    private static readonly TimeSpan changeInterval = TimeSpan.FromMilliseconds(200);

    private static readonly Guid[] guidValues =
    [
        Guid.Parse("72962b91-fa75-4ae6-8d28-b404dc7daf63"),
        Guid.Parse("1b4e28ba-2fa1-11d2-883f-b9a761bde3fb"),
    ];

    private readonly RequestCounts requestCounts;
    private readonly CancellationTokenSource stopping = new();
    private readonly List<NodeState> rootNodes = [];
    private Task changes = Task.CompletedTask;

    /// <summary>Creates the node manager; its nodes follow in <see cref="CreateAddressSpaceAsync"/>.</summary>
    public RefNodeManager(IServerInternal server, ApplicationConfiguration configuration, RequestCounts requestCounts)
        : base(server, configuration, NamespaceUri)
    {
        this.requestCounts = requestCounts;
    }

    /// <inheritdoc/>
    public override async ValueTask CreateAddressSpaceAsync(
        IDictionary<NodeId, IList<IReference>> externalReferences, CancellationToken cancellationToken = default)
    {
        BaseDataVariableState integer = CreateVariable(null, "Integer", DataTypeIds.Int32, ValueRanks.Scalar, 0);
        rootNodes.Add(integer);
        BaseDataVariableState int64Array = CreateVariable(
            null, "Int64Array", DataTypeIds.Int64, ValueRanks.OneDimension, Variant.From([0L]));
        int64Array.OnSimpleWriteValue = (ISystemContext _, NodeState _, ref Variant _) =>
        {
            requestCounts.AddWrite();
            return ServiceResult.Good;
        };
        rootNodes.Add(int64Array);

        AddScalarsAndArrays();
        AddNodeIds();
        AddAccessLevelVariants();
        AddManyChildren();
        AddMethods();
        AddProtectedNodes();
        AddBaseInfo();

        BaseDataVariableState triangle = CreateVariable(null, "Triangle", DataTypeIds.Double, ValueRanks.Scalar, 0.0);
        rootNodes.Add(triangle);

        foreach (NodeState node in rootNodes)
        {
            node.AddReference(ReferenceTypeIds.Organizes, true, ObjectIds.ObjectsFolder);
            await AddPredefinedNodeAsync(SystemContext, node, PredefinedNodeRegistration.TopLevel, cancellationToken);
        }
        // Links the nodes below the standard Objects folder, which belongs to another node manager.
        await AddReverseReferencesAsync(externalReferences, cancellationToken);

        changes = ChangeValues(integer, triangle, stopping.Token);
    }

    /// <inheritdoc/>
    public override async ValueTask DeleteAddressSpaceAsync(CancellationToken cancellationToken = default)
    {
        await stopping.CancelAsync();
        await changes;
        await base.DeleteAddressSpaceAsync(cancellationToken);
    }

    private void AddScalarsAndArrays()
    {
        FolderState scalars = CreateFolder("Scalars");
        FolderState arrays = CreateFolder("Arrays");

        DateTimeUtc[] dateTimes =
        [
            new DateTime(2020, 1, 1, 0, 0, 0, DateTimeKind.Utc),
            new DateTime(2021, 6, 15, 12, 30, 45, DateTimeKind.Utc),
        ];
        Uuid[] guids = [new Uuid(guidValues[0]), new Uuid(guidValues[1])];
        ByteString[] byteStrings = [ByteString.From([1, 2, 3, 4]), ByteString.From([5, 6])];
        XmlElement[] xmlElements = [XmlElement.From("<a>b</a>"), XmlElement.From("<c>d</c>")];
        NodeId[] nodeIds = [new NodeId("Integer", NamespaceIndex), new NodeId(85u)];
        ExpandedNodeId[] expandedNodeIds = [new ExpandedNodeId(nodeIds[0]), new ExpandedNodeId(nodeIds[1])];
        StatusCode[] statusCodes = [StatusCodes.BadUnexpectedError, StatusCodes.Good];
        QualifiedName[] qualifiedNames = [new QualifiedName("qname", NamespaceIndex), new QualifiedName("other", 0)];
        LocalizedText[] localizedTexts = [new LocalizedText("en", "text"), new LocalizedText("de", "Text")];

        (string Name, NodeId DataType, Variant Scalar, Variant Array)[] types =
        [
            ("Boolean", DataTypeIds.Boolean, Variant.From(true), Variant.From(new bool[] { true, false }.ToArrayOf())),
            ("SByte", DataTypeIds.SByte, Variant.From((sbyte)-5), Variant.From(new sbyte[] { (sbyte)-5, (sbyte)5 }.ToArrayOf())),
            ("Byte", DataTypeIds.Byte, Variant.From((byte)5), Variant.From(new byte[] { (byte)5, (byte)250 }.ToArrayOf())),
            ("Int16", DataTypeIds.Int16, Variant.From((short)-300), Variant.From(new short[] { (short)-300, (short)300 }.ToArrayOf())),
            ("UInt16", DataTypeIds.UInt16, Variant.From((ushort)300), Variant.From(new ushort[] { (ushort)300, (ushort)60000 }.ToArrayOf())),
            ("Int32", DataTypeIds.Int32, Variant.From(-70000), Variant.From(new int[] { -70000, 70000 }.ToArrayOf())),
            ("UInt32", DataTypeIds.UInt32, Variant.From(70000u), Variant.From(new uint[] { 70000u, 4000000000u }.ToArrayOf())),
            ("Int64", DataTypeIds.Int64, Variant.From(-5000000000L), Variant.From(new long[] { -5000000000L, 5000000000L }.ToArrayOf())),
            ("UInt64", DataTypeIds.UInt64, Variant.From(5000000000UL), Variant.From(new ulong[] { 5000000000UL, 10000000000UL }.ToArrayOf())),
            ("Float", DataTypeIds.Float, Variant.From(1.5f), Variant.From(new float[] { 1.5f, -2.5f }.ToArrayOf())),
            ("Double", DataTypeIds.Double, Variant.From(2.25), Variant.From(new double[] { 2.25, -4.5 }.ToArrayOf())),
            ("String", DataTypeIds.String, Variant.From("hello"), Variant.From(new string[] { "hello", "world" }.ToArrayOf())),
            ("DateTime", DataTypeIds.DateTime, Variant.From(dateTimes[0]), Variant.From(dateTimes.ToArrayOf())),
            ("Guid", DataTypeIds.Guid, Variant.From(guids[0]), Variant.From(guids.ToArrayOf())),
            ("ByteString", DataTypeIds.ByteString, Variant.From(byteStrings[0]), Variant.From(byteStrings.ToArrayOf())),
            ("XmlElement", DataTypeIds.XmlElement, Variant.From(xmlElements[0]), Variant.From(xmlElements.ToArrayOf())),
            ("NodeId", DataTypeIds.NodeId, Variant.From(nodeIds[0]), Variant.From(nodeIds.ToArrayOf())),
            ("ExpandedNodeId", DataTypeIds.ExpandedNodeId, Variant.From(expandedNodeIds[0]), Variant.From(expandedNodeIds.ToArrayOf())),
            ("StatusCode", DataTypeIds.StatusCode, Variant.From(statusCodes[0]), Variant.From(statusCodes.ToArrayOf())),
            ("QualifiedName", DataTypeIds.QualifiedName, Variant.From(qualifiedNames[0]), Variant.From(qualifiedNames.ToArrayOf())),
            ("LocalizedText", DataTypeIds.LocalizedText, Variant.From(localizedTexts[0]), Variant.From(localizedTexts.ToArrayOf())),
        ];

        foreach ((string name, NodeId dataType, Variant scalar, Variant array) in types)
        {
            scalars.AddChild(CreateVariable(scalars, $"Scalar_{name}", dataType, ValueRanks.Scalar, scalar));
            arrays.AddChild(CreateVariable(arrays, $"Array_{name}", dataType, ValueRanks.OneDimension, array));
        }

        scalars.AddChild(CreateVariable(scalars, "Scalar_Variant", DataTypeIds.BaseDataType, ValueRanks.Scalar, "variant"));
        scalars.AddChild(CreateVariable(scalars, "Scalar_ExtensionObject", DataTypeIds.Structure, ValueRanks.Scalar,
            Variant.FromStructure(new Opc.Ua.Range { Low = 1.5, High = 9.5 })));
        scalars.AddChild(CreateVariable(scalars, "Scalar_DataValue", DataTypeIds.DataValue, ValueRanks.Scalar,
            Variant.From(new DataValue(new Variant(7), StatusCodes.Good))));
        // A Variant cannot contain a DiagnosticInfo (OPC 10000-6 §5.1.9), so the variable has no value.
        scalars.AddChild(CreateVariable(scalars, "Scalar_DiagnosticInfo", DataTypeIds.DiagnosticInfo, ValueRanks.Scalar, Variant.Null));

        // Larger than a single chunk, so reads/writes exercise multi-chunk messages.
        arrays.AddChild(CreateVariable(arrays, "LargeDoubleArray", DataTypeIds.Double, ValueRanks.OneDimension,
            Variant.From(Enumerable.Range(0, LargeArrayLength).Select(index => (double)index).ToArray().ToArrayOf())));

        rootNodes.Add(scalars);
        rootNodes.Add(arrays);
    }

    private void AddNodeIds()
    {
        FolderState nodeIds = CreateFolder("NodeIds");
        var identifiers = new (string Name, NodeId NodeId, int Value)[]
        {
            ("Id_Numeric", new NodeId(1000u, NamespaceIndex), 1),
            ("Id_String", new NodeId("Id_String", NamespaceIndex), 2),
            ("Id_Guid", new NodeId(guidValues[1], NamespaceIndex), 3),
            ("Id_Opaque", new NodeId(ByteString.From([1, 2, 3, 4]), NamespaceIndex), 4),
        };
        foreach (var (name, nodeId, value) in identifiers)
        {
            BaseDataVariableState variable = CreateVariable(nodeIds, name, DataTypeIds.Int32, ValueRanks.Scalar, value);
            variable.NodeId = nodeId;
            nodeIds.AddChild(variable);
        }
        rootNodes.Add(nodeIds);
    }

    private void AddAccessLevelVariants()
    {
        rootNodes.Add(CreateVariable(null, "ReadOnly_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42, AccessLevels.CurrentRead));
        rootNodes.Add(CreateVariable(null, "WriteOnly_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42, AccessLevels.CurrentWrite));
        rootNodes.Add(CreateVariable(null, "Timestamped_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42,
            (byte)(AccessLevels.CurrentReadOrWrite | AccessLevels.StatusWrite | AccessLevels.TimestampWrite)));

        BaseDataVariableState historizing = CreateVariable(null, "Historizing_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42,
            (byte)(AccessLevels.CurrentRead | AccessLevels.HistoryRead));
        historizing.Historizing = true;
        rootNodes.Add(historizing);

        rootNodes.Add(CreateVariable(null, "Static_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 7));
    }

    private void AddManyChildren()
    {
        FolderState manyChildren = CreateFolder("ManyChildren");
        for (int index = 0; index < ManyChildrenCount; index++)
        {
            manyChildren.AddChild(CreateVariable(manyChildren, $"Child_{index:D3}", DataTypeIds.Int32, ValueRanks.Scalar, index));
        }
        rootNodes.Add(manyChildren);
    }

    private void AddMethods()
    {
        var methods = new BaseObjectState(null)
        {
            NodeId = new NodeId("Methods", NamespaceIndex),
            BrowseName = new QualifiedName("Methods", NamespaceIndex),
            DisplayName = new LocalizedText("Methods"),
            TypeDefinitionId = ObjectTypeIds.BaseObjectType,
            ReferenceTypeId = ReferenceTypeIds.Organizes,
            EventNotifier = EventNotifiers.None,
        };

        AddMethod(methods, "Add",
            [CreateArgument("a", DataTypeIds.Int32), CreateArgument("b", DataTypeIds.Int32)],
            CreateArgument("sum", DataTypeIds.Int32),
            input =>
            {
                requestCounts.AddCall();
                return unchecked(input[0].GetInt32() + input[1].GetInt32());
            });

        AddSlowMethod(methods);

        AddMethod(methods, "HashStringToMd5",
            [CreateArgument("input", DataTypeIds.String)],
            CreateArgument("hash", DataTypeIds.ByteString),
            input => ByteString.From(MD5.HashData(Encoding.UTF8.GetBytes(input[0].GetString() ?? string.Empty))));

        AddMethod(methods, "Md5HashToHex",
            [CreateArgument("hash", DataTypeIds.ByteString)],
            CreateArgument("hex", DataTypeIds.String),
            input => Convert.ToHexStringLower(input[0].GetByteString().Span));

        AddMethod(methods, "HexToBytes",
            [CreateArgument("hex", DataTypeIds.String)],
            CreateArgument("bytes", DataTypeIds.ByteString),
            input => ByteString.From(Convert.FromHexString(input[0].GetString() ?? string.Empty)));

        AddMethod(methods, "EchoByteString",
            [CreateArgument("input", DataTypeIds.ByteString)],
            CreateArgument("output", DataTypeIds.ByteString),
            input => input[0]);

        AddMethod(methods, "EchoLocalizedText",
            [CreateArgument("input", DataTypeIds.LocalizedText)],
            CreateArgument("output", DataTypeIds.LocalizedText),
            input => input[0]);

        AddMethod(methods, "EchoLocalizedTextArray",
            [CreateArgument("input", DataTypeIds.LocalizedText, ValueRanks.OneDimension)],
            CreateArgument("output", DataTypeIds.LocalizedText, ValueRanks.OneDimension),
            input => input[0]);

        AddMethod(methods, "SumDoubleArray",
            [CreateArgument("values", DataTypeIds.Double, ValueRanks.OneDimension)],
            CreateArgument("sum", DataTypeIds.Double),
            input =>
            {
                double sum = 0;
                foreach (double value in input[0].GetDoubleArray())
                {
                    sum += value;
                }
                return sum;
            });

        rootNodes.Add(methods);
    }

    /// <summary>
    /// Adds <c>Slow(ms)</c>, which completes after that time, or fails with
    /// Bad_RequestCancelledByClient if it is cancelled (Cancel service).
    /// </summary>
    private void AddSlowMethod(BaseObjectState parent)
    {
        MethodState slow = CreateMethod(parent, "Slow", [CreateArgument("ms", DataTypeIds.UInt32)], []);
        slow.OnCallMethod2Async = async (_, _, _, input, _, cancellationToken) =>
        {
            try
            {
                await Task.Delay(TimeSpan.FromMilliseconds(input[0].GetUInt32()), cancellationToken);
                return ServiceResult.Good;
            }
            catch (OperationCanceledException)
            {
                return new ServiceResult(StatusCodes.BadRequestCancelledByClient);
            }
        };
    }

    /// <summary>Adds a method with one result. A <see cref="FormatException"/> means an invalid argument.</summary>
    private void AddMethod(
        BaseObjectState parent, string name, Argument[] inputs, Argument result, Func<ArrayOf<Variant>, Variant> execute)
    {
        CreateMethod(parent, name, inputs, [result]).OnCallMethod = (_, _, input, output) =>
        {
            try
            {
                output[0] = execute(input);
                return ServiceResult.Good;
            }
            catch (FormatException)
            {
                return new ServiceResult(StatusCodes.BadInvalidArgument);
            }
        };
    }

    /// <summary>Adds nodes that depend on the roles of the user, or on the security of the channel.</summary>
    private void AddProtectedNodes()
    {
        static RolePermissionType Allow(NodeId role, PermissionType permissions) =>
            new() { RoleId = role, Permissions = (uint)permissions };

        const PermissionType browseAndRead = PermissionType.Browse | PermissionType.Read;
        FolderState folder = CreateFolder("Permissions");

        BaseDataVariableState protectedVariable = CreateVariable(folder, "Protected_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42);
        protectedVariable.RolePermissions =
        [
            Allow(ObjectIds.WellKnownRole_Anonymous, PermissionType.Browse),
            Allow(ObjectIds.WellKnownRole_AuthenticatedUser, browseAndRead),
            Allow(ObjectIds.WellKnownRole_Operator, browseAndRead | PermissionType.Write),
            Allow(ObjectIds.WellKnownRole_SecurityAdmin, PermissionType.Browse | PermissionType.ReadRolePermissions),
        ];
        ShowUserPermissions(protectedVariable);
        folder.AddChild(protectedVariable);

        BaseDataVariableState hidden = CreateVariable(folder, "Hidden_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42);
        hidden.RolePermissions = [Allow(ObjectIds.WellKnownRole_AuthenticatedUser, browseAndRead)];
        ShowUserPermissions(hidden);
        folder.AddChild(hidden);

        BaseDataVariableState encrypted = CreateVariable(folder, "Encrypted_Int32", DataTypeIds.Int32, ValueRanks.Scalar, 42);
        encrypted.AccessRestrictions = AccessRestrictionType.EncryptionRequired;
        folder.AddChild(encrypted);

        MethodState method = CreateMethod(folder, "Protected", [], []);
        method.OnCallMethod = (_, _, _, _) => ServiceResult.Good;
        method.RolePermissions =
        [
            Allow(ObjectIds.WellKnownRole_Anonymous, PermissionType.Browse),
            Allow(ObjectIds.WellKnownRole_AuthenticatedUser, PermissionType.Browse),
            Allow(ObjectIds.WellKnownRole_Operator, PermissionType.Browse | PermissionType.Call),
        ];
        ShowUserPermissions(method);
        rootNodes.Add(folder);
    }

    /// <summary>
    /// Makes the attributes that depend on the user tell the truth. The stack enforces the permissions, but
    /// leaves these attributes to the application.
    /// </summary>
    private static void ShowUserPermissions(NodeState node)
    {
        static bool HasRole(ISystemContext context, RolePermissionType entry) =>
            ((ISessionSystemContext)context).UserIdentity?.GrantedRoleIds.Contains(entry.RoleId) == true;

        static bool Has(ISystemContext context, NodeState node, PermissionType permission) =>
            !node.RolePermissions
                .Filter(entry => HasRole(context, entry) && (entry.Permissions & (uint)permission) != 0).IsEmpty;

        node.OnReadUserRolePermissions = (ISystemContext context, NodeState source, ref ArrayOf<RolePermissionType> value) =>
        {
            value = source.RolePermissions.Filter(entry => HasRole(context, entry));
            return ServiceResult.Good;
        };
        if (node is BaseVariableState variable)
        {
            variable.OnReadUserAccessLevel = (ISystemContext context, NodeState source, ref byte value) =>
            {
                value = (byte)((Has(context, source, PermissionType.Read) ? AccessLevels.CurrentRead : 0) |
                    (Has(context, source, PermissionType.Write) ? AccessLevels.CurrentWrite : 0));
                return ServiceResult.Good;
            };
        }
        if (node is MethodState method)
        {
            method.OnReadUserExecutable = (ISystemContext context, NodeState source, ref bool value) =>
            {
                value = Has(context, source, PermissionType.Call);
                return ServiceResult.Good;
            };
        }
    }

    private static Argument CreateArgument(string name, NodeId dataType, int valueRank = ValueRanks.Scalar) =>
        new() { Name = name, DataType = dataType, ValueRank = valueRank };

    private MethodState CreateMethod(BaseObjectState parent, string name, Argument[] inputs, Argument[] outputs)
    {
        string baseId = $"{parent.BrowseName.Name}.{name}";
        var method = new MethodState(parent)
        {
            NodeId = new NodeId(baseId, NamespaceIndex),
            BrowseName = new QualifiedName(name, NamespaceIndex),
            DisplayName = new LocalizedText(name),
            ReferenceTypeId = ReferenceTypeIds.HasComponent,
            Executable = true,
            UserExecutable = true,
        };
        method.InputArguments = CreateArgumentsProperty(method, $"{baseId}.InputArguments", BrowseNames.InputArguments, inputs);
        method.OutputArguments = CreateArgumentsProperty(method, $"{baseId}.OutputArguments", BrowseNames.OutputArguments, outputs);
        parent.AddChild(method);
        return method;
    }

    private PropertyState<ArrayOf<Argument>> CreateArgumentsProperty(
        MethodState parent, string nodeId, string browseName, Argument[] arguments)
    {
        PropertyState<ArrayOf<Argument>> property =
            PropertyState<ArrayOf<Argument>>.With<StructureBuilder<Argument>>(parent, arguments.ToArrayOf());
        property.NodeId = new NodeId(nodeId, NamespaceIndex);
        property.BrowseName = new QualifiedName(browseName);
        property.DisplayName = new LocalizedText(browseName);
        property.TypeDefinitionId = VariableTypeIds.PropertyType;
        property.ReferenceTypeId = ReferenceTypeIds.HasProperty;
        property.DataType = DataTypeIds.Argument;
        property.ValueRank = ValueRanks.OneDimension;
        property.StatusCode = StatusCodes.Good;
        return property;
    }

    private void AddBaseInfo()
    {
        BaseDataVariableState temperature = CreateVariable(null, "Temperature", DataTypeIds.Double, ValueRanks.Scalar, 20.0);
        AddProperty(temperature, "EngineeringUnits", DataTypeIds.EUInformation, ValueRanks.Scalar, Variant.FromStructure(new EUInformation
        {
            NamespaceUri = "http://www.opcfoundation.org/UA/units/un/cefact",
            UnitId = 4408652,
            DisplayName = new LocalizedText("°C"),
            Description = new LocalizedText("degree Celsius"),
        }));
        AddProperty(temperature, "EURange", DataTypeIds.Range, ValueRanks.Scalar, Variant.FromStructure(new Opc.Ua.Range { Low = 0, High = 100 }));
        rootNodes.Add(temperature);

        BaseDataVariableState price = CreateVariable(null, "Price", DataTypeIds.Double, ValueRanks.Scalar, 0.0);
        AddProperty(price, "CurrencyUnit", new NodeId(23498u), ValueRanks.Scalar, Variant.FromStructure(new CurrencyUnitType
        {
            NumericCode = 978,
            Exponent = 2,
            AlphabeticCode = "EUR",
            Currency = new LocalizedText("Euro"),
        }));
        rootNodes.Add(price);

        BaseDataVariableState mode = CreateVariable(null, "Mode", DataTypeIds.String, ValueRanks.Scalar, "Auto");
        AddProperty(mode, "Selections", DataTypeIds.String, ValueRanks.OneDimension, Variant.From(new[] { "Auto", "Manual", "Off" }.ToArrayOf()));
        AddProperty(mode, "SelectionDescriptions", DataTypeIds.LocalizedText, ValueRanks.OneDimension, Variant.From(new[]
        {
            new LocalizedText("Automatic control"), new LocalizedText("Manual control"), new LocalizedText("Disabled"),
        }.ToArrayOf()));
        AddProperty(mode, "RestrictToList", DataTypeIds.Boolean, ValueRanks.Scalar, true);
        rootNodes.Add(mode);
    }

    private void AddProperty(BaseDataVariableState owner, string name, NodeId dataType, int valueRank, Variant value)
    {
        var property = new PropertyState(owner)
        {
            NodeId = new NodeId($"{owner.BrowseName.Name}.{name}", NamespaceIndex),
            BrowseName = new QualifiedName(name, NamespaceIndex),
            DisplayName = new LocalizedText(name),
            TypeDefinitionId = VariableTypeIds.PropertyType,
            ReferenceTypeId = ReferenceTypeIds.HasProperty,
            DataType = dataType,
            ValueRank = valueRank,
            AccessLevel = AccessLevels.CurrentRead,
            UserAccessLevel = AccessLevels.CurrentRead,
            WrappedValue = value,
            StatusCode = StatusCodes.Good,
            Timestamp = DateTimeUtc.Now,
        };
        owner.AddChild(property);
    }

    private FolderState CreateFolder(string name)
    {
        return new FolderState(null)
        {
            NodeId = new NodeId(name, NamespaceIndex),
            BrowseName = new QualifiedName(name, NamespaceIndex),
            DisplayName = new LocalizedText(name),
            TypeDefinitionId = ObjectTypeIds.FolderType,
            ReferenceTypeId = ReferenceTypeIds.Organizes,
            EventNotifier = EventNotifiers.None,
        };
    }

    private BaseDataVariableState CreateVariable(
        NodeState? parent, string name, NodeId dataType, int valueRank, Variant value, byte accessLevel = AccessLevels.CurrentReadOrWrite)
    {
        var variable = new BaseDataVariableState(parent)
        {
            NodeId = new NodeId(name, NamespaceIndex),
            BrowseName = new QualifiedName(name, NamespaceIndex),
            DisplayName = new LocalizedText(name),
            TypeDefinitionId = VariableTypeIds.BaseDataVariableType,
            ReferenceTypeId = ReferenceTypeIds.Organizes,
            DataType = dataType,
            ValueRank = valueRank,
            AccessLevel = accessLevel,
            UserAccessLevel = accessLevel,
            WrappedValue = value,
            StatusCode = StatusCodes.Good,
            Timestamp = DateTimeUtc.Now,
        };
        if (valueRank == ValueRanks.OneDimension)
        {
            variable.ArrayDimensions = [0];
        }
        return variable;
    }

    /// <summary>Changes values periodically, so subscribing clients observe changes without a write.</summary>
    private async Task ChangeValues(
        BaseDataVariableState integer, BaseDataVariableState triangle, CancellationToken cancellationToken)
    {
        using var timer = new PeriodicTimer(changeInterval);
        int height = 0;
        int step = 1;
        try
        {
            while (await timer.WaitForNextTickAsync(cancellationToken))
            {
                Publish(integer, integer.WrappedValue.GetInt32() + 1);

                height += step;
                if (height is >= 100 or <= 0)
                {
                    step = -step;
                }
                Publish(triangle, (double)height);
            }
        }
        catch (OperationCanceledException)
        {
            // Expected on shutdown.
        }
    }

    /// <summary>Sets a value and notifies the subscriptions.</summary>
    private void Publish(BaseDataVariableState variable, Variant value)
    {
        variable.WrappedValue = value;
        variable.Timestamp = DateTimeUtc.Now;
        variable.ClearChangeMasks(SystemContext, false);
    }
}
