/**
 * @opcjs-base - OPC UA base package
 *
 * Exports builtin types and codec APIs.
 */

export type { IOpcType } from './types/iOpcType.js';
export type { IReader} from './codecs/interfaces/iReader.js';
export type { IWriter } from './codecs/interfaces/iWriter.js';
export {Encoder} from './codecs/encoder.js';
export {Decoder} from './codecs/decoder.js';
export { BinaryReader } from './codecs/binary/binaryReader.js';
export { BinaryWriter } from './codecs/binary/binaryWriter.js';
export { SecureChannelTypeEncoder as BinaryEncoderTransform } from './secureChannel/secureChannelTypeEncoder.js';
export { SecureChannelTypeDecoder as BinaryDecoderTransform } from './secureChannel/secureChannelTypeDecoder.js';
export { DataValue } from './types/dataValue.js';
export { StatusCode, uaStatusCode, StatusCodeFlagBits, StatusCodeGetFlagBits, StatusCodeIs, StatusCodeToString, StatusCodeToStringNumber } from './types/statusCode.js';
export { DiagnosticInfo } from './types/diagnosticInfo.js';
export { resolveDiagnosticInfo } from './types/diagnosticDetails.js';
export type { DiagnosticDetails } from './types/diagnosticDetails.js';
export { ExpandedNodeId } from './types/expandedNodeId.js';
export { ExtensionObject } from './types/extensionObject.js';
export { ExtensionObjectEncoding } from './types/extensionObjectEncoding.js';
export { LocalizedText } from './types/localizedText.js';
export { NodeIdType, NodeId } from './types/nodeId.js';
export { AccessLevelFlags, AccessRestrictionFlags, PermissionFlags, WellKnownRoles } from './types/permissions.js';
export type { RolePermission } from './types/permissions.js';
export { QualifiedName } from './types/qualifiedName.js';
export { BuiltInType } from './types/builtinType.js';
export { Variant } from './types/variant.js';
export type { VariantValue, VariantArrayValue } from './types/variant.js';
export { NumericRange } from './types/numericRange.js';
export type { NumericRangeDimension } from './types/numericRange.js';
export { XmlElement } from './types/xmlElement.js';
export type { UaBoolean, UaSbyte, UaByte, UaInt16, UaUint16, UaInt32, UaUint32, UaInt64, UaUint64, UaFloat, UaDouble, UaString, UaDateTime, UaGuid, UaByteString, UaPrimitive } from './types/primitives.js';
export { uaSbyte, uaByte, uaInt16, uaUint16, uaInt32, uaUint32, uaInt64, uaUint64, uaFloat, uaDouble, uaGuid } from './types/primitives.js';
//export { SecureChannel } from './secureChannel/secureChannel.js';
export type { ISecureChannel } from './secureChannel/iSecureChannel.js';
export { Configuration } from './configuration/configuration.js';
export { registerEncoders } from './schema/encoderRegistrations.js';
export { registerTypeDecoders } from './schema/decoderRegistrations.js';
export { registerBinaryDecoders } from './schema/decoderRegistrations.js';
export { registerXmlDecoders } from './schema/decoderRegistrations.js';
export { registerJsonDecoders } from './schema/decoderRegistrations.js';
export * from './schema/types.js';
export * from './schema/enums.js';

export { LoggerFactory } from './utils/logger/loggerFactory.js';
export type { ILoggerFactory } from './utils/logger/iLoggerFactory.js';
export type { ILogger } from './utils/logger/iLogger.js';
export type { ISink } from './utils/logger/iSink.js';
export { LogRecord } from './utils/logger/logRecord.js';
export { ConsoleSink } from './utils/logger/consoleSink.js';
export { LevelName } from './utils/logger/levelName.js';
export { getLogger, initLoggerProvider } from './utils/logger/loggerProvider.js';
export { isNodeLike } from './utils/environment.js';

export type { MessageTransport } from './transports/messageTransport.js';
export { type ClientTransport, createClientTransport } from './transports/clientTransport.js';
export { TcpTransport } from './transports/tcp/tcpTransport.js';
export type { TcpSocketLike } from './transports/tcp/tcpSocketLike.js';
export { createWebSocketTransport } from './transports/ws/webSocketTransport.js';
export { WebSocketFascade } from './transports/ws/webSocketFascade.js';
export type { WebSocketLike } from './transports/ws/webSocketLike.js';
export { WebSocketReadableStream } from './transports/ws/WebSocketReadableStream.js';
export { WebSocketWritableStream } from './transports/ws/WebSocketWritableStream.js';
export { TcpMessageDecoupler } from './transports/ws/tcpMessageDecoupler.js';
export { TcpMessageInjector } from './transports/ws/tcpMessageInjector.js';
export { TcpConnectionHandler } from './transports/ws/tcpConnectionHandler.js';
export { SecureChannelFacade } from './secureChannel/secureChannelFacade.js';
export { ChannelClosedError, RequestAbandonedError } from './secureChannel/pendingRequests.js';
export { DEFAULT_REQUEST_TIMEOUT_MS, MAX_TIMER_DELAY_MS, RequestTimeoutError } from './secureChannel/requestTimeout.js';
export type { SecurityNegotiator } from './secureChannel/secureChannelContext.js';
export { SecureChannelContext } from './secureChannel/secureChannelContext.js';
export { SecureChannelMessageDecoder } from './secureChannel/secureChannelMessageDecoder.js';
export { SecureChannelMessageEncoder } from './secureChannel/secureChannelMessageEncoder.js';
export { SecureChannelTypeDecoder } from './secureChannel/secureChannelTypeDecoder.js';
export { SecureChannelTypeEncoder } from './secureChannel/secureChannelTypeEncoder.js';
export {SecureChannelChunkReader} from './secureChannel/secureChannelChunkReader.js';
export {SecureChannelChunkWriter} from './secureChannel/secureChannelChunkWriter.js';

// Transport-layer message types (needed by server for TCP handshake)
export { MsgAck } from './transports/messages/msgAck.js';
export { MsgError } from './transports/messages/msgError.js';
export { MsgHello } from './transports/messages/msgHello.js';
export { MsgHeader as TcpMsgHeader } from './transports/messages/msgHeader.js';

// SecureChannel message types (needed by server for channel handling)
export type { MsgBase as ScMsgBase } from './secureChannel/messages/msgBase.js';
export { MsgAsymmetric } from './secureChannel/messages/msgAsymmetric.js';
export { MsgSymmetric } from './secureChannel/messages/msgSymmetric.js';
export { MsgSecurityHeaderAsymmetric } from './secureChannel/messages/msgSecurityHeaderAsymmetric.js';
export { MsgSecurityHeaderSymmetric } from './secureChannel/messages/msgSecurityHeaderSymmetric.js';
export { MsgSequenceHeader } from './secureChannel/messages/msgSequenceHeader.js';
export { MsgHeader as ScMsgHeader } from './secureChannel/messages/msgHeader.js';
export {
  MsgTypeOpenFinal,
  MsgTypeOpenChunk,
  MsgTypeAbort,
  MsgTypeChunk,
  MsgTypeFinal,
  MsgTypeCloseFinal,
} from './secureChannel/messages/msgType.js';

// Security policies (used by client and server to open secured channels)
export { ChannelSecurity, getSenderCertificate, verifyReceiverThumbprint } from './security/channelSecurity.js';
export type { ChannelCertificates } from './security/channelSecurity.js';
export { createApplicationIdentity, loadApplicationIdentity } from './security/applicationIdentity.js';
export type { ApplicationIdentity } from './security/applicationIdentity.js';
export { CertificatePolicyError } from './security/certificatePolicyError.js';
export { findSecurityPolicy, SECURITY_POLICIES } from './security/securityPolicies.js';
export type { SecureChannelEnhancements, SecurityPolicy, SymmetricAlgorithms } from './security/securityPolicy.js';
export type { ChannelRole, KeyAgreement, TokenKeyExchange } from './security/keyAgreement.js';
export { SECURITY_POLICY_NONE_URI } from './security/securityPolicyNone.js';
export { SECURITY_POLICY_BASIC256SHA256_URI } from './security/securityPolicyBasic256Sha256.js';
export { SECURITY_POLICY_AES128_SHA256_RSAOAEP_URI } from './security/securityPolicyAes128Sha256RsaOaep.js';
export { SECURITY_POLICY_AES256_SHA256_RSAPSS_URI } from './security/securityPolicyAes256Sha256RsaPss.js';
export {
  SECURITY_POLICY_ECC_CURVE25519_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP256_AESGCM_URI,
  SECURITY_POLICY_ECC_NISTP384_AESGCM_URI,
  SECURITY_POLICY_RSA_DH_AESGCM_URI,
} from './security/securityPoliciesAesGcm.js';
export {
  createClientSignature,
  createServerSignature,
  createSessionNonce,
  isSessionNonceValid,
  signSessionData,
  verifyClientSignature,
  verifyServerSignature,
  verifySessionSignature,
} from './security/sessionSignature.js';
export type { SessionNonces } from './security/sessionSignature.js';
export {
  createEphemeralKeyError,
  createEphemeralKeyRequest,
  createEphemeralKeyResponse,
  getRequestedKeyPolicyUri,
  readEphemeralKey,
} from './security/sessionEphemeralKey.js';
export { ECC_ENCRYPTED_SECRET_TYPE_ID, getEncryptedSecretTypeId, RSA_ENCRYPTED_SECRET_TYPE_ID } from './security/encryptedSecret.js';
export { decryptEccSecret, encryptEccSecret } from './security/eccEncryptedSecret.js';
export { decryptRsaSecret, encryptRsaSecret } from './security/rsaEncryptedSecret.js';
export { decryptTokenSecret, encryptTokenSecret, MAX_LEGACY_SECRET_LENGTH } from './security/tokenSecret.js';
export { InvalidPublicKeyError } from './cryption/keyExchange.js';
export type { EphemeralKeyPair, KeyExchangeAlgorithm } from './cryption/keyExchange.js';
export type { ChunkPosition, ChunkProtection } from './cryption/chunkProtection.js';
export { SecurityChecksFailedError } from './cryption/securityChecksFailedError.js';
export { ServiceError } from './secureChannel/serviceError.js';
export { SecureChannelError } from './secureChannel/secureChannelError.js';
export { certificateMatchesApplicationUri, certificateMatchesHostName, parseCertificate, splitCertificateChain } from './certificates/certificateCrypto.js';
export { areBytesEqual } from './utils/bytes.js';

// Certificate Management (Security Admin – Certificate Management conformance unit)
export type { ICertificateStore, OwnCertificate, CertificateSubject, CertificateValidationResult } from './certificates/iCertificateStore.js';
export { CERTIFICATE_KEY_TYPES } from './certificates/certificateKeyType.js';
export type { CertificateKeyType } from './certificates/certificateKeyType.js';
export { importOwnCertificate } from './certificates/ownCertificate.js';
export { createDefaultCertificateStore } from './certificates/createDefaultCertificateStore.js';
export type { CreateDefaultCertificateStoreOptions } from './certificates/createDefaultCertificateStore.js';
export { IndexedDbCertificateStore } from './certificates/indexedDbCertificateStore.js';
// FileSystemCertificateStore is intentionally NOT re-exported here: it is Node-only
// (imports node:fs/promises) and reaching it from this barrel breaks browser bundlers
// (e.g. Vite fails hard on the named import of 'path' via its browser-external shim).
// Node consumers get it through `createDefaultCertificateStore()`.


