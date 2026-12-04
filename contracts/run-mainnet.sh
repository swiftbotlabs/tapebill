#!/usr/bin/env bash
# TapeBill on X Layer MAINNET. Usage: run-mainnet.sh <env file with PROVIDER_KEY= and BUYER_KEY=, outside this repo, mode 600> <FEE_TO address>
# Keys are exported from the file in this process only (never on argv, never printed). Refuses any chain but 196.
# Step 1 TapeoutMainnet (free mint + tapeout, ~0.002 OKB), step 2 DeployMainnet (settler + terms + 0.2 USDC deposit + one settled voucher).
set -euo pipefail
cd "$(dirname "$0")"
RPC=${RPC:-https://rpc.xlayer.tech}
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
[[ "${2:-}" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FEE_TO address required"; exit 7; }
CID=$(cast chain-id --rpc-url "$RPC"); [ "$CID" = 196 ] || { echo "chain $CID is not X Layer mainnet 196"; exit 9; }
set -a; . "$1"; set +a
export FEE_TO="$2"
for k in PROVIDER_KEY BUYER_KEY; do a=$(cast wallet address --private-key "${!k}"); printf '%s %s OKB %s USDC-units %s\n' "$k" "$a" "$(cast balance "$a" --rpc-url "$RPC" --ether)" "$(cast call 0xB6CEceAB302E2E4948951eE7843FC24E92933061 'balanceOf(address)(uint256)' "$a" --rpc-url "$RPC")"; done
forge test >/dev/null && echo "tests ok"
if [ ! -f deployments/196-circuit.json ]; then
  forge script script/TapeoutMainnet.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "circuit id|ONCHAIN|Error|revert" || true
fi
export CIRCUITS=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuits'])")
export CIRCUIT_ID=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuitId'])")
export USAGE=150 DEPOSIT=200000 EXPECT_QUOTE=100000
forge script script/DeployMainnet.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "quote\(usage|provider paid|ONCHAIN|Error|revert" || true
cat deployments/196.json
