# KeyDerivationAlgorithm_HKDF-SHA2-384

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The HKDF pseudo-random function defined in
http://tools.ietf.org/html/rfc5869
The hash algorithm is SHA2 with 384 bits and is described in http://tools.ietf.org/html/rfc6234.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-curve448-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve448-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/hkdf.ts`. SecurityPolicy ECC_nistP384_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses it, in client and server.
