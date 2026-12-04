// TapeBill HTTP 402 gateway: pay-per-call where the price is a public on-chain circuit.
// No voucher -> 402 with the terms and the on-chain quote for the next call. With a voucher (EIP-712, cumulative usage for today)
// -> checks signature, usage = served + 1, deadline, and that the buyer's on-chain deposit covers quote(usage) - paid; then serves.
// The provider settles the latest voucher per buyer with settle.mjs (one tx covers every call in the period).
// Env: RPC, SETTLER, TERMS_ID, PORT (default 8402), STORE (default ./vouchers.json). Holds NO keys.
import http from 'node:http';
import fs from 'node:fs';
import { createPublicClient, http as transport, verifyTypedData, getAddress, isAddress } from 'viem';
import { SETTLER_ABI, VOUCHER_TYPES, domain, periodOf, decodeVoucher, MAX_USAGE } from './lib.mjs';

const RPC = process.env.RPC || 'http://127.0.0.1:8545';
const SETTLER = getAddress(process.env.SETTLER);
const TERMS_ID = BigInt(process.env.TERMS_ID || '0');
const STORE = process.env.STORE || './vouchers.json';
const client = createPublicClient({ transport: transport(RPC) });
const chainId = await client.getChainId();
const store = fs.existsSync(STORE) ? JSON.parse(fs.readFileSync(STORE, 'utf8')) : {}; // `${buyer}:${period}` -> latest voucher
const save = () => { fs.writeFileSync(STORE + '.tmp', JSON.stringify(store, null, 1)); fs.renameSync(STORE + '.tmp', STORE); };
const served = (buyer, period) => BigInt(store[`${buyer}:${period}`]?.usage ?? 0);
const quote = (u) => client.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'quote', args: [TERMS_ID, u] });

// The paid resource. A small market-data snapshot (the demo terms price "market data" calls).
const resource = () => ({ asOf: new Date().toISOString(), pair: 'OKB/USDT', note: 'demo market data served behind TapeBill' });

const send = (res, code, obj) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(obj, (_, v) => (typeof v === 'bigint' ? v.toString() : v))); };
const locks = new Set();

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  if (req.method !== 'GET') return send(res, 405, { error: 'GET only' });
  if (url.pathname === '/health') return send(res, 200, { ok: true, chainId, settler: SETTLER, termsId: TERMS_ID });
  if (url.pathname !== '/api/data') return send(res, 404, { error: 'not found' });
  const period = periodOf();
  const vh = req.headers['x-tapebill-voucher'];
  if (!vh) {
    const b = req.headers['x-tapebill-buyer'];
    const buyer = isAddress(String(b || '')) ? getAddress(b) : null;
    const next = buyer ? served(buyer, period) + 1n : 1n;
    const [now, prev] = await Promise.all([quote(next), quote(next - 1n)]);
    return send(res, 402, {
      scheme: 'tapebill-v1', chainId, settler: SETTLER, termsId: TERMS_ID, period, nextUsage: next,
      cumulativeQuote: now, thisCallCosts: now - prev, domain: domain(chainId, SETTLER), types: VOUCHER_TYPES,
      howTo: 'Sign Voucher{termsId,buyer,period,usage=nextUsage,deadline>=now+2d} and resend with header x-tapebill-voucher (base64url JSON incl. signature).',
    });
  }
  let v;
  try { v = decodeVoucher(String(vh)); } catch (e) { return send(res, 400, { error: String(e.message) }); }
  if (!isAddress(v.buyer)) return send(res, 400, { error: 'bad buyer' });
  const buyer = getAddress(v.buyer);
  const key = `${buyer}:${period}`;
  if (locks.has(key)) return send(res, 409, { error: 'one call at a time per buyer' });
  locks.add(key);
  try {
    const usage = BigInt(v.usage); const deadline = BigInt(v.deadline);
    if (Number(v.period) !== period) return send(res, 400, { error: `period must be ${period}` });
    if (usage !== served(buyer, period) + 1n) return send(res, 409, { error: `usage must be ${served(buyer, period) + 1n}` });
    if (usage > BigInt(MAX_USAGE)) return send(res, 429, { error: 'daily usage limit of the price circuit reached' });
    if (deadline < BigInt(Math.floor(Date.now() / 1000) + 2 * 86400)) return send(res, 400, { error: 'deadline must be at least 2 days out' });
    const message = { termsId: TERMS_ID, buyer, period, usage, deadline };
    const ok = await verifyTypedData({ address: buyer, domain: domain(chainId, SETTLER), types: VOUCHER_TYPES, primaryType: 'Voucher', message, signature: v.signature });
    if (!ok) return send(res, 401, { error: 'bad signature' });
    const [cum, acct, per] = await Promise.all([
      quote(usage),
      client.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'accounts', args: [TERMS_ID, buyer] }),
      client.readContract({ address: SETTLER, abi: SETTLER_ABI, functionName: 'periods', args: [TERMS_ID, buyer, period] }),
    ]);
    const due = cum - per[1]; const available = acct[0] + acct[1];
    if (due > available) return send(res, 402, { error: 'deposit too small', due, available });
    store[key] = { buyer, period, usage: usage.toString(), deadline: deadline.toString(), signature: v.signature, cumulativeQuote: cum.toString() };
    save();
    return send(res, 200, { data: resource(), billing: { usage, cumulativeQuote: cum, unsettled: due } });
  } finally { locks.delete(key); }
}

http.createServer((req, res) => handle(req, res).catch((e) => send(res, 500, { error: 'internal', detail: String(e.shortMessage || e.message).slice(0, 200) })))
  .listen(Number(process.env.PORT || 8402), '127.0.0.1', () => console.log(`tapebill gateway on :${process.env.PORT || 8402}, chain ${chainId}, terms ${TERMS_ID}`));
