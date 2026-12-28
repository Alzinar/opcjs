# AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The RSA encryption algorithm which is defined in https://tools.ietf.org/html/rfc3447.
The RSAES-OAEP scheme is used. 
The hash algorithm is SHA2 with 256 bits and is described in https://tools.ietf.org/html/rfc6234.
The mask generation algorithm also uses SHA2 with 256 bits. 
The URI is http://opcfoundation.org/UA/security/rsa-oaep-sha2-256.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/rsaOaep.ts`. SecurityPolicy Aes256_Sha256_RsaPss (`pkg/base/src/security/securityPolicyAes256Sha256RsaPss.ts`) uses it, in client and server.

The profile of RSA_DH_AesGcm lists the algorithm, too, but OPC 10000-6 §6.9 has no message or secret that it encrypts: its OpenSecureChannel messages are only signed, and its secrets use ephemeral keys. So opcjs does not use it there.
