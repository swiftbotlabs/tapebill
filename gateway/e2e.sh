#!/usr/bin/env bash
# Local anvil only. Deploys V2 locally, runs the gateway (same core as the Worker), the buyer e2e + settle, then the one-command PoC
# against the local gateway. Ports 18561/18562.
set -euo pipefail
cd "$(dirname "$0")"; C=../contracts; RPC=http://127.0.0.1:18561
PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80; BK=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d  # anvil defaults
anvil --port 18561 --silent & A=$!; trap 'kill $A ${G:-} 2>/dev/null' EXIT; sleep 2
(cd $C && PROVIDER_KEY=$PK BUYER_KEY=$BK forge script script/DeployLocalV2.s.sol --rpc-url $RPC --broadcast >/dev/null)
S=$(node -p "require('$C/deployments/31337-v2.json').settler")
export RPC SETTLER=$S TERMS_ID=0 CHAIN_ID=31337 OKB_USD=50
PORT=18562 node server.mjs & G=$!; sleep 1.5
GW=http://127.0.0.1:18562 BUYER_KEY=$BK PROVIDER_KEY=$PK node e2e.mjs
node poc.mjs http://127.0.0.1:18562 $RPC
