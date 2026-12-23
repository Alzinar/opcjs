using Opc.Ua;
using Opc.Ua.Security.Certificates;
using Opc.Ua.Server;

namespace RefServer;

/// <summary>
/// Session manager whose limits can be changed while the server runs. The stack reads its own limits
/// only once, from the configuration.
/// </summary>
internal sealed class LimitedSessionManager(IServerInternal server, ApplicationConfiguration configuration, TimeProvider timeProvider)
    : SessionManager(server, configuration, timeProvider)
{
    /// <summary>Highest number of concurrent sessions.</summary>
    public volatile int MaxSessions = int.MaxValue;

    /// <summary>Upper bound in milliseconds that a requested session timeout is revised to.</summary>
    public volatile int MaxSessionTimeout = int.MaxValue;

    /// <inheritdoc/>
    public override ValueTask<CreateSessionResult> CreateSessionAsync(
        OperationContext context,
        Certificate serverCertificate,
        string? sessionName,
        ByteString clientNonce,
        ApplicationDescription? clientDescription,
        string? endpointUrl,
        Certificate? clientCertificate,
        CertificateCollection? clientCertificateChain,
        double requestedSessionTimeout,
        uint maxResponseMessageSize,
        CancellationToken cancellationToken = default)
    {
        // Two simultaneous requests could both pass, which does not matter for the tests.
        if (GetSessions().Count >= MaxSessions)
        {
            throw new ServiceResultException(StatusCodes.BadTooManySessions);
        }
        return base.CreateSessionAsync(
            context,
            serverCertificate,
            sessionName,
            clientNonce,
            clientDescription,
            endpointUrl,
            clientCertificate,
            clientCertificateChain,
            Math.Min(requestedSessionTimeout, MaxSessionTimeout),
            maxResponseMessageSize,
            cancellationToken);
    }
}
