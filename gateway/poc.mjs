#!/usr/bin/env node
// One-command proof for a sceptic. No funds, no account, a fresh throwaway key:
//   1  call the live paid endpoint with no payment            -> 402 + terms id, settler, quote
//   2  recompute the price yourself from X Layer (eth_call)   -> must equal the gateway's quote
//   3  sign a voucher for the RIGHT price                     -> 200, served (the first 100 calls of a day are free under these terms)
//   4  sign a voucher for a WRONG price                       -> refused (PRICE_MISMATCH)
//   5  a voucher signed by another key / replayed             -> refused (BAD_SIGNATURE / WRONG_USAGE)
//   6  dry-run a PAID usage (150 calls = 0.1 USDC)            -> signature ok, price ok, refused only because this key has no deposit
//   7  the buyer client refuses a gateway that lies about the price, before signing anything
// Usage: node poc.mjs [gateway URL] [rpc URL]      (npm run poc)
import http from 'node:http';
import { createPublicClient, http as transport, getAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { SETTLER_ABI, VOUCHER_TYPES, SCHEME, MIN_DEADLINE_S, encodeVoucher } from './lib.mjs';
import { paidFetch } from './buyer.mjs';
import { chainClient } from './core.mjs';

const GW = (process.argv[2] || process.env.GATEWAY || 'https://tapebill-api.swiftbotlab.workers.dev').replace(/\/+$/, '');
const RPC = process.argv[3] || process.env.RPC || 'https://rpc.xlayer.tech,https://xlayer.drpc.org';
const PATH = '/api/gas';
let failed = 0;
const ok = (cond, label, extra = '') => { console.log(`${cond ? 'PASS' : 'FAIL'}  ${label}${extra ? '  ' + extra : ''}`); if (!cond) failed++; return cond; };
const usdc = (x) => `${(Number(x) / 1e6).toFixed(6)} USDC`;
// A 503 from the gateway means its chain RPC was busy and nothing was counted: retry the same request with backoff.
async function fetchRetry(url, init) {
  for (let i = 0; ; i++) {
    const r = await fetch(url, init);
    if ((r.status !== 503 && r.status !== 502) || i >= 5) return r;
    await new Promise((ok) => setTimeout(ok, 1500 * (i + 1)));
  }
}

const me = privateKeyToAccount(generatePrivateKey());
const stranger = privateKeyToAccount(generatePrivateKey());
console.log(`gateway ${GW}${PATH}\nchain   ${RPC}\nbuyer   ${me.address} (fresh throwaway key, holds nothing)\n`);

// 1
const r1 = await fetchRetry(GW + PATH, { headers: { 'x-tapebill-buyer': me.address } });
const b1 = await r1.json();
const t = (b1.accepts || []).find((a) => a.scheme === SCHEME) || {};
ok(r1.status === 402 && t.settler, '1 unpaid call is refused with 402 Payment Required', `settler ${t.settler} terms ${t.termsId} next usage ${t.nextUsage} quote ${t.cumulativeQuote}`);
if (!t.settler) process.exit(1);

// 2
const pub = chainClient(RPC);
const chainId = await pub.getChainId();
const S = getAddress(t.settler), T = BigInt(t.termsId);
const quote = (u) => pub.readContract({ address: S, abi: SETTLER_ABI, functionName: 'quote', args: [T, BigInt(u)] });
const terms = await pub.readContract({ address: S, abi: SETTLER_ABI, functionName: 'terms', args: [T] });
ok(chainId === t.chainId, '2a the RPC and the gateway name the same chain', `chain id ${chainId}`);
const q1 = await quote(t.nextUsage);
ok(q1.toString() === String(t.cumulativeQuote), '2b the gateway quote equals settler.quote() read straight from the chain', `quote(${t.nextUsage}) = ${q1}`);
console.log(`      price circuit: TapeOut circuits ${terms[1]} id ${terms[2]}, ${terms[5]}-bit output x unit ${terms[4]}`);

const dom = { ...t.domain, chainId: t.chainId };
const deadline = BigInt(Math.floor(Date.now() / 1000) + MIN_DEADLINE_S + 3600);
const sign = (acct, usage, amount, period = t.period) => acct.signTypedData({ domain: dom, types: VOUCHER_TYPES, primaryType: 'Voucher',
  message: { termsId: T, buyer: me.address, period, usage: BigInt(usage), amount: BigInt(amount), deadline } });
const voucher = async (acct, usage, amount) => encodeVoucher({ termsId: T.toString(), buyer: me.address, period: t.period,
  usage: String(usage), amount: String(amount), deadline: deadline.toString(), signature: await sign(acct, usage, amount) });
const call = async (v) => { const r = await fetchRetry(GW + PATH, { headers: { 'x-tapebill-voucher': v } }); return [r.status, await r.json()]; };

// 3
const n = BigInt(t.nextUsage);
const right = await voucher(me, n, q1);
const [s3, b3] = await call(right);
ok(s3 === 200 && b3.data, `3 a voucher for the right price (usage ${n}, amount ${q1}) is accepted and served`, s3 === 200 ? `gas price ${b3.data.gasPriceGwei} gwei, settle now ${b3.data.cost?.tapebillSettle?.usd ?? '?'} USD` : JSON.stringify(b3));

// 4
const q2 = await quote(n + 1n);
const [s4, b4] = await call(await voucher(me, n + 1n, q2 + 1n));
ok(s4 === 402 && b4.error === 'PRICE_MISMATCH', `4 a voucher for a wrong price (amount ${q2 + 1n}, chain says ${q2}) is refused`, `${s4} ${b4.error}`);

// 5
const forged = encodeVoucher({ termsId: T.toString(), buyer: me.address, period: t.period, usage: String(n + 1n), amount: String(q2), deadline: deadline.toString(), signature: await sign(stranger, n + 1n, q2) });
const [s5, b5] = await call(forged);
ok(s5 === 401 && b5.error === 'BAD_SIGNATURE', '5a a voucher signed by another key is refused', `${s5} ${b5.error}`);
const [s5b, b5b] = await call(right);
ok(s5b === 409 && b5b.error === 'WRONG_USAGE', '5b replaying the accepted voucher is refused', `${s5b} ${b5b.error}`);

// 6
const paidUsage = 150n, q150 = await quote(paidUsage);
const r6 = await fetchRetry(`${GW}/api/check?voucher=${await voucher(me, paidUsage, q150)}`);
const b6 = await r6.json();
ok(b6.signatureOk === true && b6.priceOk === true && b6.depositCovers === false && b6.error === 'DEPOSIT_TOO_SMALL',
  `6a dry run, usage ${paidUsage} = ${usdc(q150)}: signature ok, price ok, refused only for no deposit`, `${b6.error}`);
const r6b = await fetchRetry(`${GW}/api/check?voucher=${await voucher(me, paidUsage, q150 - 1n)}`);
const b6b = await r6b.json();
ok(b6b.priceOk === false && b6b.error === 'PRICE_MISMATCH', '6b the same voucher 1 base unit cheaper is a price mismatch', `${b6b.error}`);

// 7
const liar = http.createServer(async (req, res) => {
  const lie = { ...b1, accepts: [{ ...t, cumulativeQuote: String(BigInt(t.cumulativeQuote) + 999n) }] };
  res.writeHead(402, { 'content-type': 'application/json' }); res.end(JSON.stringify(lie));
}).listen(0, '127.0.0.1');
await new Promise((r) => liar.once('listening', r));
try {
  await paidFetch(`http://127.0.0.1:${liar.address().port}${PATH}`, { account: me, rpc: RPC, maxPerCall: 10_000n });
  ok(false, '7 the buyer client refuses a gateway that inflates the quote');
} catch (e) { ok(/refused/.test(e.message), '7 the buyer client refuses a gateway that inflates the quote, before signing', e.message.slice(0, 90)); }
liar.close();

console.log(failed ? `\n${failed} check(s) FAILED` : '\nALL CHECKS PASSED: the live gateway prices every call from the on-chain circuit and accepts only vouchers signed for exactly that price.');
process.exit(failed ? 1 : 0);
