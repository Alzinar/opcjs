# KeyDerivationAlgorithm_HKDF-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The HKDF pseudo-random function defined in
http://tools.ietf.org/html/rfc5869.
The hash algorithm is SHA2 with 256 bits and is described in http://tools.ietf.org/html/rfc6234.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC A] – ECC-brainpoolP256r1-AesGcm | Released | Required |
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy [ECC B] – ECC-curve25519-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519 | Deprecated | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-curve25519-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve448 | Deprecated | Required |
| SecurityPolicy – ECC-curve448-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/hkdf.ts`. The SecurityPolicies RSA_DH_AesGcm, ECC_nistP256_AesGcm and ECC_curve25519_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) use it, in client and server.
