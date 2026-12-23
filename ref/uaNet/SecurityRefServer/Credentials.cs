using System.Collections.Concurrent;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Opc.Ua;
using Opc.Ua.Identity;
using Opc.Ua.Server;

namespace SecurityRefServer;

/// <summary>
/// The user names and access tokens this server accepts. They are created on request of a test and
/// only kept in memory, so no secret has to be configured or stored.
/// </summary>
internal sealed class Credentials
{
    private readonly ConcurrentDictionary<string, byte[]> passwords = new(StringComparer.Ordinal);
    private byte[]? accessToken;

    /// <summary>Creates (or replaces) a user with a random password of <paramref name="length"/> characters.</summary>
    public string CreateUser(string userName, int length)
    {
        string password = RandomNumberGenerator.GetHexString(length, lowercase: true);
        passwords[userName] = Encoding.UTF8.GetBytes(password);
        return password;
    }

    /// <summary>
    /// Creates a JSON Web Token, which replaces the previous one. The server compares it as a whole
    /// instead of validating its signature, which would only test the server.
    /// </summary>
    public string IssueToken()
    {
        string token = string.Join('.',
            Encode(JsonSerializer.SerializeToUtf8Bytes(new { alg = "HS256", typ = "JWT" })),
            Encode(JsonSerializer.SerializeToUtf8Bytes(new { sub = "tester", jti = RandomNumberGenerator.GetHexString(256) })),
            Encode(RandomNumberGenerator.GetBytes(32)));
        accessToken = Encoding.UTF8.GetBytes(token);
        return token;
    }

    /// <summary>Whether the user exists and has this password.</summary>
    public bool IsPasswordValid(string? userName, byte[]? password) =>
        userName is not null && passwords.TryGetValue(userName, out byte[]? expected) && AreEqual(password, expected);

    /// <summary>Whether this is the token created last.</summary>
    public bool IsAccessTokenValid(byte[]? token) => AreEqual(token, accessToken);

    /// <summary>Describes a fictitious Authorization Service (OPC 10000-6 §6.5.2.2, Table 55).</summary>
    public static string CreateIssuerEndpointUrl(string resourceId) => JsonSerializer.Serialize(
        new Dictionary<string, object>
        {
            ["ua:resourceId"] = resourceId,
            ["ua:authorityUrl"] = "https://localhost/authority",
            ["ua:authorityProfileUri"] = "http://opcfoundation.org/UA/Authorization#OAuth2",
            ["ua:tokenEndpoint"] = "/token",
            ["ua:requestTypes"] = new[] { "authorization_code" },
        });

    private static bool AreEqual(byte[]? actual, byte[]? expected) =>
        actual is not null && expected is not null && CryptographicOperations.FixedTimeEquals(actual, expected);

    private static string Encode(byte[] data) =>
        Convert.ToBase64String(data).TrimEnd('=').Replace('+', '-').Replace('/', '_');
}

/// <summary>Accepts the user names created with <see cref="Credentials.CreateUser"/>.</summary>
internal sealed class PasswordAuthenticator(Credentials credentials) : IUserTokenAuthenticator
{
    public UserTokenType TokenType => UserTokenType.UserName;

    public string? IssuedTokenProfileUri => null;

    public ValueTask<AuthenticationResult> AuthenticateAsync(AuthenticationContext context, CancellationToken ct = default)
    {
        bool isValid = context.TokenHandler is UserNameIdentityTokenHandler handler
            && credentials.IsPasswordValid(handler.UserName, handler.DecryptedPassword);
        return ValueTask.FromResult(isValid
            ? AuthenticationResult.Accept(new UserIdentity(context.TokenHandler))
            : AuthenticationResult.Reject(StatusCodes.BadUserAccessDenied));
    }
}

/// <summary>Accepts the token created last with <see cref="Credentials.IssueToken"/>.</summary>
internal sealed class AccessTokenAuthenticator(Credentials credentials) : IUserTokenAuthenticator
{
    public UserTokenType TokenType => UserTokenType.IssuedToken;

    public string IssuedTokenProfileUri => Profiles.JwtUserToken;

    public ValueTask<AuthenticationResult> AuthenticateAsync(AuthenticationContext context, CancellationToken ct = default)
    {
        bool isValid = context.TokenHandler is IssuedIdentityTokenHandler handler
            && credentials.IsAccessTokenValid(handler.DecryptedTokenData);
        return ValueTask.FromResult(isValid
            ? AuthenticationResult.Accept(new UserIdentity(context.TokenHandler))
            : AuthenticationResult.Reject(StatusCodes.BadIdentityTokenRejected));
    }
}
