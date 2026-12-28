# AsymmetricSignatureAlgorithm_RSA-PKCS15-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The RSA signature algorithm which is defined in https://tools.ietf.org/html/rfc3447.
The RSASSA-PKCS1-v1_5 scheme is used. 
The hash algorithm is SHA2 with 256bits and is described in https://tools.ietf.org/html/rfc6234. 
The URI is http://www.w3.org/2001/04/xmldsig-more#rsa-sha256.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/signatureAlgorithms.ts`. The SecurityPolicies Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`), Aes128_Sha256_RsaOaep (`pkg/base/src/security/securityPolicyAes128Sha256RsaOaep.ts`) and RSA_DH_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) use it, in client and server.
