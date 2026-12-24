using Opc.Ua;

namespace RefClient;

/// <summary>
/// Secure channels that both the stack and the opcjs RefServer support, as parameters of tests.
/// </summary>
/// <remarks>The stack does not support the policies of opcjs with AES-GCM.</remarks>
public static class SecuredChannels
{
    private static readonly string[] securityPolicies =
    [
        SecurityPolicies.Basic256Sha256,
        SecurityPolicies.Aes128_Sha256_RsaOaep,
        SecurityPolicies.Aes256_Sha256_RsaPss,
    ];

    /// <summary>Every security policy with both modes.</summary>
    public static TheoryData<string, MessageSecurityMode> All =>
        Combine(MessageSecurityMode.Sign, MessageSecurityMode.SignAndEncrypt);

    /// <summary>Every security policy with encryption.</summary>
    public static TheoryData<string, MessageSecurityMode> Encrypted => Combine(MessageSecurityMode.SignAndEncrypt);

    private static TheoryData<string, MessageSecurityMode> Combine(params MessageSecurityMode[] modes)
    {
        var channels = new TheoryData<string, MessageSecurityMode>();
        foreach (string securityPolicy in securityPolicies)
        {
            foreach (MessageSecurityMode mode in modes)
            {
                channels.Add(securityPolicy, mode);
            }
        }
        return channels;
    }
}
