# CertificateThumbprintAlgorithm - SHA384

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

A thumbprint for a X.509 certificate calculated by computing the SHA384 hash of the DER encoded form.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-curve448-AesGcm | Released | Required |
| SecurityPolicy – ECC-curve448-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

The channel bound signatures of CreateSession and ActivateSession contain these thumbprints (`pkg/base/src/security/sessionSignature.ts`, OPC 10000-4 §6.1.8). SecurityPolicy ECC_nistP384_AesGcm (`pkg/base/src/security/securityPoliciesAesGcm.ts`) uses them, in client and server.
