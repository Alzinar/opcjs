# SymmetricSignatureAlgorithm_ChaCha20Poly1305

**Conformance group**: Security Algorithms  
**Status**: ❌ Not yet implemented  

## Description

An AuthenticatedEncryption algorithm which creates a Signature as part of the encryption process defined in https://tools.ietf.org/html/rfc8439.
When using SignOnly, the encrypted data portion has zero length but it otherwise the same as SignAndEncrypt.
The key is generated using the algorithm specified in 2.6 of RFC8439.

## Used by

| SecurityPolicy | Profile status | Type |
|---|---|---|
| SecurityPolicy - RSA-DH-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC B] – ECC-curve25519-ChaChaPoly | Released | Required |
| SecurityPolicy [ECC-A] – ECC-curve25519-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-brainpoolP256r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-brainpoolP384r1-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-curve448-ChaCha20Poly1305 | Deprecated | Required |
| SecurityPolicy – ECC-curve448-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP256-ChaChaPoly | Released | Required |
| SecurityPolicy – ECC-nistP384-ChaChaPoly | Released | Required |

## Implementation

Only SecurityPolicy None is implemented for SecureChannels.
