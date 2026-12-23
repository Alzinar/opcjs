# CertificateKeyAlgorithm_ECC-nistP384

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The P-384 or P-521 curve described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
ECC public key compression is not used.
ECC coordinates are encoded as big-endian integers padded with zeros. 
Signatures and keys are 96 bytes or 128 bytes. 
An end entity Certificate shall use P-384.
A CA that issues end entity Certificates shall use P-384.
Other CAs may use P-521.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
