using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using Opc.Ua;

namespace RefServer;

/// <summary>
/// Localhost-only, raw-TCP listener that lets the tests drive this server. Not part of OPC UA. Uses
/// the line protocol of all RefServers, see "Control channel" in ref/README.md.
/// </summary>
internal sealed class ControlServer(
    RefServerHost server, Logins logins, RequestCounts requestCounts, ConnectionTracker connections, string pkiRoot)
{
    /// <summary>Answers one command per connection until <paramref name="cancellationToken"/> is cancelled.</summary>
    public async Task Run(int port, CancellationToken cancellationToken)
    {
        var listener = new TcpListener(IPAddress.Loopback, port);
        listener.Start();
        try
        {
            while (true)
            {
                using TcpClient client = await listener.AcceptTcpClientAsync(cancellationToken);
                try
                {
                    await Answer(client.GetStream(), cancellationToken);
                }
                catch (IOException)
                {
                    // The test closed its connection early, which must not end the control channel.
                }
            }
        }
        catch (OperationCanceledException)
        {
            // Expected on shutdown.
        }
        finally
        {
            listener.Stop();
        }
    }

    /// <summary>Reads one command line and writes the reply.</summary>
    private async Task Answer(Stream stream, CancellationToken cancellationToken)
    {
        using var reader = new StreamReader(stream, Encoding.ASCII);
        await using var writer = new StreamWriter(stream, Encoding.ASCII);
        string line = await reader.ReadLineAsync(cancellationToken) ?? string.Empty;
        await writer.WriteLineAsync(await GetReply(line));
    }

    /// <summary>Executes a command and turns its result, or failure, into a reply line.</summary>
    private async Task<string> GetReply(string line)
    {
        try
        {
            string payload = await Execute(line);
            return payload.Length == 0 ? "OK" : $"OK {payload}";
        }
        catch (Exception ex)
        {
            return $"ERROR {ex.Message}";
        }
    }

    /// <summary>Executes a command and returns the payload of the reply, which may be empty.</summary>
    private async Task<string> Execute(string line)
    {
        switch (line.Split(' ', StringSplitOptions.RemoveEmptyEntries))
        {
            case ["Shutdown", .. string[] arguments]:
                await server.ReportState(ServerState.Shutdown);
                if (arguments is [string returnTime] && long.TryParse(returnTime, out long epochMs))
                {
                    _ = ReturnAt(DateTimeOffset.FromUnixTimeMilliseconds(epochMs));
                }
                return string.Empty;
            case ["Running"]:
                await server.ReportState(ServerState.Running);
                return string.Empty;
            case ["DropConnections"]:
                connections.DropAll();
                return string.Empty;
            case ["CloseSessions"]:
                await server.CloseSessions();
                return string.Empty;
            case ["ExpireSessions"]:
                await server.ExpireSessions();
                return string.Empty;
            case ["SessionCount"]:
                return server.SessionCount.ToString();
            case ["WriteCount"]:
                return requestCounts.Writes.ToString();
            case ["CallCount"]:
                return requestCounts.Calls.ToString();
            case ["RefuseLogins", "on" or "off"]:
                logins.AreRefused = line.EndsWith("on", StringComparison.Ordinal);
                return string.Empty;
            case ["RequireTrustedClients", "on" or "off"]:
                server.RequireTrustedClients(line.EndsWith("on", StringComparison.Ordinal));
                return string.Empty;
            case ["TrustClient", string certificate]:
                await TrustClient(Convert.FromBase64String(certificate));
                return string.Empty;
            case ["CreateUser", string userName, string length] when int.TryParse(length, out int passwordLength) && passwordLength > 0:
                return logins.CreateUser(userName, passwordLength);
            case ["IssueToken"]:
                return logins.IssueToken();
            case ["AddNamespace", string uri]:
                return server.AddNamespace(uri).ToString();
            case ["SetMaxSessions", string count] when int.TryParse(count, out int maxSessions) && maxSessions > 0:
                server.SetMaxSessions(maxSessions);
                return string.Empty;
            case ["SetMaxSessionTimeout", string timeout] when int.TryParse(timeout, out int maxTimeoutMs) && maxTimeoutMs > 0:
                server.SetMaxSessionTimeout(maxTimeoutMs);
                return string.Empty;
            default:
                throw new InvalidOperationException($"unknown command: {line}");
        }
    }

    /// <summary>Adds a DER encoded certificate to the directory store with the trusted peers.</summary>
    private async Task TrustClient(byte[] encodedCertificate)
    {
        using X509Certificate2 certificate = X509CertificateLoader.LoadCertificate(encodedCertificate);
        string directory = Path.Combine(pkiRoot, "trusted", "certs");
        Directory.CreateDirectory(directory);
        await File.WriteAllBytesAsync(Path.Combine(directory, $"{certificate.Thumbprint}.der"), encodedCertificate);
    }

    /// <summary>
    /// Reports the state Running again at the announced time. Meanwhile the server rejects requests
    /// with Bad_ServerHalted, so a test could not observe a successful reconnect otherwise.
    /// </summary>
    private async Task ReturnAt(DateTimeOffset returnTime)
    {
        TimeSpan delay = returnTime - DateTimeOffset.UtcNow;
        if (delay > TimeSpan.Zero)
        {
            await Task.Delay(delay);
        }
        await server.ReportState(ServerState.Running);
    }
}
