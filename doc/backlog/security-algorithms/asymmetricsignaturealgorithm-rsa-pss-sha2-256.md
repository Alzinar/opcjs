# AsymmetricSignatureAlgorithm_RSA-PSS-SHA2-256

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The RSA signature algorithm which is defined in https://tools.ietf.org/html/rfc3447.
The RSASSA-PSS scheme is used. 
The hash algorithm is SHA2 with 256bits and is described in https://tools.ietf.org/html/rfc6234.
The mask generation algorithm also uses SHA2 with 256 bits.
The salt length is 32 bytes. 
The URI is http://opcfoundation.org/UA/security/rsa-pss-sha2-256.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
