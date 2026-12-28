# EphemeralKeyAlgorithm_RSADH

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The Diffie-Hellman key negotiation algorithm defined in https://www.rfc-editor.org/rfc/rfc2631.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |

## Implementation

Implemented in `pkg/base/src/cryption/ffdhe3072.ts` for the group ffdhe3072, the only one that OPC 10000-6 Table 72 defines. SecurityPolicy RSA_DH_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses it for the keys of a SecureChannel and to encrypt user token secrets, in client and server.

WebCrypto has no Diffie-Hellman with finite fields, so the calculation uses `BigInt`. Its duration depends on the numbers, which could reveal parts of a private key to someone who measures it. Every private key is therefore random and used for a single exchange. Applications that have to rule this out should prefer a policy with elliptic curves.
