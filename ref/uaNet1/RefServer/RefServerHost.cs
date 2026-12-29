using System.Collections;
using System.Reflection;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Opc.Ua;
using Opc.Ua.Server;

namespace RefServer;

/// <summary>
/// Minimal OPC UA server that hosts a single <see cref="RefNodeManager"/>.
/// </summary>
internal sealed class RefServerHost : StandardServer
{
    private readonly string? userName;
    private readonly byte[]? password;
    private RefNodeManager? nodeManager;
    private volatile bool refusesLogins;

    public RefServerHost(string? userName, string? password)
    {
        this.userName = userName;
        this.password = password is null ? null : Encoding.UTF8.GetBytes(password);
    }

    protected override void OnServerStarted(IServerInternal server)
    {
        base.OnServerStarted(server);

        // The SDK fills SourceNode of the RefreshStart/RefreshEnd events of a ConditionRefresh with the
        // subscription's diagnostics node, which only exists while server diagnostics are enabled
        // (they are off by default). Without it SourceNode would be null, which clients reject.
        server.DiagnosticsNodeManager.SetDiagnosticsEnabled(server.DefaultSystemContext, true);

        server.SessionManager.ImpersonateUser += (_, args) =>
        {
            if (refusesLogins)
            {
                args.IdentityValidationError = new ServiceResult(StatusCodes.BadIdentityTokenRejected);
            }
        };

        // The SDK leaves it to the application to assign roles, even to anonymous users.
        server.SessionManager.ImpersonateUser += (_, args) =>
        {
            if (args.NewIdentity is null or AnonymousIdentityToken)
            {
                args.Identity = args.EffectiveIdentity = new RoleBasedIdentity(new UserIdentity(), [Role.Anonymous]);
            }
        };

        if (userName is null || password is null)
        {
            return;
        }

        server.SessionManager.ImpersonateUser += (_, args) =>
        {
            if (args.NewIdentity is not UserNameIdentityToken token)
            {
                return;
            }

            if (string.Equals(token.UserName, userName, StringComparison.Ordinal) &&
                token.DecryptedPassword is { } suppliedPassword &&
                CryptographicOperations.FixedTimeEquals(suppliedPassword, password))
            {
                IUserIdentity identity = new RoleBasedIdentity(
                    new UserIdentity(token), [Role.AuthenticatedUser, Role.Operator]);
                args.Identity = identity;
                args.EffectiveIdentity = identity;
                return;
            }

            args.IdentityValidationError = new ServiceResult(StatusCodes.BadIdentityTokenRejected);
        };
    }

    /// <summary>
    /// Leaves one policy for user names: the password is encrypted with the security policy of the endpoint,
    /// or with Basic256Sha256 if it has none. It would be readable otherwise.
    /// </summary>
    public override UserTokenPolicyCollection GetUserTokenPolicies(
        ApplicationConfiguration configuration,
        EndpointDescription description)
    {
        string securityPolicy = description.SecurityMode == MessageSecurityMode.None
            ? SecurityPolicies.Basic256Sha256
            : description.SecurityPolicyUri;
        return [.. base.GetUserTokenPolicies(configuration, description).Where(policy =>
            policy.TokenType == UserTokenType.Anonymous || policy.SecurityPolicyUri == securityPolicy)];
    }

    protected override MasterNodeManager CreateMasterNodeManager(
        IServerInternal server,
        ApplicationConfiguration configuration)
    {
        nodeManager = new RefNodeManager(server, configuration);
        return new MasterNodeManager(server, configuration, dynamicNamespaceUri: null, nodeManager);
    }

    /// <summary>
    /// Test-only hook for the Session Client Detect Shutdown conformance unit's ref test
    /// (see tst/node/tests/uaNet1.test.ts): flips the real, standard
    /// <c>Server/ServerStatus/State</c> to <see cref="ServerState.Shutdown"/> using the SDK's
    /// own <see cref="StandardServer.SetServerState"/> — not part of the OPC UA protocol itself.
    /// </summary>
    public void SimulateShutdown() => SetServerState(ServerState.Shutdown);

    /// <summary>Reverses <see cref="SimulateShutdown"/>, restoring the normal reported state.</summary>
    public void SimulateRunning() => SetServerState(ServerState.Running);

    /// <summary>Number of sessions currently held by the server.</summary>
    public int SessionCount => ServerInternal.SessionManager.GetSessions().Count;

    /// <inheritdoc cref="RefNodeManager.WriteCount"/>
    public int WriteCount => nodeManager?.WriteCount ?? 0;

    /// <inheritdoc cref="RefNodeManager.CallCount"/>
    public int CallCount => nodeManager?.CallCount ?? 0;

    /// <summary>Rejects every following ActivateSession request with Bad_IdentityTokenRejected, or accepts them again.</summary>
    public void RefuseLogins(bool isRefused) => refusesLogins = isRefused;

    /// <summary>
    /// Whether clients are rejected as long as their certificate is not in the trust list. Also applies
    /// to clients that were accepted before.
    /// </summary>
    public void RequireTrustedClients(bool isRequired) =>
        CertificateValidator.AutoAcceptUntrustedCertificates = !isRequired;

    /// <summary>Adds a DER encoded certificate to the trust list.</summary>
    public async Task TrustClient(byte[] encodedCertificate)
    {
        using X509Certificate2 certificate = X509CertificateLoader.LoadCertificate(encodedCertificate);
        using ICertificateStore store =
            Configuration.SecurityConfiguration.TrustedPeerCertificates.OpenStore(MessageContext.Telemetry);
        await store.AddAsync(certificate);
    }

    /// <summary>
    /// Closes every session and deletes all subscriptions, without notifying the clients. That includes
    /// subscriptions without a session: the SDK leaves one behind if a session is closed while it still
    /// creates a subscription.
    /// </summary>
    public async Task CloseSessions()
    {
        CloseSessions(deleteSubscriptions: true);
        foreach (ISubscription subscription in ServerInternal.SubscriptionManager.GetSubscriptions())
        {
            await ServerInternal.DeleteSubscriptionAsync(subscription.Id);
        }
    }

    /// <summary>Closes every session like after its timeout: the subscriptions stay until their lifetime ends.</summary>
    public void ExpireSessions() => CloseSessions(deleteSubscriptions: false);

    private void CloseSessions(bool deleteSubscriptions)
    {
        foreach (ISession session in ServerInternal.SessionManager.GetSessions())
        {
            var context = new OperationContext(session, DiagnosticsMasks.None);
            ServerInternal.CloseSession(context, session.Id, deleteSubscriptions);
        }
    }

    /// <summary>Appends <paramref name="uri"/> to the server's NamespaceArray (if absent) and returns its index.</summary>
    public int AddNamespace(string uri) => ServerInternal.NamespaceUris.GetIndexOrAppend(uri);

    /// <summary>Limits the number of concurrent sessions.</summary>
    public void SetMaxSessions(int count) => SetSessionManagerField("m_maxSessionCount", count);

    /// <summary>Sets the upper bound (ms) a client's requested session timeout is revised to.</summary>
    public void SetMaxSessionTimeout(int milliseconds) => SetSessionManagerField("m_maxSessionTimeout", milliseconds);

    // The SDK reads these limits from its configuration once at startup into private fields, with no
    // public way to change them at runtime.
    private void SetSessionManagerField(string name, int value)
    {
        object sessionManager = ServerInternal.SessionManager;
        FieldInfo field = sessionManager.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)
            ?? throw new InvalidOperationException($"SessionManager has no field {name}");
        field.SetValue(sessionManager, value);
    }

    /// <summary>
    /// Abruptly disposes every open transport channel while the listeners keep accepting new ones. The SDK has
    /// no public API for this, so it reaches into each listener's private channel table.
    /// </summary>
    public void DropConnections()
    {
        foreach (ITransportListener listener in TransportListeners)
        {
            FieldInfo? channels = listener.GetType().GetField("m_channels", BindingFlags.Instance | BindingFlags.NonPublic);
            if (channels?.GetValue(listener) is not IDictionary table)
            {
                continue;
            }
            foreach (object? channel in table.Values.Cast<object?>().ToArray())
            {
                (channel as IDisposable)?.Dispose();
            }
        }
    }
}

