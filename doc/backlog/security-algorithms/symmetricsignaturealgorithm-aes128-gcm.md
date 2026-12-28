# SymmetricSignatureAlgorithm_AES128-GCM

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The AES encryption algorithm which is defined in https://csrc.nist.gov/pubs/fips/197/final.
Data is encrypted using the GCM mode described in https://csrc.nist.rip/pubs/sp/800/38/d/final.
GCM combines encryption and signing into a single algorithm.
The key size is 128 bits. The tag size is 16 bytes.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy [ECC A] – ECC-brainpoolP256r1-AesGcm | Released | Required |
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve25519-AesGcm | Released | Required |

## Implementation

Messages with SecurityMode Sign get an authentication tag without being encrypted (`pkg/base/src/cryption/authenticatedChunkSecurity.ts`). The SecurityPolicies RSA_DH_AesGcm, ECC_nistP256_AesGcm and ECC_curve25519_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) use it, in client and server.
