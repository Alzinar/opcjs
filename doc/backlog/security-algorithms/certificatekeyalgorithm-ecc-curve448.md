# CertificateKeyAlgorithm_ECC-curve448

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

Curve448 described in http://tools.ietf.org/html/rfc7748.
ECC public keys are a single coordinate.
ECC coordinates are encoded as little endian integers padded with zeros. 
Signatures are 114 bytes, EphemeralKeys are 56 bytes and the public key in Certificates is 57 bytes.
The ECDHE shared secret is calculated according to http://tools.ietf.org/html/rfc7748.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-curve448 | Deprecated | Required |
| SecurityPolicy – ECC-curve448-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve448-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-curve448-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
