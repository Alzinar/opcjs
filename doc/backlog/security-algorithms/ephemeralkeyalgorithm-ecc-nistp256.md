# EphemeralKeyAlgorithm_ECC-nistP256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The P-256 curve described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf.
ECC public key compression is not used.
ECC coordinates are encoded as big endian integers padded with zeros. Signatures and keys are 64 bytes. 
The ECDHE shared secret is calculated according to RFC8422.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Optional |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/ecdh.ts`. SecurityPolicy ECC_nistP256_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses it for the keys of a SecureChannel and to encrypt user token secrets, in client and server.
