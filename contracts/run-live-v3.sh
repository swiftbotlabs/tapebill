#!/usr/bin/env bash
# V3 live run on X Layer MAINNET through the public gateway (gateway/live-run-v3.mjs): provider funds the buyers' deposits (depositFor), 3 runs of
# paid calls, 3 settles (eval + pin, pinned, circuit 2). Usage: run-live-v3.sh <env file with PROVIDER_KEY=, BUYER_KEY=, BUYER2_KEY=; outside the repo, mode 600>
set -euo pipefail
cd "$(dirname "$0")"
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
[ -f "deployments/196${OUT_SUFFIX:-}-v3.json" ] || { echo "deploy V3 first (run-mainnet-v3.sh)"; exit 4; }
set -a; . "$KF"; set +a
[ -n "${BUYER2_KEY:-}" ] || { echo "BUYER2_KEY missing in the key file"; exit 5; }
cd ../gateway && node live-run-v3.mjs
