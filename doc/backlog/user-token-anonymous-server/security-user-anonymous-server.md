# Security User Anonymous Server

**Facet**: User Token – Anonymous Server Facet  
**Type**: Required  
**Status**: ✅ Implemented  

## Description

The server must support the `AnonymousIdentityToken` as a valid user identity token in `ActivateSession`. Servers must also allow administrators to disable or enable anonymous access.

**Server responsibilities**:
- Advertise `AnonymousIdentityToken` in the `UserIdentityTokens` array of each `EndpointDescription` returned by `GetEndpoints`, using a `UserTokenPolicy` with:
  - `policyId` — a server-defined unique string identifier for this policy
  - `tokenType` — `Anonymous` (0)
- Accept `ActivateSessionRequest` where `userIdentityToken` is an `AnonymousIdentityToken`, or null or empty.
- Reject tokens that do not conform to an offered `UserTokenPolicy` with `Bad_IdentityTokenInvalid`.
- Create the server-side session with the `Anonymous` role/identity.
- Provide configuration to disable anonymous access (e.g. when only authenticated users are allowed).

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 | §5.7.3 | ActivateSession Service |
| OPC 10000-4 | §7.38.2 | Common StatusCodes (`Bad_IdentityTokenInvalid`) |
| OPC 10000-4 | §7.40.3 | AnonymousIdentityToken |
| OPC 10000-4 | §7.41 | UserTokenPolicy |
| profiles.opcfoundation.org | [CU 3928](https://profiles.opcfoundation.org/conformanceunit/3928) | Security User Anonymous Server |

## Implementation

**Files**:
- `pkg/server/src/services/endpointDescriptions.ts` — advertises an `anonymous` `UserTokenPolicy` (`tokenType = Anonymous`) in every `EndpointDescription`
- `pkg/server/src/security/anonymousAuthenticator.ts` — `validateAnonymousToken()` accepts a null token, an `AnonymousIdentityToken` without a body, and an `AnonymousIdentityToken` with the advertised `policyId`; it rejects everything else with `Bad_IdentityTokenInvalid`
- `pkg/server/src/configuration/configurationServer.ts` — makes the decoder keep the body of a malformed identity token, so that it can be rejected instead of ending the connection
- `pkg/server/src/sessions/sessionManager.ts` — `activateSession()` validates the token during `ActivateSession`

**Not yet implemented**: no configuration flag to disable anonymous access (it is always accepted).
