# CertificateKeyAlgorithm_ECC-brainpoolP384r1

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The non-twisted 384 or 512 bit curve described in http://www.faqs.org/rfcs/rfc5639.html. 
ECC public key compression is not used.
ECC coordinates are encoded as big endian integers padded with zeros. 
Signatures and keys are 96 and 128 bytes. 
An end entity Certificate shall use P384r1.
A CA that issues end entity Certificates shall use P384r1.
Other CAs may use P512r1.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
