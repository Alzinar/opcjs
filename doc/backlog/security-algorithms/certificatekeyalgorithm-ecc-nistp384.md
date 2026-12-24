# CertificateKeyAlgorithm_ECC-nistP384

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The P-384 or P-521 curve described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
ECC public key compression is not used.
ECC coordinates are encoded as big-endian integers padded with zeros. 
Signatures and keys are 96 bytes or 128 bytes. 
An end entity Certificate shall use P-384.
A CA that issues end entity Certificates shall use P-384.
Other CAs may use P-521.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

The certificate stores generate P-384 keys on request (`pkg/base/src/certificates/certificateCrypto.ts`), next to certificates with other kinds of keys. SecurityPolicy ECC_nistP384_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) accepts only certificates with such a key.

The profile of ECC_nistP384_AesGcm lists CertificateKeyAlgorithm_ECC-brainpoolP384r1 instead of this unit. This looks like a mistake in the profile, as its ephemeral keys, its description and OPC 10000-6 §6.8.1 refer to P-384.
