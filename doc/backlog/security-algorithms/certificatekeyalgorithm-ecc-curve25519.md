# CertificateKeyAlgorithm_ECC-curve25519

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

Curve25519 described in http://tools.ietf.org/html/rfc7748.
ECC public keys are a single coordinate.
ECC coordinates are encoded as little endian integers padded with zeros. 
Signatures are 64 bytes and keys are 32 bytes.
The ECDHE shared secret is calculated according to http://tools.ietf.org/html/rfc7748.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC B] – ECC-curve25519-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519 | Deprecated | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-curve25519-AesGcm | Released | Required |

## Implementation

The certificate stores generate Ed25519 keys on request (`pkg/base/src/certificates/certificateCrypto.ts`), next to certificates with other kinds of keys. SecurityPolicy ECC_curve25519_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) accepts only certificates with such a key.
