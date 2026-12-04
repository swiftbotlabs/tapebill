#!/usr/bin/env bash
# TapeBill testnet run. Usage: run-testnet.sh <env file with PROVIDER_KEY= and BUYER_KEY=, outside this repo, mode 600>
# Keys are exported from the file in this process only (never on argv, never printed). Refuses any chain but X Layer testnet 1952.
set -euo pipefail
cd "$(dirname "$0")"
RPC=${RPC:-https://testrpc.xlayer.tech}
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
CID=$(cast chain-id --rpc-url "$RPC"); [ "$CID" = 1952 ] || { echo "chain $CID is not X Layer testnet 1952"; exit 9; }
set -a; . "$1"; set +a
for k in PROVIDER_KEY BUYER_KEY; do printf '%s ' "$k"; cast balance "$(cast wallet address --private-key "${!k}")" --rpc-url "$RPC" --ether; done
forge test >/dev/null && echo "tests ok"
forge script script/DeployTestnet.s.sol --rpc-url "$RPC" --broadcast --slow 2>&1 | grep -E "quote\(usage|provider paid|ONCHAIN|Error|revert" || true
cat deployments/1952.json
