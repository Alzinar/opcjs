# SymmetricEncryptionAlgorithm_AES256-CTR

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

The AES encryption algorithm which is defined in https://nvlpubs.nist.gov/nistpubs/FIPS/NIST.FIPS.197-upd1.pdf.
Multiple blocks encrypted using the CTR mode described in http://nvlpubs.nist.gov/nistpubs/Legacy/SP/nistspecialpublication800-38a.pdf. 
The counter block format is defined in https://tools.ietf.org/html/rfc3686.
The key size is 256 bits. The block size is 16 bytes. The input nonce length is 4 bytes.
The URI is http://opcfoundation.org/UA/security/aes256-ctr.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - PubSub-Aes256-CTR | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
