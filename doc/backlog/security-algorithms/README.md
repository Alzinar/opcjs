# Security Algorithms

**Kind**: Conformance group, not a facet  
**Source**: profiles.opcfoundation.org, UACore 1.05  

## Overview

The algorithms that SecurityPolicy profiles are built from. A server or client does not claim this group as a whole: each unit is needed only for the policies that include it, so see each document for those. Units used only by deprecated policies do not need to be implemented for new work.

## Conformance Units

| Status | Document | Conformance Unit | Released policies using it |
|--------|----------|------------------|----------------------------|
| ✅ | [asymmetricencryptionalgorithm-none.md](./asymmetricencryptionalgorithm-none.md) | AsymmetricEncryptionAlgorithm_None | 15 |
| ✅ | [asymmetricencryptionalgorithm-rsa-oaep-sha1.md](./asymmetricencryptionalgorithm-rsa-oaep-sha1.md) | AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA1 | 2 |
| ✅ | [asymmetricencryptionalgorithm-rsa-oaep-sha2-256.md](./asymmetricencryptionalgorithm-rsa-oaep-sha2-256.md) | AsymmetricEncryptionAlgorithm_RSA-OAEP-SHA2-256 | 3 |
| ❌ | [asymmetricencryptionalgorithm-rsa-pkcs15.md](./asymmetricencryptionalgorithm-rsa-pkcs15.md) | AsymmetricEncryptionAlgorithm_RSA-PKCS15 | 0 (deprecated only) |
| ✅ | [asymmetrickeywrapalgorithm-none.md](./asymmetrickeywrapalgorithm-none.md) | AsymmetricKeyWrapAlgorithm_None | — |
| ✅ | [asymmetricsignaturealgorithm-ecdsa-sha2-256.md](./asymmetricsignaturealgorithm-ecdsa-sha2-256.md) | AsymmetricSignatureAlgorithm_ECDSA-SHA2-256 | 4 |
| ✅ | [asymmetricsignaturealgorithm-ecdsa-sha2-384.md](./asymmetricsignaturealgorithm-ecdsa-sha2-384.md) | AsymmetricSignatureAlgorithm_ECDSA-SHA2-384 | 4 |
| ✅ | [asymmetricsignaturealgorithm-none.md](./asymmetricsignaturealgorithm-none.md) | AsymmetricSignatureAlgorithm_None | 3 |
| ✅ | [asymmetricsignaturealgorithm-pureeddsa-25519.md](./asymmetricsignaturealgorithm-pureeddsa-25519.md) | AsymmetricSignatureAlgorithm_PureEdDSA-25519 | 2 |
| ❌ | [asymmetricsignaturealgorithm-pureeddsa-448.md](./asymmetricsignaturealgorithm-pureeddsa-448.md) | AsymmetricSignatureAlgorithm_PureEdDSA-448 | 2 |
| ❌ | [asymmetricsignaturealgorithm-rsa-pkcs15-sha1.md](./asymmetricsignaturealgorithm-rsa-pkcs15-sha1.md) | AsymmetricSignatureAlgorithm_RSA-PKCS15-SHA1 | 0 (deprecated only) |
| ✅ | [asymmetricsignaturealgorithm-rsa-pkcs15-sha2-256.md](./asymmetricsignaturealgorithm-rsa-pkcs15-sha2-256.md) | AsymmetricSignatureAlgorithm_RSA-PKCS15-SHA2-256 | 4 |
| ✅ | [asymmetricsignaturealgorithm-rsa-pss-sha2-256.md](./asymmetricsignaturealgorithm-rsa-pss-sha2-256.md) | AsymmetricSignatureAlgorithm_RSA-PSS-SHA2-256 | 1 |
| ❌ | [certificatekeyalgorithm-ecc-brainpoolp256r1.md](./certificatekeyalgorithm-ecc-brainpoolp256r1.md) | CertificateKeyAlgorithm_ECC-brainpoolP256r1 | 2 |
| ❌ | [certificatekeyalgorithm-ecc-brainpoolp384r1.md](./certificatekeyalgorithm-ecc-brainpoolp384r1.md) | CertificateKeyAlgorithm_ECC-brainpoolP384r1 | 3 |
| ✅ | [certificatekeyalgorithm-ecc-curve25519.md](./certificatekeyalgorithm-ecc-curve25519.md) | CertificateKeyAlgorithm_ECC-curve25519 | 2 |
| ❌ | [certificatekeyalgorithm-ecc-curve448.md](./certificatekeyalgorithm-ecc-curve448.md) | CertificateKeyAlgorithm_ECC-curve448 | 2 |
| ✅ | [certificatekeyalgorithm-ecc-nistp256.md](./certificatekeyalgorithm-ecc-nistp256.md) | CertificateKeyAlgorithm_ECC-nistP256 | 2 |
| ✅ | [certificatekeyalgorithm-ecc-nistp384.md](./certificatekeyalgorithm-ecc-nistp384.md) | CertificateKeyAlgorithm_ECC-nistP384 | 1 |
| ✅ | [certificatekeyalgorithm-rsa.md](./certificatekeyalgorithm-rsa.md) | CertificateKeyAlgorithm_RSA | 5 |
| ✅ | [certificatesignaturealgorithm-ecdsa-sha2-256.md](./certificatesignaturealgorithm-ecdsa-sha2-256.md) | CertificateSignatureAlgorithm_ECDSA-SHA2-256 | 4 |
| ✅ | [certificatesignaturealgorithm-ecdsa-sha2-384.md](./certificatesignaturealgorithm-ecdsa-sha2-384.md) | CertificateSignatureAlgorithm_ECDSA-SHA2-384 | 4 |
| ✅ | [certificatesignaturealgorithm-none.md](./certificatesignaturealgorithm-none.md) | CertificateSignatureAlgorithm_None | 2 |
| ✅ | [certificatesignaturealgorithm-pureeddsa-25519.md](./certificatesignaturealgorithm-pureeddsa-25519.md) | CertificateSignatureAlgorithm_PureEdDSA-25519 | 2 |
| ❌ | [certificatesignaturealgorithm-pureeddsa-448.md](./certificatesignaturealgorithm-pureeddsa-448.md) | CertificateSignatureAlgorithm_PureEdDSA-448 | 2 |
| ❌ | [certificatesignaturealgorithm-rsa-pkcs15-sha1.md](./certificatesignaturealgorithm-rsa-pkcs15-sha1.md) | CertificateSignatureAlgorithm_RSA-PKCS15-SHA1 | 0 (deprecated only) |
| ✅ | [certificatesignaturealgorithm-rsa-pkcs15-sha2-256.md](./certificatesignaturealgorithm-rsa-pkcs15-sha2-256.md) | CertificateSignatureAlgorithm_RSA-PKCS15-SHA2-256 | 5 |
| ✅ | [certificatethumbprintalgorithm-sha256.md](./certificatethumbprintalgorithm-sha256.md) | CertificateThumbprintAlgorithm - SHA256 | 8 |
| ✅ | [certificatethumbprintalgorithm-sha384.md](./certificatethumbprintalgorithm-sha384.md) | CertificateThumbprintAlgorithm - SHA384 | 6 |
| ❌ | [ephemeralkeyalgorithm-ecc-brainpoolp256r1.md](./ephemeralkeyalgorithm-ecc-brainpoolp256r1.md) | EphemeralKeyAlgorithm_ECC-brainpoolP256r1 | 2 |
| ❌ | [ephemeralkeyalgorithm-ecc-brainpoolp384r1.md](./ephemeralkeyalgorithm-ecc-brainpoolp384r1.md) | EphemeralKeyAlgorithm_ECC-brainpoolP384r1 | 2 |
| ✅ | [ephemeralkeyalgorithm-ecc-curve25519.md](./ephemeralkeyalgorithm-ecc-curve25519.md) | EphemeralKeyAlgorithm_ECC-curve25519 | 2 |
| ❌ | [ephemeralkeyalgorithm-ecc-curve448.md](./ephemeralkeyalgorithm-ecc-curve448.md) | EphemeralKeyAlgorithm_ECC-curve448 | 2 |
| ✅ | [ephemeralkeyalgorithm-ecc-nistp256.md](./ephemeralkeyalgorithm-ecc-nistp256.md) | EphemeralKeyAlgorithm_ECC-nistP256 | 2 |
| ✅ | [ephemeralkeyalgorithm-ecc-nistp384.md](./ephemeralkeyalgorithm-ecc-nistp384.md) | EphemeralKeyAlgorithm_ECC-nistP384 | 2 |
| ✅ | [ephemeralkeyalgorithm-none.md](./ephemeralkeyalgorithm-none.md) | EphemeralKeyAlgorithm_None | 3 |
| ✅ | [ephemeralkeyalgorithm-rsadh.md](./ephemeralkeyalgorithm-rsadh.md) | EphemeralKeyAlgorithm_RSADH | 2 |
| ✅ | [keyderivationalgorithm-hkdf-sha2-256.md](./keyderivationalgorithm-hkdf-sha2-256.md) | KeyDerivationAlgorithm_HKDF-SHA2-256 | 8 |
| ✅ | [keyderivationalgorithm-hkdf-sha2-384.md](./keyderivationalgorithm-hkdf-sha2-384.md) | KeyDerivationAlgorithm_HKDF-SHA2-384 | 6 |
| ✅ | [keyderivationalgorithm-none.md](./keyderivationalgorithm-none.md) | KeyDerivationAlgorithm_None | 1 |
| ❌ | [keyderivationalgorithm-p-sha1.md](./keyderivationalgorithm-p-sha1.md) | KeyDerivationAlgorithm_P-SHA1 | 0 (deprecated only) |
| ✅ | [keyderivationalgorithm-p-sha2-256.md](./keyderivationalgorithm-p-sha2-256.md) | KeyDerivationAlgorithm_P-SHA2-256 | 3 |
| ✅ | [symmetricencryptionalgorithm-aes128-cbc.md](./symmetricencryptionalgorithm-aes128-cbc.md) | SymmetricEncryptionAlgorithm_AES128-CBC | 1 |
| ❌ | [symmetricencryptionalgorithm-aes128-ctr.md](./symmetricencryptionalgorithm-aes128-ctr.md) | SymmetricEncryptionAlgorithm_AES128-CTR | 1 |
| ✅ | [symmetricencryptionalgorithm-aes128-gcm.md](./symmetricencryptionalgorithm-aes128-gcm.md) | SymmetricEncryptionAlgorithm_AES128-GCM | 4 |
| ✅ | [symmetricencryptionalgorithm-aes256-cbc.md](./symmetricencryptionalgorithm-aes256-cbc.md) | SymmetricEncryptionAlgorithm_AES256-CBC | 2 |
| ❌ | [symmetricencryptionalgorithm-aes256-ctr.md](./symmetricencryptionalgorithm-aes256-ctr.md) | SymmetricEncryptionAlgorithm_AES256-CTR | 1 |
| ✅ | [symmetricencryptionalgorithm-aes256-gcm.md](./symmetricencryptionalgorithm-aes256-gcm.md) | SymmetricEncryptionAlgorithm_AES256-GCM | 3 |
| ❌ | [symmetricencryptionalgorithm-chacha20poly1305.md](./symmetricencryptionalgorithm-chacha20poly1305.md) | SymmetricEncryptionAlgorithm_ChaCha20Poly1305 | 7 |
| ✅ | [symmetricencryptionalgorithm-none.md](./symmetricencryptionalgorithm-none.md) | SymmetricEncryptionAlgorithm_None | 1 |
| ✅ | [symmetricsignaturealgorithm-aes128-gcm.md](./symmetricsignaturealgorithm-aes128-gcm.md) | SymmetricSignatureAlgorithm_AES128-GCM | 4 |
| ✅ | [symmetricsignaturealgorithm-aes256-gcm.md](./symmetricsignaturealgorithm-aes256-gcm.md) | SymmetricSignatureAlgorithm_AES256-GCM | 3 |
| ❌ | [symmetricsignaturealgorithm-chacha20poly1305.md](./symmetricsignaturealgorithm-chacha20poly1305.md) | SymmetricSignatureAlgorithm_ChaCha20Poly1305 | 7 |
| ❌ | [symmetricsignaturealgorithm-hmac-sha1.md](./symmetricsignaturealgorithm-hmac-sha1.md) | SymmetricSignatureAlgorithm_HMAC-SHA1 | 0 (deprecated only) |
| ✅ | [symmetricsignaturealgorithm-hmac-sha2-256.md](./symmetricsignaturealgorithm-hmac-sha2-256.md) | SymmetricSignatureAlgorithm_HMAC-SHA2-256 | 5 |
| ❌ | [symmetricsignaturealgorithm-hmac-sha2-384.md](./symmetricsignaturealgorithm-hmac-sha2-384.md) | SymmetricSignatureAlgorithm_HMAC-SHA2-384 | 0 (deprecated only) |
| ✅ | [symmetricsignaturealgorithm-none.md](./symmetricsignaturealgorithm-none.md) | SymmetricSignatureAlgorithm_None | 1 |
| ❌ | [symmetricsignaturealgorithm-poly1305.md](./symmetricsignaturealgorithm-poly1305.md) | SymmetricSignatureAlgorithm_Poly1305 | 0 (deprecated only) |

### Summary

| Total | Implemented | Partial | Missing |
|-------|-------------|---------|---------|
| 58 | 39 | 0 | 19 |
