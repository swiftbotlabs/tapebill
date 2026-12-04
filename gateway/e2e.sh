#!/usr/bin/env bash
# Local anvil only. Deploys with the testnet script, runs the gateway, the buyer e2e, then settles and checks the chain.
set -euo pipefail
cd "$(dirname "$0")"; C=../contracts; RPC=http://127.0.0.1:18561
PK=0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80; BK=0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d  # anvil defaults
anvil --port 18561 --silent & A=$!; trap 'kill $A ${G:-} 2>/dev/null' EXIT; sleep 2
(cd $C && PROVIDER_KEY=$PK BUYER_KEY=$BK forge script script/DeployTestnet.s.sol --rpc-url $RPC --broadcast >/dev/null)
S=$(node -p "require('$C/deployments/31337.json').settler"); BUYER=$(node -p "require('$C/deployments/31337.json').buyer")
export STORE=$(mktemp -d)/v.json RPC SETTLER=$S TERMS_ID=0
PORT=18562 node server.mjs & G=$!; sleep 1.5
GW=http://127.0.0.1:18562 BUYER_KEY=$BK node e2e.mjs
P=$(node -p "Object.values(require('$STORE'))[0].period")
PROVIDER_KEY=$PK node settle.mjs --all
R=$(cast call $S "periods(uint256,address,uint32)(uint256,uint256)" 0 $BUYER $P --rpc-url $RPC | tr "\n" " "); echo "on-chain period: $R"
[ "$R" = "103 6000 " ] && echo "E2E GREEN: settled usage 103, paid 6000" || { echo "E2E RED"; exit 1; }
