#!/usr/bin/env bash
# TapeBillSettlerV2 on X Layer MAINNET. Usage: run-mainnet-v2.sh <env file with PROVIDER_KEY=, outside this repo, mode 600> <FEE_TO>
# Keys are exported from the file in this process only (never on argv, never printed). Refuses any chain but 196 (RPC=<fork> for a
# rehearsal: then OUT_SUFFIX=-fork keeps the real deployment file clean). Cost ~2.1M gas at ~0.02 gwei = ~0.00004 OKB (< $0.01).
set -euo pipefail
cd "$(dirname "$0")"
RPC=${RPC:-https://rpc.xlayer.tech}
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
[[ "${2:-}" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FEE_TO address required"; exit 7; }
CID=$(cast chain-id --rpc-url "$RPC"); [ "$CID" = 196 ] || { echo "chain $CID is not X Layer mainnet 196"; exit 9; }
[ -f "deployments/196${OUT_SUFFIX:-}-v2.json" ] && { echo "deployments/196${OUT_SUFFIX:-}-v2.json exists: V2 already deployed, refusing a second deploy"; exit 10; }
set -a; . "$KF"; set +a
export FEE_TO="$2"
export CIRCUITS=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuits'])")
export CIRCUIT_ID=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuitId'])")
a=$(cast wallet address --private-key "$PROVIDER_KEY"); echo "provider $a OKB $(cast balance "$a" --rpc-url "$RPC" --ether)"
forge test >/dev/null && echo "tests ok"
forge script script/DeployMainnetV2.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "settler V2|ONCHAIN|Error|revert|error" || true
cat "deployments/196${OUT_SUFFIX:-}-v2.json"
