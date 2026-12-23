# CertificateSignatureAlgorithm_ECDSA-SHA2-384

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

ECC digital signature algorithm described in http://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.186-4.pdf. 
The SHA2 algorithm is described in http://tools.ietf.org/html/rfc6234.
The hash algorithm length depends on the public key. 
The length shall be at 384 or 521 bits.
The required Hash Algorithm is based on the Curve Size in bits as follows:
SHA-384 if bits > 256 and 384

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy – ECC-brainpoolP384r1 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP384r1-AesGcm | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384-AesGcm | Released | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
