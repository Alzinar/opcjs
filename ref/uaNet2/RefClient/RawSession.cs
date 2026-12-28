using Opc.Ua;
using Opc.Ua.Client;

namespace RefClient;

/// <summary>
/// A session that is only driven by the requests of a test. The sessions of the stack send
/// keep-alives and publish requests on their own.
/// </summary>
internal sealed class RawSession(SessionClient client, RequestHeader header)
{
    /// <summary>Sends the requests, on a channel without security.</summary>
    public SessionClient Client { get; } = client;

    /// <summary>Header for the requests of this session.</summary>
    public RequestHeader Header { get; } = header;

    /// <summary>Creates a session on the channel of <paramref name="owner"/>, without activating it.</summary>
    public static async Task<RawSession> Create(ISession owner, OpcjsServerFixture server)
    {
        var client = new SessionClient(owner.TransportChannel, server.Telemetry);
        CreateSessionResponse response = await client.CreateSessionAsync(
            null,
            new ApplicationDescription { ApplicationUri = "urn:opcjs:RefClient", ApplicationType = ApplicationType.Client },
            null,
            server.EndpointUrl,
            "Raw",
            default,
            default,
            60_000,
            0,
            CancellationToken.None);
        return new RawSession(client, new RequestHeader { AuthenticationToken = response.AuthenticationToken });
    }

    /// <summary>Creates a session of an anonymous user on the channel of <paramref name="owner"/>.</summary>
    public static async Task<RawSession> Open(ISession owner, OpcjsServerFixture server)
    {
        RawSession session = await Create(owner, server);
        await session.Activate(ExtensionObject.Null);
        return session;
    }

    /// <summary>Activates the session. Needs no signatures, as the channel has no security.</summary>
    public Task Activate(ExtensionObject userIdentityToken) =>
        Client.ActivateSessionAsync(
            Header, new SignatureData(), [], [], userIdentityToken, new SignatureData(), CancellationToken.None).AsTask();

    /// <summary>Closes the session and deletes its subscriptions.</summary>
    public Task Close() => Client.CloseSessionAsync(Header, true, CancellationToken.None).AsTask();
}
