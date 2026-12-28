# SymmetricEncryptionAlgorithm_AES256-CBC

**Conformance group**: Security Algorithms  
**Status**: ✅ Implemented  

## Description

The AES encryption algorithm which is defined in https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.197-upd1.pdf.
Multiple blocks encrypted using the CBC mode described in http://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf. 
The key size is 256 bits. The block size is 16 bytes.
The URI is http://www.w3.org/2001/04/xmlenc#aes256-cbc.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - Aes256-Sha256-RsaPss | Released | Required |
| SecurityPolicy [B] – Basic256Sha256 | Released | Required |
| SecurityPolicy – Basic256 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP384r1 | Deprecated | Required |
| SecurityPolicy – ECC-nistP384 | Deprecated | Required |

## Implementation

Implemented on WebCrypto in `pkg/base/src/cryption/aesCbc.ts`. The SecurityPolicies Basic256Sha256 (`pkg/base/src/security/securityPolicyBasic256Sha256.ts`) and Aes256_Sha256_RsaPss (`pkg/base/src/security/securityPolicyAes256Sha256RsaPss.ts`) use it, in client and server.
