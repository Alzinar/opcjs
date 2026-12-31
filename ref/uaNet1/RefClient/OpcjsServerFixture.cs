using System.Diagnostics;
using System.Net.Http.Json;
using System.Security.Cryptography.X509Certificates;
using Opc.Ua;
using Opc.Ua.Bindings;
using Opc.Ua.Client;
using Opc.Ua.Configuration;

namespace RefClient;

/// <summary>
/// Starts the opcjs RefServer (ref/opcjs/RefServer, <c>node dist/index.js</c>) plus TLS proxies in
/// front of its two endpoints, and builds a UA-.NETStandard client configuration, once for the whole test run.
/// Set <c>OPCUA_EXTERNAL_SERVER=1</c> to use an already running RefServer instead.
/// </summary>
public sealed class OpcjsServerFixture : IAsyncLifetime
{
    public const int ServerPort = 62547;
    /// <summary>URL of the server for connections over TCP, which need no proxy.</summary>
    public const string TcpEndpointUrl = "opc.tcp://localhost:62560/RefServer";

    public const int ControlPort = 62548;
    /// <summary>Port of the second server in the same process, which only accepts trusted clients.</summary>
    public const int StrictServerPort = 62550;
    public const string NamespaceUri = "http://opcjs.dev/UA/RefServer/";

    private Process? _server;
    private TlsTerminatingProxy? _strictProxy;
    private X509Certificate2? _proxyCertificate;
    /// <summary>TLS certificate of the server, which is its application certificate.</summary>
    private X509Certificate2? _serverCertificate;

    public ITelemetryContext Telemetry { get; } = DefaultTelemetry.Create(_ => { });

    public ApplicationConfiguration Configuration { get; private set; } = null!;

    /// <summary>URL of the server for WebSockets, with TLS.</summary>
    public string EndpointUrl => $"opc.wss://localhost:{ServerPort}/RefServer";

    /// <summary>Like <see cref="EndpointUrl"/>, for the server that only accepts trusted clients.</summary>
    public string StrictEndpointUrl => $"opc.wss://localhost:{_strictProxy!.Port}/RefServer";

    public async Task InitializeAsync()
    {
        string repoRoot = FindRepoRoot();

        if (Environment.GetEnvironmentVariable("OPCUA_EXTERNAL_SERVER") != "1")
        {
            _server = await StartServerAsync(Path.Combine(repoRoot, "ref", "opcjs", "RefServer"));
        }

        _proxyCertificate = TlsTerminatingProxy.CreateCertificate();
        _serverCertificate = X509CertificateLoader.LoadCertificateFromFile(Path.Combine(
            repoRoot, "tmp", "ref", "opcjs", "RefServer", "pki", "own", "certs", "own.der"));
        ChangeTrustedCertificates(store => store.Add(PublicPartOf(_proxyCertificate)));
        ChangeTrustedCertificates(store => store.Add(_serverCertificate));
        _strictProxy = new TlsTerminatingProxy(StrictServerPort, _proxyCertificate);

        ((ITransportBindings<ITransportChannelFactory>)TransportBindings.Channels)
            .SetBinding(new WebSocketTransportChannelFactory());

        Configuration = await CreateConfiguration("pki");
    }

    /// <summary>
    /// Builds a client configuration whose certificates are kept in <paramref name="pkiDirectory"/>
    /// below the client's folder in the repo-root <c>tmp/</c>. The first use of a directory creates a
    /// new client certificate.
    /// </summary>
    public async Task<ApplicationConfiguration> CreateConfiguration(string pkiDirectory)
    {
        string pkiRoot = Path.Combine(FindRepoRoot(), "tmp", "ref", "uaNet1", "RefClient", pkiDirectory);

        const string applicationName = "RefClient";
        var application = new ApplicationInstance(Telemetry)
        {
            ApplicationName = applicationName,
            ApplicationType = ApplicationType.Client,
        };
        var applicationCertificate = new CertificateIdentifier
        {
            StoreType = "Directory",
            StorePath = Path.Combine(pkiRoot, "own"),
            SubjectName = $"CN={applicationName}, O=opcjs, DC=localhost",
            CertificateTypeString = "RsaSha256",
        };

        ApplicationConfiguration configuration = await application
            .Build($"urn:localhost:opcjs:{applicationName}", "uri:opcjs.dev:RefClient")
            .AsClient()
            .AddSecurityConfiguration([applicationCertificate], pkiRoot)
            // Sample convenience only; never auto-accept untrusted certificates in production.
            .SetAutoAcceptUntrustedCertificates(true)
            .CreateAsync();

        await application.CheckApplicationInstanceCertificatesAsync(silent: true);
        return configuration;
    }

    public Task DisposeAsync()
    {
        _strictProxy?.Dispose();
        if (_proxyCertificate is not null)
        {
            ChangeTrustedCertificates(store => store.Remove(PublicPartOf(_proxyCertificate)));
            _proxyCertificate.Dispose();
        }
        if (_serverCertificate is not null)
        {
            ChangeTrustedCertificates(store => store.Remove(_serverCertificate));
            _serverCertificate.Dispose();
        }
        if (_server is { HasExited: false })
        {
            _server.Kill(entireProcessTree: true);
            _server.WaitForExit();
        }
        _server?.Dispose();
        return Task.CompletedTask;
    }

    /// <summary>Discovers the server's endpoints over a WebSocket.</summary>
    public Task<EndpointDescriptionCollection> GetEndpointsAsync(CancellationToken ct = default) =>
        GetEndpointsAsync(Configuration, EndpointUrl, ct);

    private static async Task<EndpointDescriptionCollection> GetEndpointsAsync(
        ApplicationConfiguration configuration, string endpointUrl, CancellationToken ct)
    {
        using DiscoveryClient discovery = await DiscoveryClient.CreateAsync(
            configuration, new Uri(endpointUrl), DiagnosticsMasks.None, ct);
        return await discovery.GetEndpointsAsync(null, ct);
    }

    /// <summary>
    /// Opens an anonymous session to the server. Every mode except <see cref="MessageSecurityMode.None"/>
    /// uses <paramref name="securityPolicy"/>.
    /// </summary>
    public Task<ISession> ConnectAsync(
        MessageSecurityMode mode = MessageSecurityMode.None,
        string securityPolicy = SecurityPolicies.Basic256Sha256,
        int? tokenLifetimeMs = null) =>
        ConnectAsync(Configuration, EndpointUrl, mode, securityPolicy, tokenLifetimeMs);

    /// <summary>
    /// Opens a session to one of the servers, which is anonymous without
    /// <paramref name="identity"/>. The client renews its security token before
    /// <paramref name="tokenLifetimeMs"/> is over, or else after the default time of the stack.
    /// </summary>
    public async Task<ISession> ConnectAsync(
        ApplicationConfiguration configuration,
        string endpointUrl,
        MessageSecurityMode mode,
        string securityPolicy = SecurityPolicies.Basic256Sha256,
        int? tokenLifetimeMs = null,
        IUserIdentity? identity = null)
    {
        EndpointDescription description = (await GetEndpointsAsync(configuration, endpointUrl, CancellationToken.None))
            .First(e => HaveSameTransport(e.EndpointUrl, endpointUrl) && e.SecurityMode == mode &&
                (mode == MessageSecurityMode.None || e.SecurityPolicyUri == securityPolicy));
        // The strict server advertises its own (plain ws://) port; dial the TLS proxy instead.
        description.EndpointUrl = endpointUrl;

        EndpointConfiguration channelSettings = EndpointConfiguration.Create(configuration);
        channelSettings.SecurityTokenLifetime = tokenLifetimeMs ?? channelSettings.SecurityTokenLifetime;
        var endpoint = new ConfiguredEndpoint(null, description, channelSettings);
        return await new DefaultSessionFactory(Telemetry).CreateAsync(
            configuration, endpoint, false, "RefClient", 60_000, identity ?? new UserIdentity(), null, CancellationToken.None);
    }

    /// <summary>Adds the client certificate of a configuration to the trust list of the strict server.</summary>
    public async Task TrustClient(ApplicationConfiguration configuration)
    {
        // Not disposed here, as it stays owned by the configuration.
        X509Certificate2 certificate =
            await configuration.SecurityConfiguration.ApplicationCertificate.FindAsync(false, telemetry: Telemetry)
            ?? throw new InvalidOperationException("The client has no certificate.");
        await SendCommand($"TrustClient {Convert.ToBase64String(certificate.RawData)}");
    }

    /// <summary>Returns the number of sessions that are open on the server.</summary>
    public async Task<int> CountSessions() => int.Parse(await SendCommand("SessionCount"));

    /// <summary>Sends a command to the test-only control endpoint of the server and returns its reply.</summary>
    public async Task<string> SendCommand(string line)
    {
        using var http = new HttpClient();
        using HttpResponseMessage response = await http.PostAsync(
            $"http://127.0.0.1:{ControlPort}/control", new StringContent(line));
        response.EnsureSuccessStatusCode();
        return await response.Content.ReadAsStringAsync();
    }

    /// <summary>Flips the server's reported <c>Server/ServerStatus/State</c> via its test-only HTTP control endpoint.</summary>
    public async Task SetServerStateAsync(string state, DateTimeOffset? estimatedReturnTime = null)
    {
        using var http = new HttpClient();
        var body = new
        {
            state,
            estimatedReturnTime = estimatedReturnTime?.ToUnixTimeMilliseconds(),
        };
        using HttpResponseMessage response = await http.PostAsJsonAsync(
            $"http://127.0.0.1:{ControlPort}/server-state", body);
        response.EnsureSuccessStatusCode();
    }

    /// <summary>
    /// The SDK's WebSocket transport (ClientWebSocket) validates the self-signed certificates of the
    /// server and the proxy against the system trust store and offers no hook to override that, so they are trusted
    /// there (current user only) until <see cref="DisposeAsync"/>.
    /// </summary>
    private static void ChangeTrustedCertificates(Action<X509Store> change)
    {
        using var store = new X509Store(StoreName.Root, StoreLocation.CurrentUser);
        store.Open(OpenFlags.ReadWrite);
        change(store);
    }

    private static X509Certificate2 PublicPartOf(X509Certificate2 certificate) =>
        X509CertificateLoader.LoadCertificate(certificate.RawData);

    /// <summary>The server lists its endpoints for WebSockets and for TCP together.</summary>
    private static bool HaveSameTransport(string first, string second) =>
        new Uri(first).Scheme == new Uri(second).Scheme;

    private static string FindRepoRoot()
    {
        for (var dir = new DirectoryInfo(AppContext.BaseDirectory); dir != null; dir = dir.Parent)
        {
            if (File.Exists(Path.Combine(dir.FullName, "nx.json")))
            {
                return dir.FullName;
            }
        }
        throw new InvalidOperationException("Could not locate the repository root (nx.json).");
    }

    private static async Task<Process> StartServerAsync(string serverDir)
    {
        var started = new TaskCompletionSource();
        var process = new Process
        {
            StartInfo = new ProcessStartInfo("node", Path.Combine(serverDir, "dist", "index.js"))
            {
                WorkingDirectory = serverDir,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
            },
            EnableRaisingEvents = true,
        };
        process.OutputDataReceived += (_, e) =>
        {
            if (e.Data?.Contains("Server started.") == true) started.TrySetResult();
        };
        process.ErrorDataReceived += (_, _) => { };
        process.Exited += (_, _) => started.TrySetException(
            new InvalidOperationException("opcjs RefServer exited before it started."));

        process.Start();
        process.BeginOutputReadLine();
        process.BeginErrorReadLine();

        await started.Task.WaitAsync(TimeSpan.FromSeconds(60));
        return process;
    }
}

[CollectionDefinition(Name)]
public sealed class OpcjsServerCollection : ICollectionFixture<OpcjsServerFixture>
{
    public const string Name = "opcjs RefServer";
}
