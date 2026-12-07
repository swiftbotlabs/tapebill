#!/usr/bin/env bash
# Deploy the public gateway Worker (tapebill-api.<account>.workers.dev). Reads the V3 settler address from the mainnet deployment file,
# refuses unless the address has code on X Layer and quote(0,150) answers. Needs CLOUDFLARE_API_TOKEN in the environment.
set -euo pipefail
cd "$(dirname "$0")"
D=../contracts/deployments/196-v3.json
[ -f "$D" ] || { echo "missing $D (run contracts/run-mainnet-v3.sh first)"; exit 4; }
S=$(node -p "require('$D').settler")
[[ "$S" =~ ^0x[0-9a-fA-F]{40}$ ]] || { echo "bad settler $S"; exit 5; }
[ "$(cast code "$S" --rpc-url https://rpc.xlayer.tech | wc -c)" -gt 10 ] || { echo "no code at $S on X Layer"; exit 6; }
Q=$(cast call "$S" 'quote(uint256,uint256)(uint256)' 0 150 --rpc-url https://rpc.xlayer.tech | awk '{print $1}')
[ "$Q" = 100000 ] || { echo "quote(0,150) = $Q, expected 100000"; exit 7; }
Q2=$(cast call "$S" 'quote(uint256,uint256)(uint256)' 2 30 --rpc-url https://rpc.xlayer.tech | awk '{print $1}')
[ "$Q2" = 100000 ] || { echo "quote(2,30) = $Q2, expected 100000 (terms 2 = circuit 2)"; exit 7; }
[ -d ../gateway/node_modules/viem ] || (cd ../gateway && npm ci --no-audit --no-fund)
npx -y wrangler@4 deploy --var "SETTLER:$S"
