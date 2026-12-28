# AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The RSA encryption algorithm which is defined in https://tools.ietf.org/html/rfc3447.
The RSAES-OAEP scheme is used. 
The hash algorithm is SHA1 and is described in https://tools.ietf.org/html/rfc6234.
The mask generation algorithm also uses SHA1.
The URI is http://www.w3.org/2001/04/xmlenc#rsa-oaep.
No known exploits exist when using SHA1 with RSAES-OAEP, however, SHA1 was broken in 2017 so use of this algorithm is not recommended.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |

## Implementation

The algorithm is implemented on WebCrypto in `pkg/base/src/cryption/rsaOaep.ts`: key import from certificate and PKCS#8, block sizes, and encryption and decryption of data spanning several blocks. The SecurityPolicies Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) and Aes128_Sha256_RsaOaep (`pkg/base/src/security/securityPolicyAes128Sha256RsaOaep.ts`) use it, in client and server.
