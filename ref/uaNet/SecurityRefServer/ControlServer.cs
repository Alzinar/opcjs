using System.Net;
using System.Net.Sockets;
using System.Security.Cryptography.X509Certificates;
using System.Text;

namespace SecurityRefServer;

/// <summary>
/// Localhost-only, raw-TCP listener that lets the tests drive this server. Not part of OPC UA. Uses
/// the line protocol of all RefServers, see "Control channel" in ref/README.md.
/// </summary>
internal static class ControlServer
{
    /// <summary>Answers one command per connection until <paramref name="cancellationToken"/> is cancelled.</summary>
    public static async Task Run(Credentials credentials, string pkiRoot, int port, CancellationToken cancellationToken)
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
                    await Answer(client.GetStream(), credentials, pkiRoot, cancellationToken);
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
    private static async Task Answer(Stream stream, Credentials credentials, string pkiRoot, CancellationToken cancellationToken)
    {
        using var reader = new StreamReader(stream, Encoding.ASCII);
        await using var writer = new StreamWriter(stream, Encoding.ASCII);
        string line = await reader.ReadLineAsync(cancellationToken) ?? string.Empty;
        await writer.WriteLineAsync(await GetReply(credentials, pkiRoot, line));
    }

    /// <summary>Executes a command and turns its result, or failure, into a reply line.</summary>
    private static async Task<string> GetReply(Credentials credentials, string pkiRoot, string line)
    {
        try
        {
            string payload = await Execute(credentials, pkiRoot, line);
            return payload.Length == 0 ? "OK" : $"OK {payload}";
        }
        catch (Exception ex)
        {
            return $"ERROR {ex.Message}";
        }
    }

    /// <summary>Executes a command and returns the payload of the reply, which may be empty.</summary>
    private static async Task<string> Execute(Credentials credentials, string pkiRoot, string line)
    {
        string[] parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
        switch (parts)
        {
            case ["TrustClient", string certificate]:
                await TrustClient(pkiRoot, Convert.FromBase64String(certificate));
                return string.Empty;
            case ["CreateUser", string userName, string passwordLength]:
                return credentials.CreateUser(userName, int.Parse(passwordLength));
            case ["IssueToken"]:
                return credentials.IssueToken();
            default:
                throw new InvalidOperationException("unknown command");
        }
    }

    /// <summary>Adds a DER encoded certificate to the directory store with the trusted peers.</summary>
    private static async Task TrustClient(string pkiRoot, byte[] encodedCertificate)
    {
        using X509Certificate2 certificate = X509CertificateLoader.LoadCertificate(encodedCertificate);
        string directory = Path.Combine(pkiRoot, "trusted", "certs");
        Directory.CreateDirectory(directory);
        await File.WriteAllBytesAsync(Path.Combine(directory, $"{certificate.Thumbprint}.der"), encodedCertificate);
    }
}
