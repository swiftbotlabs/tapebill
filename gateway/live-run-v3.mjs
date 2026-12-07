// MAINNET live run for TapeBillSettlerV3 through the PUBLIC gateway (run by the provider; keys in-process from the env file, never printed).
// Shows the three things V3 adds, each with its own transaction:
//   A  buyer 1, terms 0 (circuit 1, 1,143 gates): N0 paid calls, then a settle that runs the circuit and PINS the price of usage N0
//   B  buyer 2, terms 0: the same N0 paid calls, then a settle that reuses the pinned price (no circuit run): the cheap path
//   C  buyer 1, terms 2 (circuit 2, the lean 257-gate inference list) via /t/2/api/gas: N2 paid calls, then a settle
// Buyer keys only sign vouchers: the provider funds their deposits with depositFor() (they never need gas).
// Env: PROVIDER_KEY, BUYER_KEY, BUYER2_KEY, GATEWAY (default https://tapebill-api.swiftbotlab.workers.dev), RPC, N0 (default 120),
//      N2 (default 25), DEPLOYMENT (default ../contracts/deployments/196-v3.json), OUT (default ../contracts/deployments/196-v3-live.json)
import fs from 'node:fs';
import { createPublicClient, createWalletClient, http, parseAbi, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { paidFetch } from './buyer.mjs';
import { SETTLER_ABI, periodOf } from './lib.mjs';
import { settleLatest } from './settle.mjs';

const RPC = process.env.RPC || 'https://rpc.xlayer.tech';
const GW = (process.env.GATEWAY || 'https://tapebill-api.swiftbotlab.workers.dev').replace(/\/+$/, '');
const dep = JSON.parse(fs.readFileSync(process.env.DEPLOYMENT || new URL('../contracts/deployments/196-v3.json', import.meta.url)));
const SETTLER = getAddress(dep.settler);
const USDC = getAddress(dep.token);
const OUT = process.env.OUT || new URL('../contracts/deployments/196-v3-live.json', import.meta.url).pathname;
const N0 = BigInt(process.env.N0 || 120), N2 = BigInt(process.env.N2 || 25);
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)', 'function allowance(address,address) view returns (uint256)']);
const pub = createPublicClient({ transport: http(RPC) });
const chainId = await pub.getChainId();
if (chainId !== 196 && process.env.ALLOW_FORK !== '1') throw new Error(`chain ${chainId} is not X Layer 196`);
const chain = { id: chainId, name: 'X Layer', nativeCurrency: { name: 'OKB', symbol: 'OKB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const prov = privateKeyToAccount(process.env.PROVIDER_KEY);
const b1 = privateKeyToAccount(process.env.BUYER_KEY);
const b2 = privateKeyToAccount(process.env.BUYER2_KEY);
const pw = createWalletClient({ account: prov, chain, transport: http(RPC) });
const quote = (t, u) => pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'quote', args: [BigInt(t), BigInt(u)] });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const out = { chainId, settler: SETTLER, gateway: GW, provider: prov.address, buyers: [b1.address, b2.address], txs: {}, runs: {} };
// resume: a rerun on the same UTC day keeps the runs already settled (written after each settle) and continues with the rest
try { const prev = JSON.parse(fs.readFileSync(OUT)); if (prev.settler === SETTLER && Object.values(prev.runs || {}).every((r) => r.period === periodOf())) { out.txs = prev.txs || {}; out.runs = prev.runs || {}; } } catch {}
const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
async function send(label, req) {
  const h = await pw.writeContract(req);
  const rc = await pub.waitForTransactionReceipt({ hash: h });
  if (rc.status !== 'success') throw new Error(`${label} failed: ${h}`);
  out.txs[label] = h; log(label, h, `gas ${rc.gasUsed}`);
  return rc;
}

const plan = [
  { key: 'A', buyer: b1, terms: 0, n: N0, base: GW },
  { key: 'B', buyer: b2, terms: 0, n: N0, base: GW },
  { key: 'C', buyer: b1, terms: 2, n: N2, base: `${GW}/t/2` },
];
// 1 the provider funds each buyer's deposit for exactly what its calls will cost (depositFor; the buyers never need gas)
let total = 0n;
for (const p of plan) {
  if (out.runs[p.key]) { p.need = 0n; continue; }
  p.cost = await quote(p.terms, p.n);
  const [have] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'accounts', args: [BigInt(p.terms), p.buyer.address] });
  p.need = p.cost > have ? p.cost - have : 0n; total += p.need;
}
const bal = await pub.readContract({ address: USDC, abi: ERC20, functionName: 'balanceOf', args: [prov.address] });
log(`provider ${prov.address} USDC ${bal}; deposits needed ${total} (A ${plan[0].need}, B ${plan[1].need}, C ${plan[2].need})`);
if (total > bal) throw new Error(`provider holds ${bal} micro-USDC, needs ${total}: lower N0/N2 or fund it`);
if (total > 0n) {
  const allowance = await pub.readContract({ address: USDC, abi: ERC20, functionName: 'allowance', args: [prov.address, SETTLER] });
  if (allowance < total) await send('approve', { address: USDC, abi: ERC20, functionName: 'approve', args: [SETTLER, total] });
  for (const p of plan) if (p.need > 0n) await send(`depositFor${p.key}`, { address: SETTLER, abi: SETTLER_ABI, functionName: 'depositFor', args: [BigInt(p.terms), p.buyer.address, p.need] });
}
// 2 real paid calls through the public gateway, then one settle per run
const period = periodOf();
for (const p of plan) {
  if (out.runs[p.key]) { log(`run ${p.key}: already settled in ${out.runs[p.key].settleTx}, kept`); continue; }
  let ch;
  for (let a = 0; ; a++) {
    const r0 = await fetch(`${p.base}/api/gas`, { headers: { 'x-tapebill-buyer': p.buyer.address } });
    if (r0.status === 402) { ch = await r0.json(); break; }
    if (a >= 6) throw new Error(`gateway answered ${r0.status}`);
    await sleep(2000 * (a + 1));
  }
  const offer = ch.accepts[0];
  if (getAddress(offer.settler) !== SETTLER || BigInt(offer.termsId) !== BigInt(p.terms)) throw new Error(`run ${p.key}: gateway bills ${offer.settler} terms ${offer.termsId}`);
  let usage = BigInt(offer.nextUsage) - 1n, made = 0;
  log(`run ${p.key}: buyer ${p.buyer.address} terms ${p.terms}; gateway has ${usage} calls on record today; target ${p.n}`);
  while (usage < p.n) {
    let r, j;
    for (let a = 0; ; a++) {
      try { r = await paidFetch(`${p.base}/api/gas`, { account: p.buyer, rpc: RPC, maxPerCall: 20_000n, chainId, settler: SETTLER }); j = await r.json(); }
      catch (e) { if (a >= 6) throw e; log(`retry ${a + 1}: ${String(e.message).slice(0, 80)}`); await sleep(2000 * (a + 1)); continue; }
      if ((r.status === 503 || r.status === 502) && a < 6) { log(`retry ${a + 1}: ${r.status} ${j.error}`); await sleep(2000 * (a + 1)); continue; }
      break;
    }
    if (r.status !== 200) throw new Error(`run ${p.key} call at usage ${usage + 1n}: ${r.status} ${JSON.stringify(j)}`);
    usage = BigInt(j.billing.usage); made++;
    if (made === 1 || usage % 25n === 0n || usage === p.n) log(`run ${p.key} call ${usage}: 200, cumulative ${j.billing.cumulativeAmount}`);
  }
  if (periodOf() !== period) throw new Error('UTC day rolled over during the run; run again');
  const pinnedBefore = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'pinnedPlusOne', args: [BigInt(p.terms), p.n] });
  const s = await settleLatest({ rpc: RPC, settler: SETTLER, termsId: p.terms, providerKey: process.env.PROVIDER_KEY, gateway: p.base, buyer: p.buyer.address, period });
  if (s.skipped) throw new Error(`run ${p.key}: ${s.reason}`);
  if (s.status !== 'success') throw new Error(`run ${p.key} settle: ${JSON.stringify(s)}`);
  const [u, paid] = await pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'periods', args: [BigInt(p.terms), p.buyer.address, period] });
  const want = await quote(p.terms, u);
  if (u !== BigInt(s.voucher.usage) || paid !== want) throw new Error(`run ${p.key}: chain shows ${u}/${paid}, expected ${s.voucher.usage}/${want}`);
  out.runs[p.key] = { buyer: p.buyer.address, termsId: p.terms, period, usage: u.toString(), paid: paid.toString(), settleTx: s.hash,
    settleGasUsed: s.gasUsed.toString(), priceWasPinned: pinnedBefore !== 0n, callsThisRun: made };
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
  log(`run ${p.key}: settled ${u} calls, ${paid} micro-USDC, tx ${s.hash}, gas ${s.gasUsed}${pinnedBefore !== 0n ? ' (pinned price, no circuit run)' : ' (circuit run + pin)'}`);
}
out.at = new Date().toISOString();
fs.writeFileSync(OUT, JSON.stringify(out, null, 2) + '\n');
const g = (k) => out.runs[k].settleGasUsed;
log(`LIVE RUN V3 OK: A ${g('A')} gas (eval + pin), B ${g('B')} gas (pinned), C ${g('C')} gas (circuit 2) -> ${OUT}`);
