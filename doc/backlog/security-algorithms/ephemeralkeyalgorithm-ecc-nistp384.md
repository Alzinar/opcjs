# EphemeralKeyAlgorithm_ECC-nistP384

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The P-384 curve described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
ECC public key compression is not used.
ECC coordinates are encoded as big endian integers padded with zeros. Signatures and keys are 96 bytes. 
The ECDHE shared secret is calculated according to RFC8422.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
