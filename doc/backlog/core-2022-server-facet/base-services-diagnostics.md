# Base Services Diagnostics

**Facet**: Core 2022 Server Facet  
**Type**: Optional  
**Status**: ✅ Implemented  

## Description

The server must return available diagnostic information as requested by the `returnDiagnostics` bitmask parameter in the `RequestHeader`. This allows clients to request additional troubleshooting information for failed operations.

**`returnDiagnostics` bitmask** (OPC 10000-4 §7.32):

| Bit | Name | Description |
|-----|------|-------------|
| 0 | ServiceLevel / SymbolicId | Return the symbolic Id of the top-level status |
| 1 | ServiceLevel / LocalizedText | Return the localised description |
| 2 | ServiceLevel / AdditionalInfo | Return extra info string |
| 3 | ServiceLevel / InnerStatusCode | Return inner status code |
| 4 | ServiceLevel / InnerDiagnostics | Return inner diagnostics |
| 5–9 | OperationLevel variants | Same for individual operation results |

**Server responsibilities**:
- Check the `returnDiagnostics` field in every `RequestHeader`.
- Populate the `diagnosticInfos` array in the response with the requested level of detail.
- When `returnDiagnostics = 0` (or the field is not set), omit diagnostic info for performance.

## Specification References

| Reference | Section | Topic |
|-----------|---------|-------|
| OPC 10000-4 | §7.12 | DiagnosticInfo |
| OPC 10000-4 | §7.32 | RequestHeader.returnDiagnostics |
| profiles.opcfoundation.org | [CU 3983](https://profiles.opcfoundation.org/conformanceunit/3983) | Base Services Diagnostics |

## Implementation

`pkg/server/src/services/returnDiagnostics.ts` applies the bitmask to every response, called by `services/serviceDispatcher.ts`.

- The server returns `LocalizedText` (with `Locale` `en`) and `AdditionalInfo`, for the service and for each operation. It has no symbolic ids or inner diagnostics, so those bits have no effect.
- The text depends on the StatusCode. Methods can explain an error with `clientMessage` of a `MethodError`; the message of the error itself stays in the log of the server.
- `diagnosticInfos` is empty if the client did not ask for diagnostics or no operation failed.
- A service that was rejected for security reasons gets no diagnostics (OPC 10000-4 §7.12).

**Tests**: `pkg/server/tests/diagnostics.test.ts`, `tst/node/tests/diagnostics.ts`, `ref/uaNet{1,2}/RefClient/OpcjsDiagnosticsTests.cs`
