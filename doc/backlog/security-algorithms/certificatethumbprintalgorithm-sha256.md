# CertificateThumbprintAlgorithm - SHA256

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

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

The channel bound signatures of CreateSession and ActivateSession contain these thumbprints (`pkg/base/src/security/sessionSignature.ts`, OPC 10000-4 §6.1.8). The SecurityPolicies RSA_DH_AesGcm, ECC_nistP256_AesGcm and ECC_curve25519_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) use them, in client and server.
