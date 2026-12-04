// Provider: settle the latest voucher of every buyer for finished periods (or all with --all). Run by the provider; tested on local anvil.
// Env: RPC, SETTLER, TERMS_ID, STORE, PROVIDER_KEY (in-process only).
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http as transport, parseSignature, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SETTLER_ABI, periodOf } from './lib.mjs';

const RPC = process.env.RPC; const SETTLER = getAddress(process.env.SETTLER); const TERMS_ID = BigInt(process.env.TERMS_ID || '0');
const store = JSON.parse(fs.readFileSync(process.env.STORE || './vouchers.json', 'utf8'));
const account = privateKeyToAccount(process.env.PROVIDER_KEY);
const pub = createPublicClient({ transport: transport(RPC) });
const chain = { id: await pub.getChainId(), name: 'x', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const wallet = createWalletClient({ account, chain, transport: transport(RPC) });
const all = process.argv.includes('--all');
for (const v of Object.values(store)) {
  if (!all && v.period >= periodOf()) continue;
  const [settledUsage] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'periods', args: [TERMS_ID, v.buyer, v.period] });
  if (settledUsage >= BigInt(v.usage)) continue;
  const s = parseSignature(v.signature);
  const hash = await wallet.writeContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'settle',
    args: [TERMS_ID, v.buyer, v.period, BigInt(v.usage), BigInt(v.deadline), Number(s.v ?? 27n + BigInt(s.yParity)), s.r, s.s] });
  const r = await pub.waitForTransactionReceipt({ hash });
  console.log(`settled ${v.buyer} period ${v.period} usage ${v.usage}: ${r.status} ${hash}`);
}
