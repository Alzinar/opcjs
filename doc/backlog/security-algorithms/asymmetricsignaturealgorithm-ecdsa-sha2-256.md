# AsymmetricSignatureAlgorithm_ECDSA-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

ECC digital signature algorithm described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
The hash algorithm is SHA2 with 256 bits and is described in http://tools.ietf.org/html/rfc6234.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC A] – ECC-brainpoolP256r1-AesGcm | Released | Required |
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/signatureAlgorithms.ts`. SecurityPolicy ECC_nistP256_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses it, in client and server.
