using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Opc.Ua;
using Opc.Ua.Bindings;
using Opc.Ua.Server.Hosting;
using SecurityRefServer;

const string applicationName = "SecurityRefServer";
const string applicationUri = $"urn:localhost:opcjs:{applicationName}";
const int wssPort = 62551;
const int controlPort = 62552;
string endpointUrl = $"opc.wss://localhost:{wssPort}/{applicationName}";

// Shared, gitignored location for the certificates of every ref/ implementation. Assumes the
// working directory is this project's own folder, as documented in ref/README.md.
string repoRoot = Path.GetFullPath(Path.Combine(Directory.GetCurrentDirectory(), "..", "..", ".."));
string pkiRoot = Path.Combine(repoRoot, "tmp", "ref", "uaNet", applicationName, "pki");

var credentials = new Credentials();

HostApplicationBuilder builder = Host.CreateApplicationBuilder(args);
builder.Logging.EnableOpcUaRedaction();

builder.Services
    .AddOpcUa()
    .AddCustomTransport<MultiPolicyWssListenerFactory, OpcWssTransportChannelFactory>()
    .AddServer(options =>
    {
        options.ApplicationName = applicationName;
        options.ApplicationUri = applicationUri;
        options.ProductUri = $"uri:opcjs.dev:{applicationName}";
        options.SubjectName = $"CN={applicationName}, O=opcjs, DC=localhost";
        options.PkiRoot = pkiRoot;
        options.EndpointUrls.Add(endpointUrl);
        // The purpose of this server: clients have to be added to the trust list first.
        options.AutoAcceptUntrustedCertificates = false;
        // Lets the tests send encrypted user tokens over a channel without security.
        options.IncludeUnsecurePolicyNone = true;
        options.IncludeSignAndEncryptPolicies = false;
        options.ConfigureBuilder = configuration => configuration
            .AddPolicy(MessageSecurityMode.Sign, SecurityPolicies.Basic256Sha256)
            .AddPolicy(MessageSecurityMode.SignAndEncrypt, SecurityPolicies.Basic256Sha256)
            .AddUserTokenPolicy(new UserTokenPolicy
            {
                PolicyId = "username",
                TokenType = UserTokenType.UserName,
                SecurityPolicyUri = SecurityPolicies.Basic256Sha256,
            })
            .AddUserTokenPolicy(new UserTokenPolicy
            {
                PolicyId = "jwt",
                TokenType = UserTokenType.IssuedToken,
                IssuedTokenType = Profiles.JwtUserToken,
                IssuerEndpointUrl = Credentials.CreateIssuerEndpointUrl(applicationUri),
                SecurityPolicyUri = SecurityPolicies.Basic256Sha256,
            })
            // The clients prove their identity with the certificate of the secure channel. This
            // also makes the stack offer an endpoint without security.
            .SetHttpsMutualTls(false);
    })
    .AddIdentityAuthenticator(new Opc.Ua.Server.AnonymousAuthenticator())
    .AddIdentityAuthenticator(new PasswordAuthenticator(credentials))
    .AddIdentityAuthenticator(new AccessTokenAuthenticator(credentials));

using IHost host = builder.Build();
await host.StartAsync();

using var stopping = new CancellationTokenSource();
Task controlServer = ControlServer.Run(credentials, pkiRoot, controlPort, stopping.Token);

Console.WriteLine("Server started.");
Console.WriteLine($"  {endpointUrl}");
Console.WriteLine("Press Ctrl+C to exit...");

await host.WaitForShutdownAsync();
await stopping.CancelAsync();
await controlServer;
