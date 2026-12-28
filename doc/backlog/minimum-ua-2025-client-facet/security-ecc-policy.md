# Security ECC Policy

**Facet**: Minimum UA 2025 Client Facet  
**Type**: Optional  
**Status**: ✅ Implemented  

## Description

The client must support one of the security policies [ECC-A] or [ECC-B], which are suitable for devices with limited resources. It is recommended to support both, to increase interoperability and to provide a fallback if an algorithm is compromised.

The policies that first carried these labels are deprecated. Their profiles name the ones that replace them:

| Needs | Deprecated policies, not to be implemented any more | Replaced by |
|-------|-----------------------------------------------------|-------------|
| [ECC-A], average security needs | `ECC_nistP256`, `ECC_brainpoolP256r1`, `ECC_curve25519` | The same names with the suffix `_AesGcm` or `_ChaChaPoly` |
| [ECC-B], high security needs | `ECC_nistP384`, `ECC_brainpoolP384r1`, `ECC_curve448` | The same names with the suffix `_AesGcm` or `_ChaChaPoly` |

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-6 | §6.8 | ECC Security Policies |
| OPC 10000-6 | §6.7.5 | SecureChannelEnhancements |
| OPC 10000-4 | §6.1.8, §7.40.2.5 | Session signatures, EccEncryptedSecret |
| profiles.opcfoundation.org | [CU 3721](https://profiles.opcfoundation.org/conformanceunit/3721) | Security ECC Policy |
| profiles.opcfoundation.org | [profile 2324](https://profiles.opcfoundation.org/profile/2324) | SecurityPolicy – ECC-nistP256-AesGcm |
| profiles.opcfoundation.org | [profile 2285](https://profiles.opcfoundation.org/profile/2285) | SecurityPolicy – ECC-nistP384-AesGcm |
| profiles.opcfoundation.org | [profile 2287](https://profiles.opcfoundation.org/profile/2287) | SecurityPolicy – ECC-curve25519-AesGcm |

## Implementation

**Files**:
- `pkg/base/src/security/securityPoliciesAesGcm.ts` — the policies `ECC_nistP256_AesGcm`, `ECC_curve25519_AesGcm` ([ECC-A]) and `ECC_nistP384_AesGcm` ([ECC-B]), shared with the server
- `pkg/client/src/ownIdentities.ts` — selects the client certificate with the kind of key that a policy requires
- `pkg/client/src/sessions/userTokenProtection.ts` — encrypts passwords and access tokens as `EccEncryptedSecret`

`ECC_nistP256_AesGcm` and `ECC_nistP384_AesGcm` are tested against UA-.NETStandard 2.0 and opcjs-server. `ECC_curve25519_AesGcm` is only tested with opcjs-server, because UA-.NETStandard does not support it on any platform. The policies with ChaCha20-Poly1305, Brainpool curves and curve448 are not implemented, as WebCrypto in browsers lacks these algorithms.
