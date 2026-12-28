# CertificateSignatureAlgorithm_PureEdDSA-25519

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

ECC digital signature algorithm Ed25519 described in
http://tools.ietf.org/html/rfc8032.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC B] – ECC-curve25519-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519 | Deprecated | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-curve25519-AesGcm | Released | Required |

## Implementation

Generated Ed25519 certificates are signed with this algorithm (`pkg/base/src/certificates/certificateCrypto.ts`). SecurityPolicy ECC_curve25519_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) accepts no other signatures (`pkg/base/src/security/certificateRequirements.ts`).
