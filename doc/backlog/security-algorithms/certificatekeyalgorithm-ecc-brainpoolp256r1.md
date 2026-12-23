# CertificateKeyAlgorithm_ECC-brainpoolP256r1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The non-twisted 256 or 384 bit curve described in http://www.faqs.org/rfcs/rfc5639.html. 
ECC public key compression is not used.
ECC coordinates are encoded as big-endian integers padded with zeros. 
Signatures and keys are 64 bytes or 96 bytes.
An end entity Certificate shall use P256r1.
A CA that issues end entity Certificates shall use P256r1.
Other CAs may use P384r1.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [ECC A] – ECC-brainpoolP256r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP256r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
