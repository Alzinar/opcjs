# SecurityPolicy Support

**Facet**: Core 2022 Server Facet  
**Type**: Required  
**Status**: ✅ Implemented  

## Description

The server must support at least one Security Policy. Support of `SecurityPolicy#None` is recommended for testing and compatibility reasons, even if the server also supports more secure policies.

**Server responsibilities**:
- Implement at least one of the following security policies:
  - `SecurityPolicy#None` — no security (recommended for test/dev)
  - `SecurityPolicy#Basic256Sha256` — RSA with SHA-256 (recommended)
  - `SecurityPolicy#Aes128_Sha256_RsaOaep` — RSA-OAEP with AES-128 and SHA-256
  - `SecurityPolicy#Aes256_Sha256_RsaPss` — RSA-PSS with AES-256 and SHA-256
  - `SecurityPolicy#RSA_DH_AesGcm` — RSA certificates with Diffie-Hellman key exchange and AES-GCM
  - ECC-based policies (`ECC_nistP256_AesGcm`, `ECC_nistP384_AesGcm`, `ECC_curve25519_AesGcm`, etc.)
- Expose all supported policies in the endpoints returned by `GetEndpoints`.
- For each secure policy, hold a valid `ApplicationInstanceCertificate` and use it during `OpenSecureChannel`.

**Recommendation**: Servers should support multiple policies and allow the administrator to configure which are enabled and which is the default.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-2 | §4 | Security Model |
| OPC 10000-6 | §7 | Security Policies |
| profiles.opcfoundation.org | [CU 2600](https://profiles.opcfoundation.org/conformanceunit/2600) | SecurityPolicy Support |

## Implementation

**Files**:
- `pkg/base/src/security/` — the SecurityPolicies, shared with the client
- `pkg/server/src/services/endpointDescriptions.ts` — advertises an endpoint for every supported policy and mode
- `pkg/server/src/secureChannel/securityNegotiator.ts` — chooses the policy of a channel and validates the client certificate

`SecurityPolicy#None` is supported, and with `Sign` and `SignAndEncrypt` those that the own certificates in `ConfigurationServer.certificateStore` allow:

| Key of the certificate | Policies |
|------------------------|----------|
| RSA | `Basic256Sha256`, `Aes128_Sha256_RsaOaep`, `Aes256_Sha256_RsaPss`, `RSA_DH_AesGcm` |
| P-256 | `ECC_nistP256_AesGcm` |
| P-384 | `ECC_nistP384_AesGcm` |
| Ed25519 | `ECC_curve25519_AesGcm` |

`allowSecurityPolicyNone: false` disables Sessions without security. A client whose certificate is not trusted only learns `BadSecurityChecksFailed` before the connection is closed; this is tested with `opcjs-client` and the UA-.NETStandard client.
