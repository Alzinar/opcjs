# CertificateSignatureAlgorithm_ECDSA-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

ECC digital signature algorithm described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
The SHA2 algorithm is described in http://tools.ietf.org/html/rfc6234.
The SHA2 algorithm length depends on the public key. 
The length shall be 256 or 384 bits.
The required Hash Algorithm is based on the Curve Size in bits as follows:
SHA-256 if bits 256 and <= 384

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

Generated P-256 certificates are signed with this algorithm (`pkg/base/src/certificates/certificateCrypto.ts`). SecurityPolicy ECC_nistP256_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) accepts no other signatures (`pkg/base/src/security/certificateRequirements.ts`).
