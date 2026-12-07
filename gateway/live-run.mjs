// MAINNET live run through the PUBLIC gateway (run by the provider; keys in-process from the env file, never printed):
//   buyer approves + deposits its USDC into TapeBillSettlerV2 (terms 0), makes N real calls to the live /api/gas through paidFetch
//   (each voucher signed for the on-chain price), then the provider settles the gateway's latest voucher in ONE tx.
//   Checks the chain afterwards (period usage = N, paid = quote(N)) and writes ../contracts/deployments/196-v2-live.json.
// Env: PROVIDER_KEY, BUYER_KEY, GATEWAY (default https://tapebill-api.swiftbotlab.workers.dev), RPC (default https://rpc.xlayer.tech),
//      SETTLER (default from ../contracts/deployments/196-v2.json), OUT (output file), MAX_CALLS (default 150)
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { paidFetch } from './buyer.mjs';
import { SETTLER_ABI, periodOf } from './lib.mjs';
import { settleLatest } from './settle.mjs';

const RPC = process.env.RPC || 'https://rpc.xlayer.tech';
const GW = (process.env.GATEWAY || 'https://tapebill-api.swiftbotlab.workers.dev').replace(/\/+$/, '');
const dep = JSON.parse(fs.readFileSync(process.env.DEPLOYMENT || new URL('../contracts/deployments/196-v2.json', import.meta.url)));
const SETTLER = getAddress(process.env.SETTLER || dep.settler);
const USDC = getAddress(dep.token);
const OUT = process.env.OUT || new URL('../contracts/deployments/196-v2-live.json', import.meta.url).pathname;
const MAX_CALLS = BigInt(process.env.MAX_CALLS || 150);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']);
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
if (chainId !== 196) throw new Error(`chain ${chainId} is not X Layer 196`);
const chain = { id: 196, name: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const buyer = privateKeyToAccount(process.env.BUYER_KEY);
const bw = createWalletClient({ account: buyer, chain, transport: http(RPC) });
const quote = (u) => pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'quote', args: [0n, BigInt(u)] });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const out = { chainId, settler: SETTLER, termsId: 0, gateway: GW, buyer: buyer.address, txs: {} };

// 1 deposit: as many calls as the buyer's USDC covers (up to MAX_CALLS)
const bal = await pub.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [buyer.address] });
const [have] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'accounts', args: [0n, buyer.address] });
let n = MAX_CALLS;
while (n > 0n && (await quote(n)) > bal + have) n -= 1n;
const need = await quote(n);
log(`buyer ${buyer.address} USDC ${bal} deposited ${have}; ${n} calls cost ${need}`);
if (need === 0n) throw new Error('the buyer cannot pay for any call beyond the free tier: fund it first');
if (need > have) {
  const amt = need - have;
  const allowance = await pub.readContract({ address: USDC, abi: ERC20, functionName: 'allowance', args: [buyer.address, SETTLER] });
  if (allowance < amt) {
    const h = await bw.writeContract({ address: USDC, abi: ERC20, functionName: 'approve', args: [SETTLER, amt] });
    out.txs.approve = h; if ((await pub.waitForTransactionReceipt({ hash: h })).status !== 'success') throw new Error('approve failed');
    log('approve', h);
  }
  const h = await bw.writeContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'deposit', args: [0n, amt] });
  out.txs.deposit = h; if ((await pub.waitForTransactionReceipt({ hash: h })).status !== 'success') throw new Error('deposit failed');
  log('deposit', amt.toString(), h);
}
// 2 N real calls through the public gateway
const period = periodOf();
let ch;
for (let a = 0; ; a++) {
  const r0 = await fetch(`${GW}/api/gas`, { headers: { 'x-tapebill-buyer': buyer.address } });
  if (r0.status === 402) { ch = await r0.json(); break; }
  if (a >= 6) throw new Error(`gateway answered ${r0.status}`);
  await new Promise((ok) => setTimeout(ok, 2000 * (a + 1)));
}
let usage = BigInt(ch.accepts[0].nextUsage) - 1n, made = 0;
log(`gateway has ${usage} calls on record for this buyer today`);
while (usage < n) {  // the gateway counts usage per buyer per UTC day; continue from wherever today's count stands
  let r, j;
  for (let a = 0; ; a++) {  // 503 = gateway's RPC busy, nothing counted: back off and retry (a fresh 402 round trip)
    try { r = await paidFetch(`${GW}/api/gas`, { account: buyer, rpc: RPC, maxPerCall: 5000n, chainId: 196, settler: SETTLER }); j = await r.json(); }
    catch (e) { if (a >= 6) throw e; log(`retry ${a + 1}: ${String(e.message).slice(0, 80)}`); await new Promise((ok) => setTimeout(ok, 2000 * (a + 1))); continue; }
    if ((r.status === 503 || r.status === 502) && a < 6) { log(`retry ${a + 1}: ${r.status} ${j.error}`); await new Promise((ok) => setTimeout(ok, 2000 * (a + 1))); continue; }
    break;
  }
  if (r.status !== 200) throw new Error(`call at usage ${usage + 1n}: ${r.status} ${JSON.stringify(j)}`);
  usage = BigInt(j.billing.usage); made++;
  if (made === 1 || usage % 25n === 0n || usage === n) log(`call ${usage}: 200, cumulative ${j.billing.cumulativeAmount}, gas ${j.data.gasPriceGwei} gwei`);
}
out.callsThisRun = made;
if (periodOf() !== period) throw new Error('UTC day rolled over during the run; run again');
// 3 provider settles the gateway's latest voucher (one tx)
const s = await settleLatest({ rpc: RPC, settler: SETTLER, termsId: 0, providerKey: process.env.PROVIDER_KEY, gateway: GW, buyer: buyer.address, period });
if (s.status !== 'success') throw new Error(`settle: ${JSON.stringify(s)}`);
out.txs.settle = s.hash; out.settleGasUsed = s.gasUsed.toString();
const [u, paid] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'periods', args: [0n, buyer.address, period] });
const want = await quote(u);
if (u !== BigInt(s.voucher.usage) || paid !== want) throw new Error(`chain shows ${u}/${paid}, expected ${s.voucher.usage}/${want}`);
Object.assign(out, { period, usage: u.toString(), paid: paid.toString(), voucher: s.voucher, at: new Date().toISOString() });
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
log(`LIVE RUN OK: ${u} calls through ${GW}, settled ${paid} micro-USDC in tx ${s.hash} (gas ${s.gasUsed}) -> ${OUT}`);
