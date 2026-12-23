# KeyDerivationAlgorithm_P-SHA1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The P_SHA-1 pseudo-random function defined in https://tools.ietf.org/html/rfc4346.
The URI is http://docs.oasis-open.org/ws-sx/ws-secureconversation/200512/dk/p_sha1. 
No known exploits exist when using SHA1 with P-SHA-1, however, SHA1 was broken in 2017 so use of this algorithm is not recommended.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – Basic128Rsa15 | Deprecated | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
