#!/usr/bin/env bash
# Live run on X Layer MAINNET through the public gateway: buyer deposit + N calls + one provider settle (gateway/live-run.mjs).
# Usage: run-live-v2.sh <env file with PROVIDER_KEY= and BUYER_KEY=, outside the repo, mode 600>. Keys stay in this process.
set -euo pipefail
cd "$(dirname "$0")"
KF=$(readlink -f "$1"); REPO=$(cd .. && pwd -P)
[ -f "$KF" ] && [ ! -L "$1" ] || { echo "key file missing or a symlink"; exit 8; }
case "$KF" in "$REPO"/*) echo "key file must live outside the repo"; exit 8;; esac
[ "$(stat -c %a "$KF")" = 600 ] || { echo "key file must be mode 600"; exit 8; }
[ -f deployments/196-v2.json ] || { echo "deploy V2 first (run-mainnet-v2.sh)"; exit 4; }
set -a; . "$KF"; set +a
cd ../gateway && node live-run.mjs
