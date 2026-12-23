# CertificateSignatureAlgorithm_RSA-PKCS15-SHA1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The RSA signature algorithm which is defined in https://tools.ietf.org/html/rfc3447.
The RSASSA-PKCS1-v1_5 scheme is used.
The hash algorithm is SHA1 and is described in https://tools.ietf.org/html/rfc3174.
The URI is http://www.w3.org/2000/09/xmldsig#rsa-sha1.
SHA1 was broken in 2017 so this algorithm should not be used.
The SHA2 algorithm with 244, 256, 384 or 512 bits may be used instead of SHA1. 
The SHA2 algorithm is described in https://tools.ietf.org/html/rfc6234.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – Basic128Rsa15 | Deprecated | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
