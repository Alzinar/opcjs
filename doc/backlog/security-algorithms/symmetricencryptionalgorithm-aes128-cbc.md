# SymmetricEncryptionAlgorithm_AES128-CBC

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The AES encryption algorithm which is defined in https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.197-upd1.pdf.
Multiple blocks encrypted using the CBC mode described in http://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf. 
The key size is 128 bits. The block size is 16 bytes.
The URI is http://www.w3.org/2001/04/xmlenc#aes128-cbc.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy [A] - Aes128-Sha256-RsaOaep | Released | Required |
| SecurityPolicy [ECC-B] – ECC-nistP256 | Deprecated | Required |
| SecurityPolicy – Basic128Rsa15 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1 | Deprecated | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
