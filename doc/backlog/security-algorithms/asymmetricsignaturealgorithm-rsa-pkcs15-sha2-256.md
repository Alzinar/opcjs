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

Implemented on WebCrypto in `pkg/base/src/cryption/rsaPkcs15Sha256.ts`. SecurityPolicy Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) uses it, in client and server.
