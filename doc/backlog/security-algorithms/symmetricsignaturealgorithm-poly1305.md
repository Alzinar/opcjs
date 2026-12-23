# SymmetricSignatureAlgorithm_Poly1305

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

An algorithm to create a message authentication code defined in https://tools.ietf.org/html/rfc8439.

When using SignOnly, the Poly1305 key is generated using the algorithm specified in 2.6 of RFC8439.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC-A] – ECC-curve25519 | Deprecated | Required |
| SecurityPolicy – ECC-curve448 | Deprecated | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
