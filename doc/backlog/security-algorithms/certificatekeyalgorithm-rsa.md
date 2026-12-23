# CertificateKeyAlgorithm_RSA

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The RSA algorithm described in http://www.faqs.org/rfcs/rfc3447.html.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |
| SecurityPolicy – Basic128Rsa15 | Deprecated | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |

## Implementation

RSA-2048 keys are generated for application instance certificates (`pkg/base/src/certificates/certificateCrypto.ts`). SecurityPolicy Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) accepts keys of 2048 to 4096 bits.
