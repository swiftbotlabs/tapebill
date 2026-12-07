// Provider: settle a buyer's latest accepted voucher, fetched from the gateway (GET /api/voucher), in ONE tx for the whole period.
// Re-checks on chain before sending: signed amount == quote(usage) and usage > already settled. The provider key stays in-process.
// Usage: RPC=.. SETTLER=.. TERMS_ID=0 PROVIDER_KEY=.. node settle.mjs <gateway base URL> <buyer> [period]
import { createPublicClient, createWalletClient, http, parseSignature, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { SETTLER_ABI, periodOf } from './lib.mjs';

export async function settleLatest({ rpc, settler, termsId, providerKey, gateway, buyer, period = periodOf() }) {
  const pub = createPublicClient({ transport: http(rpc) });
  const id = await pub.getChainId();
  const chain = { id, name: `chain-${id}`, nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [rpc] } } };
  const wallet = createWalletClient({ account: privateKeyToAccount(providerKey), chain, transport: http(rpc) });
  const r = await fetch(`${gateway.replace(/\/+$/, '')}/api/voucher?buyer=${getAddress(buyer)}&period=${period}`);
  if (r.status !== 200) throw new Error(`gateway has no voucher: ${r.status} ${await r.text()}`);
  const { voucher: v } = await r.json();
  const S = getAddress(settler), T = BigInt(termsId);
  const [settledUsage] = await pub.readContract({ address: S, abi: SETTLER_ABI, functionName: 'periods', args: [T, getAddress(v.buyer), Number(v.period)] });
  if (settledUsage >= BigInt(v.usage)) return { skipped: true, reason: `already settled up to ${settledUsage}`, voucher: v };
  const q = await pub.readContract({ address: S, abi: SETTLER_ABI, functionName: 'quote', args: [T, BigInt(v.usage)] });
  if (q !== BigInt(v.amount)) throw new Error(`voucher amount ${v.amount} != quote ${q}`);
  const s = parseSignature(v.signature);
  const hash = await wallet.writeContract({ address: S, abi: SETTLER_ABI, functionName: 'settle',
    args: [T, getAddress(v.buyer), Number(v.period), BigInt(v.usage), BigInt(v.amount), BigInt(v.deadline), Number(s.v ?? 27n + BigInt(s.yParity)), s.r, s.s] });
  const rc = await pub.waitForTransactionReceipt({ hash });
  return { hash, status: rc.status, gasUsed: rc.gasUsed, voucher: v };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [gateway, buyer, period] = process.argv.slice(2);
  const out = await settleLatest({ rpc: process.env.RPC, settler: process.env.SETTLER, termsId: process.env.TERMS_ID || '0',
    providerKey: process.env.PROVIDER_KEY, gateway, buyer, period: period ? Number(period) : undefined });
  console.log(JSON.stringify(out, (_, x) => (typeof x === 'bigint' ? x.toString() : x)));
}
