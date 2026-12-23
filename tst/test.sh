#!/usr/bin/env bash
# Builds everything the integration tests need and runs all of them: the tst/node
# specs in Node.js and (via tst/web) in Chromium, against every RefServer, and the
# uaNet RefClient against the opcjs RefServer. Afterwards it always cleans up
# (stray server processes and generated certificates under tmp/), whether the
# tests pass or not.
#
# Usage (from the repository root): npm run test:int   (also run by `npm test`)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
REF_SERVER_DIR="$REPO_ROOT/ref/uaNet/RefServer"
SECURITY_REF_SERVER_DIR="$REPO_ROOT/ref/uaNet/SecurityRefServer"
OPCJS_SERVER_DIR="$REPO_ROOT/ref/opcjs/RefServer"
NODE_TESTS_DIR="$SCRIPT_DIR/node"
WEB_TESTS_DIR="$SCRIPT_DIR/web"
UANET_CLIENT_DIR="$REPO_ROOT/ref/uaNet/RefClient"

cleanup() {
    echo "[test:int] Cleaning up..."
    # The clients' vitest globalSetup already stops all RefServers on a normal
    # exit; this catches anything left behind by an interrupted/failed run.
    pkill -9 -f "uaNet/RefServer/bin/.*/RefServer$" 2>/dev/null || true
    pkill -9 -f "uaNet/SecurityRefServer/bin/.*/SecurityRefServer$" 2>/dev/null || true
    pkill -9 -f "RefServer\.dll" 2>/dev/null || true
    pkill -9 -f "opcjs/RefServer/dist/index\.js" 2>/dev/null || true
    rm -rf "$REPO_ROOT/tmp"
}
trap cleanup EXIT

echo "[test:int] Building opcjs-base / opcjs-client / opcjs-server (skipped by Nx if already up to date)..."
(cd "$REPO_ROOT" && npx nx run-many -t build -p opcjs-base,opcjs-client,opcjs-server) || exit 1

echo "[test:int] Building RefServer..."
(cd "$REF_SERVER_DIR" && dotnet build) || exit 1

echo "[test:int] Building SecurityRefServer..."
(cd "$SECURITY_REF_SERVER_DIR" && dotnet build) || exit 1

echo "[test:int] Installing/building the opcjs RefServer..."
(cd "$OPCJS_SERVER_DIR" && npm install && npm run build) || exit 1

echo "[test:int] Installing tst/node dependencies..."
(cd "$NODE_TESTS_DIR" && npm install) || exit 1

echo "[test:int] Installing tst/web dependencies and headless Chromium..."
(cd "$WEB_TESTS_DIR" && npm install && npm run install:browser) || exit 1

echo "[test:int] Running tst/node tests..."
(cd "$NODE_TESTS_DIR" && npm test)
node_result=$?

echo "[test:int] Running tst/web tests (headless Chromium)..."
(cd "$WEB_TESTS_DIR" && npm test)
web_result=$?

echo "[test:int] Running uaNet RefClient tests (UA-.NETStandard client vs. opcjs RefServer)..."
(cd "$UANET_CLIENT_DIR" && dotnet test)
dotnet_result=$?

echo "[test:int] tst/node exit code: $node_result, tst/web exit code: $web_result, uaNet RefClient exit code: $dotnet_result"
[[ $node_result -eq 0 && $web_result -eq 0 && $dotnet_result -eq 0 ]]
exit $?
