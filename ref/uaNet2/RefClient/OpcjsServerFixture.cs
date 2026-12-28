using System.Diagnostics;
using System.Net.Http.Json;
using Opc.Ua;
using Opc.Ua.Bindings;
using Opc.Ua.Client;
using Opc.Ua.Client.Subscriptions;
using Opc.Ua.Configuration;

namespace RefClient;

/// <summary>
/// Starts the opcjs RefServer (ref/opcjs/RefServer, <c>node dist/index.js</c>) plus TLS proxies in
/// front of its two endpoints, and connects clients to it. Used once for the whole test run.
/// Set <c>OPCUA_EXTERNAL_SERVER=1</c> to use an already running RefServer instead.
/// </summary>
public sealed class OpcjsServerFixture : IAsyncLifetime
{
    /// <summary>Port that the server advertises, which is not the one of the proxy.</summary>
    public const int ServerPort = 62547;

    /// <summary>URL of the server for connections over TCP, which need no proxy.</summary>
    public const string TcpEndpointUrl = "opc.tcp://localhost:62560/RefServer";

    /// <summary>Namespace of the common address space.</summary>
    public const string NamespaceUri = "http://opcjs.dev/UA/RefServer/";

    private const int controlPort = 62548;
    /// <summary>Port of the second server in the same process, which only accepts trusted clients.</summary>
    private const int strictServerPort = 62550;

    private readonly HttpClient controlClient = new() { BaseAddress = new Uri($"http://127.0.0.1:{controlPort}") };
    private readonly DefaultTransportBindingRegistry transports = DefaultTransportBindingRegistry.WithDefaultTcp();
    private readonly List<ClientChannelManager> channelManagers = [];
    private Process? server;
    private TlsTerminatingProxy? proxy;
    private TlsTerminatingProxy? strictProxy;
    private ApplicationConfiguration? configuration;

    /// <summary>Discards all logs.</summary>
    public ITelemetryContext Telemetry { get; } = DefaultTelemetry.Create(_ => { });

    /// <summary>The URL the client dials: the TLS proxy in front of opcjs-server's plain ws:// listener.</summary>
    public string EndpointUrl => CreateUrl(proxy);

    /// <summary>Like <see cref="EndpointUrl"/>, for the server that only accepts trusted clients.</summary>
    public string StrictEndpointUrl => CreateUrl(strictProxy);

    public ApplicationConfiguration Configuration => configuration ?? throw CreateNotInitializedException();

    /// <inheritdoc/>
    public async Task InitializeAsync()
    {
        if (Environment.GetEnvironmentVariable("OPCUA_EXTERNAL_SERVER") != "1")
        {
            server = await StartServer(Path.Combine(FindRepoRoot(), "ref", "opcjs", "RefServer"));
        }
        proxy = new TlsTerminatingProxy(ServerPort);
        strictProxy = new TlsTerminatingProxy(strictServerPort);
        transports.RegisterChannelFactory(new OpcWssTransportChannelFactory());
        configuration = await CreateConfiguration("pki");
    }

    /// <inheritdoc/>
    public async Task DisposeAsync()
    {
        foreach (ClientChannelManager manager in channelManagers)
        {
            await manager.DisposeAsync();
        }
        strictProxy?.Dispose();
        proxy?.Dispose();
        controlClient.Dispose();
        if (server is { HasExited: false })
        {
            server.Kill(entireProcessTree: true);
            await server.WaitForExitAsync();
        }
        server?.Dispose();
    }

    /// <summary>
    /// Builds a client configuration whose certificates are kept in <paramref name="pkiDirectory"/>
    /// below the client's folder in the repo-root <c>tmp/</c>. The first use of a directory creates
    /// new client certificates.
    /// </summary>
    public async Task<ApplicationConfiguration> CreateConfiguration(string pkiDirectory)
    {
        const string applicationName = "RefClient";
        string pkiRoot = Path.Combine(FindRepoRoot(), "tmp", "ref", "uaNet2", applicationName, pkiDirectory);
        var application = new ApplicationInstance(Telemetry)
        {
            ApplicationName = applicationName,
            ApplicationType = ApplicationType.Client,
        };
        // Every kind of key that a security policy requires needs its own certificate.
        CertificateIdentifier[] applicationCertificates =
        [
            .. new[]
            {
                ObjectTypeIds.RsaSha256ApplicationCertificateType,
                ObjectTypeIds.EccNistP256ApplicationCertificateType,
                ObjectTypeIds.EccNistP384ApplicationCertificateType,
            }.Select(certificateType => new CertificateIdentifier
            {
                StoreType = CertificateStoreType.Directory,
                StorePath = Path.Combine(pkiRoot, "own"),
                SubjectName = $"CN={applicationName}, O=opcjs, DC=localhost",
                CertificateType = certificateType,
            }),
        ];

        ApplicationConfiguration result = await application
            .Build($"urn:localhost:opcjs:{applicationName}", $"uri:opcjs.dev:{applicationName}")
            .AsClient()
            .AddSecurityConfiguration(applicationCertificates, pkiRoot)
            // For tests only; also applies to the TLS certificates of the proxies.
            .SetAutoAcceptUntrustedCertificates(true)
            .CreateAsync();
        await application.CheckApplicationInstanceCertificatesAsync(silent: true);
        return result;
    }

    /// <summary>Discovers the server's endpoints through the proxy.</summary>
    public Task<ArrayOf<EndpointDescription>> GetEndpoints() =>
        GetEndpoints(CreateChannelManager(Configuration), EndpointUrl);

    /// <summary>
    /// Opens an anonymous session to the server. Every mode except <see cref="MessageSecurityMode.None"/>
    /// uses <paramref name="securityPolicy"/>.
    /// </summary>
    public Task<ISession> Connect(
        MessageSecurityMode mode = MessageSecurityMode.None, string securityPolicy = SecurityPolicies.Basic256Sha256) =>
        Connect(Configuration, EndpointUrl, mode, securityPolicy);

    /// <summary>
    /// Opens a session, on a channel of its own, to the server behind one of the proxies. It is anonymous
    /// without <paramref name="identity"/>. The client renews its security token before
    /// <paramref name="tokenLifetimeMs"/> is over, or else after the default time of the stack, and tells
    /// <paramref name="onToken"/> about each renewal.
    /// </summary>
    public async Task<ISession> Connect(
        ApplicationConfiguration client,
        string endpointUrl,
        MessageSecurityMode mode,
        string securityPolicy = SecurityPolicies.Basic256Sha256,
        int? tokenLifetimeMs = null,
        Action<TransportChannelDiagnostic>? onToken = null,
        IUserIdentity? identity = null)
    {
        // Sessions of the same manager would share a channel.
        ClientChannelManager channels = CreateChannelManager(client);
        EndpointDescription description = (await GetEndpoints(channels, endpointUrl)).ToArray()!
            .First(endpoint => HaveSameTransport(endpoint.EndpointUrl!, endpointUrl) && endpoint.SecurityMode == mode &&
                (mode == MessageSecurityMode.None || endpoint.SecurityPolicyUri == securityPolicy));
        // The server advertises its own (plain ws://) port; dial the TLS proxy instead.
        description.EndpointUrl = endpointUrl;

        channels.OnDiagnostics += (_, token) => onToken?.Invoke(token);
        EndpointConfiguration channelSettings = EndpointConfiguration.Create(client);
        channelSettings.SecurityTokenLifetime = tokenLifetimeMs ?? channelSettings.SecurityTokenLifetime;

        var sessions = new ChannelManagerSessionFactory(
            channels, Telemetry, engineFactory: DefaultSubscriptionEngineFactory.Instance);
        return await sessions.CreateAsync(
            client,
            new ConfiguredEndpoint(null, description, channelSettings),
            updateBeforeConnect: false,
            sessionName: "RefClient",
            sessionTimeout: 60_000,
            identity ?? new UserIdentity(),
            preferredLocales: default);
    }

    /// <summary>Adds the client certificates of a configuration to the trust list of the strict server.</summary>
    public async Task TrustClient(ApplicationConfiguration client)
    {
        string directory = client.SecurityConfiguration.ApplicationCertificates[0].StorePath!;
        foreach (string file in Directory.GetFiles(Path.Combine(directory, "certs")))
        {
            await SendCommand($"TrustClient {Convert.ToBase64String(await File.ReadAllBytesAsync(file))}");
        }
    }

    /// <summary>Returns the number of sessions that are open on the server.</summary>
    public async Task<int> CountSessions() => int.Parse(await SendCommand("SessionCount"));

    /// <summary>Changes the server's reported <c>Server/ServerStatus/State</c>.</summary>
    public async Task SetServerState(string state, DateTimeOffset? estimatedReturnTime = null)
    {
        using HttpResponseMessage response = await controlClient.PostAsJsonAsync(
            "/server-state", new { state, estimatedReturnTime = estimatedReturnTime?.ToUnixTimeMilliseconds() });
        response.EnsureSuccessStatusCode();
    }

    /// <summary>Sends a command to the test-only control endpoint of the server and returns its reply.</summary>
    public async Task<string> SendCommand(string line)
    {
        using HttpResponseMessage response = await controlClient.PostAsync("/control", new StringContent(line));
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsStringAsync();
    }

    private async Task<ArrayOf<EndpointDescription>> GetEndpoints(ClientChannelManager channels, string endpointUrl)
    {
        using DiscoveryClient discovery = await DiscoveryClient.CreateAsync(
            channels, new Uri(endpointUrl), endpointConfiguration: null, Telemetry);
        return await discovery.GetEndpointsAsync(default);
    }

    private ClientChannelManager CreateChannelManager(ApplicationConfiguration client)
    {
        var manager = new ClientChannelManager(client, Telemetry, transports);
        channelManagers.Add(manager);
        return manager;
    }

    private static string CreateUrl(TlsTerminatingProxy? proxy) =>
        $"opc.wss://localhost:{(proxy ?? throw CreateNotInitializedException()).Port}/RefServer";

    private static InvalidOperationException CreateNotInitializedException() =>
        new($"{nameof(InitializeAsync)} has not completed.");

    /// <summary>The server lists its endpoints for WebSockets and for TCP together.</summary>
    private static bool HaveSameTransport(string first, string second) =>
        new Uri(first).Scheme == new Uri(second).Scheme;

    private static string FindRepoRoot()
    {
        for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory is not null; directory = directory.Parent)
        {
            if (File.Exists(Path.Combine(directory.FullName, "nx.json")))
            {
                return directory.FullName;
            }
        }
        throw new InvalidOperationException("Could not locate the repository root (nx.json).");
    }

    private static async Task<Process> StartServer(string serverDirectory)
    {
        var started = new TaskCompletionSource();
        var process = new Process
        {
            StartInfo = new ProcessStartInfo("node", Path.Combine(serverDirectory, "dist", "index.js"))
            {
                WorkingDirectory = serverDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
            EnableRaisingEvents = true,
        };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data?.Contains("Server started.") == true)
            {
                started.TrySetResult();
            }
        };
        process.Exited += (_, _) => started.TrySetException(
            new InvalidOperationException("opcjs RefServer exited before it started."));

        process.Start();
        // Both have to be read, or the server blocks as soon as a buffer is full.
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        await started.Task.WaitAsync(TimeSpan.FromSeconds(60));
        return process;
    }
}

/// <summary>Shares the <see cref="OpcjsServerFixture"/> between the test classes.</summary>
[CollectionDefinition(Name)]
public sealed class OpcjsServerCollection : ICollectionFixture<OpcjsServerFixture>
{
    /// <summary>Name of the collection.</summary>
    public const string Name = "opcjs RefServer";
}
