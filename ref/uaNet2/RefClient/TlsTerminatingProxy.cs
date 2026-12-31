using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;

namespace RefClient;

/// <summary>
/// TLS-terminating TCP proxy. The WebSocket transport of UA-.NETStandard always dials <c>wss://</c>,
/// while the strict server of the opcjs RefServer only speaks plain <c>ws://</c>, as behind a reverse
/// proxy; this one bridges the two.
/// </summary>
internal sealed class TlsTerminatingProxy : IDisposable
{
    private readonly TcpListener listener = new(IPAddress.Loopback, 0);
    private readonly X509Certificate2 certificate = CreateCertificate();
    private readonly CancellationTokenSource stopping = new();
    private readonly int targetPort;

    /// <summary>Port that the proxy listens on, chosen by the operating system.</summary>
    public int Port { get; }

    /// <param name="targetPort">Port of the server on this computer.</param>
    public TlsTerminatingProxy(int targetPort)
    {
        this.targetPort = targetPort;
        listener.Start();
        Port = ((IPEndPoint)listener.LocalEndpoint).Port;
        _ = AcceptConnections(stopping.Token);
    }

    /// <inheritdoc/>
    public void Dispose()
    {
        stopping.Cancel();
        listener.Stop();
        stopping.Dispose();
        certificate.Dispose();
    }

    /// <summary>Creates a self-signed certificate for <c>localhost</c>, including its private key.</summary>
    private static X509Certificate2 CreateCertificate()
    {
        using var key = RSA.Create(2048);
        var request = new CertificateRequest("CN=localhost", key, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1);
        var names = new SubjectAlternativeNameBuilder();
        names.AddDnsName("localhost");
        names.AddIpAddress(IPAddress.Loopback);
        request.CertificateExtensions.Add(names.Build());
        // UA-.NETStandard validates it like an application certificate, which has to declare these usages.
        request.CertificateExtensions.Add(new X509KeyUsageExtension(
            X509KeyUsageFlags.DigitalSignature | X509KeyUsageFlags.NonRepudiation |
            X509KeyUsageFlags.KeyEncipherment | X509KeyUsageFlags.DataEncipherment,
            critical: true));
        request.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
            [new Oid("1.3.6.1.5.5.7.3.1", "Server Authentication")], critical: false));
        using X509Certificate2 selfSigned = request.CreateSelfSigned(
            DateTimeOffset.UtcNow.AddDays(-1), DateTimeOffset.UtcNow.AddDays(1));
        // Round-trip through PFX so the private key is usable by SslStream on every platform.
        return X509CertificateLoader.LoadPkcs12(selfSigned.Export(X509ContentType.Pfx), null);
    }

    private async Task AcceptConnections(CancellationToken cancellationToken)
    {
        try
        {
            while (true)
            {
                _ = Forward(await listener.AcceptTcpClientAsync(cancellationToken), cancellationToken);
            }
        }
        catch (Exception ex) when (ex is OperationCanceledException or SocketException or ObjectDisposedException)
        {
            // Expected when the proxy is disposed.
        }
    }

    private async Task Forward(TcpClient client, CancellationToken cancellationToken)
    {
        using TcpClient connection = client;
        using var server = new TcpClient();
        try
        {
            await server.ConnectAsync(IPAddress.Loopback, targetPort, cancellationToken);
            await using var tls = new SslStream(connection.GetStream());
            await tls.AuthenticateAsServerAsync(certificate);
            NetworkStream plain = server.GetStream();
            await Task.WhenAny(tls.CopyToAsync(plain, cancellationToken), plain.CopyToAsync(tls, cancellationToken));
        }
        catch (Exception ex) when (ex is OperationCanceledException or IOException or SocketException)
        {
            // Either side has closed the connection, which ends the other one as well.
        }
    }
}
