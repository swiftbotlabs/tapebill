// End-to-end on a LOCAL anvil only: buyer makes 3 paid calls through the gateway, a lying quote is refused, a replayed voucher
// is refused, then the provider settles once and the chain shows paid = quote(3). Exit 1 on any mismatch.
import { createPublicClient, http as transport, getAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import fs from 'node:fs';
import { paidFetch } from './buyer.mjs';
import { SETTLER_ABI, periodOf, encodeVoucher } from './lib.mjs';
const RPC = process.env.RPC, URL_ = process.env.GW, SETTLER = getAddress(process.env.SETTLER);
const account = privateKeyToAccount(process.env.BUYER_KEY);
const pub = createPublicClient({ transport: transport(RPC) });
const fail = (m) => { console.log('FAIL', m); process.exit(1); };
const q = (u) => pub.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'quote', args: [0n, BigInt(u)] });
const N = 103; // the demo terms: first 100 calls a day are free, then 0.002 tUSD each
for (let i = 1; i <= N; i++) {
  const r = await paidFetch(URL_ + '/api/data', { account, rpc: RPC, maxPerCall: 5000 });
  const j = await r.json();
  if (r.status !== 200 || String(j.billing.usage) !== String(i)) fail(`call ${i}: ${r.status} ${JSON.stringify(j)}`);
  if (i <= 1 || i >= 100) console.log(`call ${i}: 200, cumulative quote ${j.billing.cumulativeQuote}`);
}
// Replay the stored voucher (usage N) -> must be refused (usage must be N+1).
const st = JSON.parse(fs.readFileSync(process.env.STORE, 'utf8'));
const v = Object.values(st)[0];
const rr = await fetch(URL_ + '/api/data', { headers: { 'x-tapebill-voucher': encodeVoucher(v) } });
if (rr.status !== 409) fail(`replay not refused: ${rr.status}`); else console.log('replay: 409 refused');
// A gateway that lies about the price -> buyer refuses before signing.
const liar = (await import('node:http')).createServer((req, res) => { res.writeHead(402, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ scheme: 'tapebill-v1', chainId: 31337, settler: SETTLER, termsId: '0', period: periodOf(), nextUsage: '1', cumulativeQuote: '999999', domain: {} })); }).listen(18599);
try { await paidFetch('http://127.0.0.1:18599/api/data', { account, rpc: RPC, maxPerCall: 5000 }); fail('lying quote accepted'); }
catch (e) { if (!/refused/.test(e.message)) fail(e.message); console.log('lying gateway:', e.message); }
liar.close();
const want = await q(N); console.log(`quote(${N}) on chain = ${want}`); if (want !== 6000n) fail('expected 6000 (3 paid calls x 2000)');
