# CertificateKeyAlgorithm_ECC-nistP256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The P-256 or P-384 curve described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf.
ECC public key compression is not used.
ECC coordinates are encoded as big-endian integers padded with zeros. 
Signatures and keys are 64 bytes or 96 bytes. 
An end entity Certificate shall use P-256.
A CA that issues end entity Certificates shall use P-256.
Other CAs may use P-384.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Required |

## Implementation

The certificate stores generate P-256 keys on request (`pkg/base/src/certificates/certificateCrypto.ts`), next to certificates with other kinds of keys. SecurityPolicy ECC_nistP256_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) accepts only certificates with such a key.
