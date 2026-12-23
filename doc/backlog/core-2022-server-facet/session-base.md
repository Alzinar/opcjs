# Session Base

**Facet**: Core 2022 Server Facet  
**Type**: Required  
**Status**: ✅ Implemented  

## Description

The server must support the Session Service Set: `CreateSession`, `ActivateSession`, and `CloseSession` — except the use of `ActivateSession` to change the session user (that is covered by the optional [Session Change User](./session-change-user.md) CU).

**Server responsibilities**:

### CreateSession
- Validate the `clientDescription`, `serverUri`, and `endpointUrl`.
- Generate a unique `sessionId` (NodeId) and `authenticationToken` (opaque, secret token; at least 32 random bytes unless the communication stack verifies the sender).
- Generate a fresh `serverNonce` (at least 32 bytes of cryptographic random data).
- Return `serverCertificate` for client certificate validation.
- Return `revisedSessionTimeout` clamped to the server's configured min/max.
- If `SecurityMode = None`: the Application Certificate and Nonce are optional; signatures are null/empty.

### ActivateSession
- Validate the `clientSignature` over `serverCertificate + serverNonce` (when security is enabled).
- Authenticate the user identity using the supplied `userIdentityToken`.
- Generate a new `serverNonce` to be used for the next `ActivateSession` call.
- Bind the session to the current SecureChannel; reject requests on a different channel until re-activated.

### CloseSession
- Delete server-side state for the session.
- Also accept sessions that were not activated, but only from the SecureChannel that created them.
- If `deleteSubscriptions = true`, delete all subscriptions owned by the session.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 | §5.7.2 | CreateSession |
| OPC 10000-4 | §5.7.3 | ActivateSession |
| OPC 10000-4 | §5.7.4 | CloseSession |
| OPC 10000-4 | §7.35 | SessionAuthenticationToken |
| profiles.opcfoundation.org | [CU 3175](https://profiles.opcfoundation.org/conformanceunit/3175) | Session Base |

## Implementation

**Files**:
- `pkg/server/src/services/sessionService.ts` — `createSession()`, `activateSession()`, `closeSession()`
- `pkg/server/src/sessions/sessionManager.ts` — session store, `authenticationToken` generation, timeout scheduling, channel binding
- `pkg/server/src/sessions/session.ts` — per-session state

The `authenticationToken` is a ByteString NodeId with 32 random bytes. It is never logged; log and error messages name the public `sessionId`, which is numbered consecutively and unrelated to the token.

`ActivateSession` answers every failure with a `ServiceFault` (OPC 10000-4 §5.3); the SecureChannel and the session stay usable, so that the client can try again. That includes user identity tokens that cannot be decoded (`Bad_IdentityTokenInvalid`).

`CloseSession` only requires that the session belongs to the SecureChannel of the request, see `validateSessionOwner()`. All other services also require an activated session.

`CloseSession` with `deleteSubscriptions = true` disposes every `Subscription` owned by the session (see `SubscriptionManager`).

**Known deviation**: a service other than `ActivateSession` and `CloseSession` that is called before the activation is rejected with `Bad_SessionClosed`, but the session is not closed (OPC 10000-4 §5.7.3.1).
