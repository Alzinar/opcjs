# CertificateThumbprintAlgorithm - SHA256

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

A thumbprint for a X.509 certificate calculated by computing the SHA256 hash of the DER encoded form.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-AesGcm | Released | Required |
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC A] – ECC-brainpoolP256r1-AesGcm | Released | Required |
| SecurityPolicy [ECC A] – ECC-nistP256-AesGcm | Released | Required |
| SecurityPolicy [ECC B] – ECC-curve25519-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-brainpoolP256r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-curve25519-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
