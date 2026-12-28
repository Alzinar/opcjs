using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Opc.Ua;
using Opc.Ua.Bindings;
using Opc.Ua.Server.Hosting;
using RefServer;

const string applicationName = "RefServer";
const string applicationUri = $"urn:localhost:opcjs:{applicationName}";
const int tcpPort = 62556;
const int wssPort = 62557;
const int controlPort = 62558;
string tcpEndpointUrl = $"opc.tcp://localhost:{tcpPort}/{applicationName}";
string wssEndpointUrl = $"opc.wss://localhost:{wssPort}/{applicationName}";

// Shared, gitignored location for the certificates of every ref/ implementation. Assumes the
// working directory is this project's own folder, as documented in ref/README.md.
string repoRoot = Path.GetFullPath(Path.Combine(Directory.GetCurrentDirectory(), "..", "..", ".."));
string pkiRoot = Path.Combine(repoRoot, "tmp", "ref", "uaNet2", applicationName, "pki");

// The policies of opcjs, except for ECC_curve25519_AesGcm: the stack declares it, but does not support
// it on any platform.
string[] securityPolicies =
[
    SecurityPolicies.Basic256Sha256,
    SecurityPolicies.Aes128_Sha256_RsaOaep,
    SecurityPolicies.Aes256_Sha256_RsaPss,
    SecurityPolicies.RSA_DH_AesGcm,
    SecurityPolicies.ECC_nistP256_AesGcm,
    SecurityPolicies.ECC_nistP384_AesGcm,
];

var logins = new Logins(
    Environment.GetEnvironmentVariable("OPCUA_REF_USERNAME"),
    Environment.GetEnvironmentVariable("OPCUA_REF_PASSWORD"));
var requestCounts = new RequestCounts();
var connections = new ConnectionTracker();
var serverFactory = new RefServerFactory();
var listenerFactory = new MultiPolicyWssListenerFactory();
listenerFactory.StartupContributors.Add(connections);

HostApplicationBuilder builder = Host.CreateApplicationBuilder(args);
builder.Logging.EnableOpcUaRedaction();

// Registered first, as the stack only adds its own factories if there are none yet.
builder.Services.AddSingleton<IOpcUaServerFactory>(serverFactory);
builder.Services.AddSingleton(listenerFactory);

builder.Services
    .AddOpcUa()
    .AddOpcTcpTransport()
    .AddCustomTransport<MultiPolicyWssListenerFactory, OpcWssTransportChannelFactory>()
    .AddServer(options =>
    {
        options.ApplicationName = applicationName;
        options.ApplicationUri = applicationUri;
        options.ProductUri = $"uri:opcjs.dev:{applicationName}";
        options.SubjectName = $"CN={applicationName}, O=opcjs, DC=localhost";
        options.PkiRoot = pkiRoot;
        options.EndpointUrls.Add(tcpEndpointUrl);
        options.EndpointUrls.Add(wssEndpointUrl);
        // For tests only; never accept untrusted certificates in production. The tests can change it
        // with the control command RequireTrustedClients.
        options.AutoAcceptUntrustedCertificates = true;
        // The tests write and call methods without a login.
        options.AnonymousAccess = AnonymousAccess.Unrestricted;
        options.IncludeUnsecurePolicyNone = true;
        options.IncludeSignAndEncryptPolicies = false;
        // The tests open more connections per second than a production server should accept.
        options.ConfigureRateLimits = limits => limits.Enabled = false;
        options.ConfigureBuilder = configuration =>
        {
            configuration.AddUserTokenPolicy(UserTokenType.Anonymous);
            foreach (string securityPolicy in securityPolicies)
            {
                configuration
                    .AddPolicy(MessageSecurityMode.Sign, securityPolicy)
                    .AddPolicy(MessageSecurityMode.SignAndEncrypt, securityPolicy)
                    // RefServerHost selects the one for each endpoint.
                    .AddUserTokenPolicy(new UserTokenPolicy
                    {
                        PolicyId = "username",
                        TokenType = UserTokenType.UserName,
                        SecurityPolicyUri = securityPolicy,
                    })
                    .AddUserTokenPolicy(new UserTokenPolicy
                    {
                        PolicyId = "jwt",
                        TokenType = UserTokenType.IssuedToken,
                        IssuedTokenType = Profiles.JwtUserToken,
                        IssuerEndpointUrl = Logins.CreateIssuerEndpointUrl(applicationUri),
                        SecurityPolicyUri = securityPolicy,
                    });
            }
            configuration
                // Lowered from the 10 s default so tests can exercise session expiry quickly.
                .SetMinSessionTimeout(1000)
                // The tests log in with invalid tokens on purpose, which would lock them out for minutes.
                .SetMaxFailedAuthenticationAttempts(0)
                // Clients prove their identity with the certificate of the secure channel. This also
                // makes the stack offer an endpoint without security.
                .SetHttpsMutualTls(false);
        };
    })
    .AddIdentityAuthenticator(new AnonymousLogin(logins))
    .AddIdentityAuthenticator(new UserNameLogin(logins))
    .AddIdentityAuthenticator(new AccessTokenLogin(logins))
    .AddNodeManager(new RefNodeManagerFactory(requestCounts));

using IHost host = builder.Build();
await host.StartAsync();
RefServerHost refServer = await serverFactory.Started.WaitAsync(TimeSpan.FromSeconds(50));

using var stopping = new CancellationTokenSource();
var controlServer = new ControlServer(refServer, logins, requestCounts, connections, pkiRoot);
Task controlTask = controlServer.Run(controlPort, stopping.Token);

Console.WriteLine("Server started.");
Console.WriteLine($"  {tcpEndpointUrl}");
Console.WriteLine($"  {wssEndpointUrl}");
Console.WriteLine("Press Ctrl+C to exit...");

await host.WaitForShutdownAsync();
await stopping.CancelAsync();
await controlTask;
