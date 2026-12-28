# KeyDerivationAlgorithm_P-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The P_SHA256 pseudo-random function defined in https://tools.ietf.org/html/rfc5246. 
The URI is http://docs.oasis-open.org/ws-sx/ws-secureconversation/200512/dk/p_sha256.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/pSha256.ts`. The SecurityPolicies Basic256Sha256, Aes128_Sha256_RsaOaep and Aes256_Sha256_RsaPss (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`, `pkg/base/src/security/securityPolicyAes128Sha256RsaOaep.ts` and `pkg/base/src/security/securityPolicyAes256Sha256RsaPss.ts`) use it, in client and server.
