using Opc.Ua;
using Opc.Ua.Server;
using Opc.Ua.Server.Hosting;

namespace RefServer;

/// <summary>Creates the <see cref="RefServerHost"/> for the hosting of the stack, and tells when it runs.</summary>
internal sealed class RefServerFactory : IOpcUaServerFactory
{
    private readonly TaskCompletionSource<RefServerHost> started = new(TaskCreationOptions.RunContinuationsAsynchronously);

    /// <summary>The server, as soon as it has started.</summary>
    public Task<RefServerHost> Started => started.Task;

    /// <inheritdoc/>
    public StandardServer CreateServer(ITelemetryContext telemetry, TimeProvider timeProvider) =>
        new RefServerHost(telemetry, timeProvider, started.SetResult);
}

/// <summary>OPC UA server that the tests can manipulate while it runs.</summary>
internal sealed class RefServerHost(ITelemetryContext telemetry, TimeProvider timeProvider, Action<RefServerHost> onStarted)
    : StandardServer(telemetry, timeProvider)
{
    /// <summary>Name of the user who has the role Operator, once the tests have created it.</summary>
    private const string OperatorName = "operator";

    /// <summary>Name of the user who has the role SecurityAdmin, and may see the diagnostics.</summary>
    private const string AdministratorName = "admin";

    private readonly TimeProvider timeProvider = timeProvider;
    private LimitedSessionManager? sessionManager;

    private LimitedSessionManager Sessions =>
        sessionManager ?? throw new InvalidOperationException("The server has not started yet.");

    /// <summary>Number of sessions currently held by the server.</summary>
    public int SessionCount => Sessions.GetSessions().Count;

    /// <summary>
    /// Changes the reported <c>Server/ServerStatus/State</c>. In any other state than
    /// <see cref="ServerState.Running"/>, the server also rejects requests like a server that shuts down.
    /// </summary>
    public ValueTask ReportState(ServerState state) => SetServerStateAsync(state);

    /// <summary>
    /// Closes every session and deletes all subscriptions, without notifying the clients. That includes
    /// subscriptions without a session: the SDK leaves one behind if a session is closed while it still
    /// creates a subscription.
    /// </summary>
    public async Task CloseSessions()
    {
        await CloseSessions(deleteSubscriptions: true);
        foreach (ISubscription subscription in ServerInternal.SubscriptionManager.GetSubscriptions())
        {
            await ServerInternal.DeleteSubscriptionAsync(subscription.Id);
        }
    }

    /// <summary>Closes every session like after its timeout: the subscriptions stay until their lifetime ends.</summary>
    public Task ExpireSessions() => CloseSessions(deleteSubscriptions: false);

    private async Task CloseSessions(bool deleteSubscriptions)
    {
        foreach (ISession session in Sessions.GetSessions())
        {
            var context = new OperationContext(session, DiagnosticsMasks.None);
            await ServerInternal.CloseSessionAsync(context, session.Id, deleteSubscriptions);
        }
    }

    /// <summary>Appends <paramref name="uri"/> to the server's NamespaceArray (if absent) and returns its index.</summary>
    public int AddNamespace(string uri) => ServerInternal.NamespaceUris.GetIndexOrAppend(uri);

    /// <summary>
    /// Whether clients are rejected as long as their certificate is not in the trust list. Also applies
    /// to clients that were accepted before.
    /// </summary>
    public void RequireTrustedClients(bool isRequired)
    {
        CertificateManager certificates = CertificateManager
            ?? throw new InvalidOperationException("The server has not started yet.");
        certificates.AutoAcceptUntrustedCertificates = !isRequired;
    }

    /// <summary>Limits the number of concurrent sessions.</summary>
    public void SetMaxSessions(int count) => Sessions.MaxSessions = count;

    /// <summary>Sets the upper bound (ms) a client's requested session timeout is revised to.</summary>
    public void SetMaxSessionTimeout(int milliseconds) => Sessions.MaxSessionTimeout = milliseconds;

    /// <summary>
    /// Leaves one policy for each type of token: the secrets are encrypted with the security policy of the
    /// endpoint, or with Basic256Sha256 if it has none. They would be readable otherwise.
    /// </summary>
    public override ArrayOf<UserTokenPolicy> GetUserTokenPolicies(
        ApplicationConfiguration configuration,
        EndpointDescription description)
    {
        string? securityPolicy = description.SecurityMode == MessageSecurityMode.None
            ? SecurityPolicies.Basic256Sha256
            : description.SecurityPolicyUri;
        return base.GetUserTokenPolicies(configuration, description).Filter(policy =>
            policy.TokenType == UserTokenType.Anonymous || policy.SecurityPolicyUri == securityPolicy);
    }

    /// <inheritdoc/>
    protected override ISessionManager CreateSessionManager(IServerInternal server, ApplicationConfiguration configuration)
    {
        sessionManager = new LimitedSessionManager(server, configuration, timeProvider);
        return sessionManager;
    }

    /// <inheritdoc/>
    protected override void OnServerStarted(IServerInternal server)
    {
        base.OnServerStarted(server);
        AssignRole(server, ObjectIds.WellKnownRole_Operator, OperatorName);
        AssignRole(server, ObjectIds.WellKnownRole_SecurityAdmin, AdministratorName);
        onStarted(this);
    }

    private static void AssignRole(IServerInternal server, NodeId roleId, string userName)
    {
        ServiceResult result = server.RoleManager.AddIdentity(
            roleId, new IdentityMappingRuleType { CriteriaType = IdentityCriteriaType.UserName, Criteria = userName });
        if (ServiceResult.IsBad(result))
        {
            throw new InvalidOperationException($"The role {roleId} cannot be assigned to {userName}: {result}");
        }
    }
}
