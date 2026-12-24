using Opc.Ua;

namespace RefClient;

/// <summary>
/// Secure channels that both the stack and the opcjs RefServer support, as parameters of tests.
/// </summary>
/// <remarks>Leaves out ECC_curve25519_AesGcm, which the stack declares but does not support on any platform.</remarks>
public static class SecuredChannels
{
    private static readonly string[] securityPolicies =
    [
        SecurityPolicies.Basic256Sha256,
        SecurityPolicies.Aes128_Sha256_RsaOaep,
        SecurityPolicies.Aes256_Sha256_RsaPss,
        SecurityPolicies.RSA_DH_AesGcm,
        SecurityPolicies.ECC_nistP256_AesGcm,
        SecurityPolicies.ECC_nistP384_AesGcm,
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
