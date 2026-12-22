# Interop testing

The goal of interop testing is to test our client and server against other frameworks and SDKs

# 3rd Party frameworks
- UA-.NeteStandard: https://github.com/OPCFoundation/UA-.NETStandard

# Acceptance criteria
- There is a server implemented with the same OPC tree for each framework (3rd-party and ours)
- There is a test client that does the same for each framework (3rd-party and ours).
- There are tests that start each server and run our test client against it. 
- There are tests that run each client against our server.
- The tests can run each after the other.

# Tested features:
- Read integer
  - `ref/uaNet/RefServer` (UA-.NETStandard) vs `opcjs-client`: done (`tst/node` in Node.js, `tst/web` in headless Chromium).
  - opcjs-client vs opcjs-server, and 3rd-party clients vs opcjs-server: not yet done.
- Username/password impersonation (uaNet only): opt in by setting `OPCUA_REF_USERNAME` and `OPCUA_REF_PASSWORD`; anonymous-to-user switch, rejected credentials, and reconnect are covered in `tst/node`.
- Browse (Root, recursive Types, leaf variable): both RefServers.
- Method calls (`Add`, hashing, ByteString/LocalizedText echo incl. a 70 000-byte multi-chunk payload, `SumDoubleArray`): uaNet only; skipped for opcjs-server (no Call service).
- Event subscription with ConditionRefresh: uaNet only; skipped for opcjs-server (no event support).

- Session lifecycle, attribute reads (standard nodes, error codes, `timestampsToReturn`) and publishing (data changes, acknowledgements, keep-alive, error codes): both RefServers.

These tests formerly lived in `packages/*/tests/integration` (the client's against the OPC Foundation ConsoleReferenceServer, the server's against an in-process `opcjs-server`); they now run through the shared `verify*` helpers in `tst/node/tests/shared.ts` against every RefServer. See `ref/README.md` for the coverage table.
