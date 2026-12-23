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

Implemented on WebCrypto in `pkg/base/src/cryption/pSha256.ts`. SecurityPolicy Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) uses it, in client and server.
