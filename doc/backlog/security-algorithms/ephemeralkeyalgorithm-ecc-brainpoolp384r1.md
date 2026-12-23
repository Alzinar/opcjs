# EphemeralKeyAlgorithm_ECC-brainpoolP384r1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The non-twisted 384 bit curve described in http://www.faqs.org/rfcs/rfc5639.html. 
ECC public key compression is not used.
ECC coordinates are encoded as big endian integers padded with zeros. 
Signatures and keys are 96 bytes. 
The ECDHE shared secret is calculated according to RFC8422.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
