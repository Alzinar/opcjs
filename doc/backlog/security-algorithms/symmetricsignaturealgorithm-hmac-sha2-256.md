# SymmetricSignatureAlgorithm_HMAC-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

A keyed hash used for message authentication which is defined in https://tools.ietf.org/html/rfc2104.
The hash algorithm is SHA2 with 256 bits and described in https://tools.ietf.org/html/rfc4634

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |
| SecurityPolicy - PubSub-Aes256-CTR | Released | Required |
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [A] - PubSub-Aes128-CTR | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1 | Deprecated | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/hmacSha256.ts`. SecurityPolicy Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) uses it, in client and server.
