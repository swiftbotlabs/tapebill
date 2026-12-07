#!/usr/bin/env bash
# Circuit 2 tapeout + TapeBillSettlerV3 on X Layer MAINNET. Usage: run-mainnet-v3.sh <env file with PROVIDER_KEY=, outside the repo, mode 600> <FEE_TO>
# Step 1 (skipped if deployments/196${OUT_SUFFIX}-circuit2.json exists): free-mint the missing NAND + tapeout of circuit/inference-api-v1 (257 gates)
#   on the ICAT-Flame Chip; fees: mint protocol fee (0.00066 OKB on 1 Dec) + TAPEOUT_FEE (0.0013 OKB) + ~1.1M gas; the script stops if either fee rose.
# Step 2 (refuses if deployments/196${OUT_SUFFIX}-v3.json exists): deploy V3 + register terms 0, 1 (circuit 1) and 2 (circuit 2), ~1.9M gas.
# Keys are exported from the file in this process only (never on argv, never printed). Refuses any chain but 196 (RPC=<fork> + OUT_SUFFIX=-fork to rehearse).
set -euo pipefail
cd "$(dirname "$0")"
RPC=${RPC:-https://rpc.xlayer.tech}
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
[[ "${2:-}" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "FEE_TO address required"; exit 7; }
CID=$(cast chain-id --rpc-url "$RPC"); [ "$CID" = 196 ] || { echo "chain $CID is not X Layer mainnet 196"; exit 9; }
S=${OUT_SUFFIX:-}
[ -f "deployments/196$S-v3.json" ] && { echo "deployments/196$S-v3.json exists: V3 already deployed, refusing a second deploy"; exit 10; }
set -a; . "$KF"; set +a
export FEE_TO="$2"
a=$(cast wallet address --private-key "$PROVIDER_KEY"); echo "provider $a OKB $(cast balance "$a" --rpc-url "$RPC" --ether)"
forge test >/dev/null && echo "tests ok"
if [ ! -f "deployments/196$S-circuit2.json" ]; then
  forge script script/TapeoutCircuit2.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "circuit 2 id|ONCHAIN|Error|revert|error" || true
  [ -f "deployments/196$S-circuit2.json" ] || { echo "circuit 2 tapeout did not complete"; exit 11; }
fi
cat "deployments/196$S-circuit2.json"; echo
export CIRCUITS=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuits'])")
export CIRCUIT_ID=$(python3 -c "import json;print(json.load(open('deployments/196-circuit.json'))['circuitId'])")
export CIRCUIT2_ID=$(python3 -c "import json;print(json.load(open('deployments/196$S-circuit2.json'))['circuitId'])")
forge script script/DeployMainnetV3.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "settler V3|ONCHAIN|Error|revert|error" || true
cat "deployments/196$S-v3.json"
