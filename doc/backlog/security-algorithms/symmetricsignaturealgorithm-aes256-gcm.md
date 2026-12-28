# SymmetricSignatureAlgorithm_AES256-GCM

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The AES encryption algorithm which is defined in https://csrc.nist.gov/pubs/fips/197/final.
Data is encrypted using the GCM mode described in https://csrc.nist.rip/pubs/sp/800/38/d/final.
GCM combines encryption and signing into a single algorithm.
The key size is 256 bits. The tag size is 16 bytes.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve448-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |

## Implementation

Messages with SecurityMode Sign get an authentication tag without being encrypted (`pkg/base/src/cryption/authenticatedChunkSecurity.ts`). SecurityPolicy ECC_nistP384_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses it, in client and server.
