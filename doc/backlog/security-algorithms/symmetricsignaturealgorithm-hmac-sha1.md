# SymmetricSignatureAlgorithm_HMAC-SHA1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

A keyed hash which is defined in https://tools.ietf.org/html/rfc2104.
The hash algorithm is SHA1 and is described in https://tools.ietf.org/html/rfc3174.
The URI is http://www.w3.org/2000/09/xmldsig#hmac-sha1.
No known exploits exist when using SHA1 with a keyed hash, however, SHA1 was broken in 2017 so use of this algorithm is not recommended.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – Basic128Rsa15 | Deprecated | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
