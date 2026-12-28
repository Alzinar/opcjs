#!/usr/bin/env bash
# Builds everything the integration tests need and runs all of them: the tst/node
# specs in Node.js and (via tst/web) in Chromium, against every RefServer, and the
# uaNet1 and uaNet2 RefClients against the opcjs RefServer. Afterwards it always cleans up
# (stray server processes and generated certificates under tmp/), whether the
# tests pass or not.
#
# Usage (from the repository root): npm run test:int   (also run by `npm test`)

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
DOTNET_PROJECTS=(uaNet1/RefServer uaNet1/RefClient uaNet2/RefServer uaNet2/RefClient)
OPCJS_SERVER_DIR="$REPO_ROOT/ref/opcjs/RefServer"
NODE_TESTS_DIR="$SCRIPT_DIR/node"
WEB_TESTS_DIR="$SCRIPT_DIR/web"

cleanup() {
    echo "[test:int] Cleaning up..."
    # The clients' vitest globalSetup already stops all RefServers on a normal
    # exit; this catches anything left behind by an interrupted/failed run.
    pkill -9 -f "uaNet[12]/RefServer/bin/.*/RefServer$" 2>/dev/null || true
    pkill -9 -f "RefServer\.dll" 2>/dev/null || true
    pkill -9 -f "opcjs/RefServer/dist/index\.js" 2>/dev/null || true
    rm -rf "$REPO_ROOT/tmp"
}
trap cleanup EXIT

echo "[test:int] Building opcjs-base / opcjs-client / opcjs-server (skipped by Nx if already up to date)..."
(cd "$REPO_ROOT" && npx nx run-many -t build -p opcjs-base,opcjs-client,opcjs-server) || exit 1

echo "[test:int] Building the .NET RefServers and RefClients..."
builds=()
for project in "${DOTNET_PROJECTS[@]}"; do
    (cd "$REPO_ROOT/ref/$project" && dotnet build) &
    builds+=($!)
done
for build in "${builds[@]}"; do
    wait "$build" || exit 1
done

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

# One after the other, as both start the opcjs RefServer on the same ports.
echo "[test:int] Running uaNet1 RefClient tests (UA-.NETStandard 1.5 client vs. opcjs RefServer)..."
(cd "$REPO_ROOT/ref/uaNet1/RefClient" && dotnet test --no-build)
uanet1_result=$?

echo "[test:int] Running uaNet2 RefClient tests (UA-.NETStandard 2.0 client vs. opcjs RefServer)..."
(cd "$REPO_ROOT/ref/uaNet2/RefClient" && dotnet test --no-build)
uanet2_result=$?

echo "[test:int] Exit codes: tst/node $node_result, tst/web $web_result, uaNet1 RefClient $uanet1_result, uaNet2 RefClient $uanet2_result"
[[ $node_result -eq 0 && $web_result -eq 0 && $uanet1_result -eq 0 && $uanet2_result -eq 0 ]]
exit $?
