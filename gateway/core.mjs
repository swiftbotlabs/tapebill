// TapeBill HTTP 402 gateway core, shared by the Node server (server.mjs, local tests) and the Cloudflare Worker (worker/index.mjs).
// Web-standard Request -> Response. Holds NO keys: it only reads the chain (quote, deposits, settled periods) and checks signatures.
//
//   GET <paid path>  no voucher   -> 402 + the terms id, settler, EIP-712 domain and the ON-CHAIN quote for this buyer's next call
//                    + voucher    -> signature, period, deadline, usage = served + 1, signed amount == quote(usage) on chain,
//                                    deposit covers what is not yet settled -> 200 + the resource; otherwise a 4xx that says why
//   GET /api/check?voucher=...    -> the same checks as a dry run for ANY usage (nothing served, nothing stored)
//   GET /api/voucher?buyer=0x..   -> the buyer's latest accepted voucher for a period (the provider settles it; harmless to show:
//                                    only the provider can settle, and only for the signed amount)
import { createPublicClient, http, fallback, verifyTypedData, getAddress, isAddress } from 'viem';
import { SETTLER_ABI, VOUCHER_TYPES, SCHEME, domain, periodOf, decodeVoucher, MAX_USAGE, MIN_DEADLINE_S, toJSON } from './lib.mjs';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': 'x-tapebill-voucher, x-tapebill-buyer, content-type',
  'access-control-expose-headers': 'x-tapebill-scheme',
};
const json = (code, obj, extra = {}) => new Response(toJSON(obj), { status: code, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-tapebill-scheme': SCHEME, ...CORS, ...extra } });

/** Read-only chain client over one or more RPC URLs (array or comma-separated): JSON-RPC batching, per-URL retries with backoff,
 *  then the next URL. Public X Layer RPCs throttle bursts from shared egress IPs; one flaky endpoint must not fail a paid call. */
export function chainClient(rpc) {
  const urls = (Array.isArray(rpc) ? rpc : String(rpc).split(',')).map((u) => u.trim()).filter(Boolean);
  if (!urls.length) throw new Error('no RPC URL');
  const t = (u) => http(u, { timeout: 8_000, retryCount: 2, retryDelay: 250, batch: { wait: 0 } });
  return createPublicClient({ transport: urls.length === 1 ? t(urls[0]) : fallback(urls.map(t), { retryCount: 1, retryDelay: 300 }) });
}

/** An upstream (RPC) failure: the call is not refused, it should be retried. */
class Upstream extends Error {}

/**
 * @param {object} o
 * @param {string} o.rpc            read-only JSON-RPC URL
 * @param {string} o.settler        TapeBillSettlerV2 address
 * @param {bigint} o.termsId
 * @param {number} o.chainId        expected chain id (checked against the RPC once)
 * @param {object} o.store          { served(key) -> bigint, commit(key, usage, voucher) -> bool (compare-and-set usage-1 -> usage), latest(key) -> voucher|null }
 * @param {Record<string, () => Promise<object>>} o.resources   paid paths -> producer of the response body
 * @param {object} [o.about]        extra fields for GET /
 * @param {() => number} [o.now]    ms clock (tests)
 */
export function createGateway(o) {
  const client = o.client || chainClient(o.rpc);
  const settler = getAddress(o.settler);
  const termsId = BigInt(o.termsId);
  const now = o.now || (() => Date.now());
  const dom = domain(o.chainId, settler);
  let chainChecked = false;
  const read = async (functionName, args) => {
    try { return await client.readContract({ address: settler, abi: SETTLER_ABI, functionName, args }); }
    catch (e) { throw new Upstream(String(e.shortMessage || e.message || e).slice(0, 160)); }
  };
  // Terms and circuits are immutable, so quote(termsId, usage) never changes: cache it (bounded) and read it once per usage.
  const qcache = new Map();
  const quote = async (u) => {
    const k = BigInt(u).toString();
    if (qcache.has(k)) return qcache.get(k);
    const v = await read('quote', [termsId, BigInt(u)]);
    if (qcache.size > 20_000) qcache.delete(qcache.keys().next().value);
    qcache.set(k, v);
    return v;
  };
  let maxCache = null;
  const maxPerPeriod = async () => (maxCache ??= await read('maxPerPeriod', [termsId]));
  // usage is counted per buyer, period, settler and terms id (a new settler or terms id starts from 0)
  const keyOf = (buyer, period) => `${buyer}:${period}:${settler}:${termsId}`;

  async function checkChain() {
    if (chainChecked) return;
    let id;
    try { id = await client.getChainId(); } catch (e) { throw new Upstream(String(e.shortMessage || e.message || e).slice(0, 160)); }
    if (id !== o.chainId) throw new Error(`RPC is chain ${id}, expected ${o.chainId}`);
    chainChecked = true;
  }

  async function challenge(buyer, path) {
    const period = periodOf(now());
    const next = buyer ? (await o.store.served(keyOf(buyer, period))) + 1n : 1n;
    if (next > BigInt(MAX_USAGE)) return json(429, { error: 'DAILY_LIMIT', detail: 'the price circuit takes 16-bit usage per period' });
    const [cum, prev, max] = await Promise.all([quote(next), quote(next - 1n), maxPerPeriod()]);
    const terms = { scheme: SCHEME, network: `eip155:${o.chainId}`, chainId: o.chainId, settler, termsId, period, buyer: buyer || null,
      nextUsage: next, cumulativeQuote: cum, thisCallCosts: cum - prev, maxPerPeriod: max, asset: o.asset || null,
      amountUnits: 'token base units (USDC has 6 decimals: 1,000,000 = 1 USDC)', domain: dom, types: VOUCHER_TYPES, primaryType: 'Voucher',
      sign: { termsId, buyer: buyer || '<your address>', period, usage: next, amount: cum, deadline: `>= now + ${MIN_DEADLINE_S} s` } };
    return json(402, {
      x402Version: 1, error: 'PAYMENT_REQUIRED', resource: path,
      accepts: [terms],
      howTo: 'Recompute the price yourself: settler.quote(termsId, nextUsage) on chain must equal cumulativeQuote. Sign the EIP-712 '
        + 'Voucher {termsId, buyer, period, usage: nextUsage, amount: cumulativeQuote, deadline} and resend the request with header '
        + 'x-tapebill-voucher: base64url(JSON {buyer, period, usage, amount, deadline, signature}). Send x-tapebill-buyer: <address> '
        + 'to get the quote for your own next call.',
    });
  }

  /** All voucher checks. mode 'serve' requires usage = served + 1 for today; mode 'check' accepts any usage and period. */
  async function examine(raw, mode) {
    let v;
    try { v = decodeVoucher(raw); } catch (e) { return { code: 400, body: { error: 'BAD_VOUCHER', detail: String(e.message) } }; }
    if (!isAddress(v.buyer)) return { code: 400, body: { error: 'BAD_VOUCHER', detail: 'buyer is not an address' } };
    if (v.termsId !== undefined && String(v.termsId) !== termsId.toString()) return { code: 400, body: { error: 'WRONG_TERMS', detail: `this endpoint bills terms ${termsId}` } };
    const buyer = getAddress(v.buyer);
    const period = Number(v.period), usage = BigInt(v.usage), amount = BigInt(v.amount), deadline = BigInt(v.deadline);
    const today = periodOf(now());
    const res = { buyer, period, usage, signedAmount: amount };
    if (usage < 1n || usage > BigInt(MAX_USAGE)) return { code: 400, body: { error: 'BAD_USAGE', detail: `usage must be 1..${MAX_USAGE}`, ...res } };
    if (mode === 'serve' && period !== today) return { code: 400, body: { error: 'WRONG_PERIOD', detail: `period must be ${today} (UTC day number)`, ...res } };
    if (deadline < BigInt(Math.floor(now() / 1000) + MIN_DEADLINE_S)) return { code: 400, body: { error: 'DEADLINE_TOO_SOON', detail: `deadline must be >= now + ${MIN_DEADLINE_S} s`, ...res } };
    const message = { termsId, buyer, period, usage, amount, deadline };
    let sigOk = false;
    try { sigOk = await verifyTypedData({ address: buyer, domain: dom, types: VOUCHER_TYPES, primaryType: 'Voucher', message, signature: v.signature }); } catch { sigOk = false; }
    if (!sigOk) return { code: 401, body: { error: 'BAD_SIGNATURE', detail: 'the EIP-712 signature does not recover to buyer', signatureOk: false, ...res } };
    const key = keyOf(buyer, period);
    if (mode === 'serve') {
      const want = (await o.store.served(key)) + 1n;
      if (usage !== want) return { code: 409, body: { error: 'WRONG_USAGE', detail: `usage must be ${want} (cumulative calls this period, counting this one)`, expectedUsage: want, signatureOk: true, ...res } };
    }
    const [quoted, acct, per] = await Promise.all([quote(usage), read('accounts', [termsId, buyer]), read('periods', [termsId, buyer, period])]);
    const priceOk = quoted === amount;
    const due = quoted > per[1] ? quoted - per[1] : 0n;
    const available = acct[0] + acct[1];
    const body = { ...res, signatureOk: true, quotedOnChain: quoted, priceOk, alreadySettled: { usage: per[0], paid: per[1] }, due, depositAvailable: available, depositCovers: due <= available };
    if (!priceOk) return { code: 402, body: { error: 'PRICE_MISMATCH', detail: `signed amount ${amount} != on-chain quote(${usage}) = ${quoted}`, ...body } };
    if (per[0] >= usage) return { code: 409, body: { error: 'ALREADY_SETTLED', detail: 'the chain already settled this usage', ...body } };
    if (due > available) return { code: 402, body: { error: 'DEPOSIT_TOO_SMALL', detail: `deposit ${available} < unsettled ${due}: deposit() on the settler first`, ...body } };
    return { code: 200, body, key, voucher: { buyer, period, usage: usage.toString(), amount: amount.toString(), deadline: deadline.toString(), signature: v.signature } };
  }

  async function handle(req) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'GET only' });
    await checkChain();
    const p = url.pathname.replace(/\/+$/, '') || '/';
    if (p === '/' || p === '/api') {
      return json(200, { name: 'TapeBill 402 gateway', scheme: SCHEME, chainId: o.chainId, settler, termsId, paid: Object.keys(o.resources),
        free: ['/', '/health', '/api/check?voucher=', '/api/voucher?buyer=&period='], ...(o.about || {}) });
    }
    if (p === '/health') return json(200, { ok: true, chainId: o.chainId, settler, termsId, quote150: await quote(150n) });
    if (p === '/api/check') {
      const raw = url.searchParams.get('voucher') || req.headers.get('x-tapebill-voucher');
      if (!raw) return json(400, { error: 'pass ?voucher=<base64url> or header x-tapebill-voucher' });
      const r = await examine(raw, 'check');
      return json(200, { dryRun: true, wouldPay: r.code === 200, status: r.code, ...r.body });
    }
    if (p === '/api/voucher') {
      const b = url.searchParams.get('buyer') || '';
      if (!isAddress(b)) return json(400, { error: 'buyer must be an address' });
      const period = Number(url.searchParams.get('period') || periodOf(now()));
      if (!Number.isInteger(period) || period < 0 || period > 0xffffffff) return json(400, { error: 'bad period' });
      const v = await o.store.latest(keyOf(getAddress(b), period));
      return json(v ? 200 : 404, v ? { termsId, voucher: v } : { error: 'no voucher for that buyer and period' });
    }
    const produce = o.resources[p];
    if (!produce) return json(404, { error: 'not found', paid: Object.keys(o.resources) });
    const raw = req.headers.get('x-tapebill-voucher');
    if (!raw) {
      const b = req.headers.get('x-tapebill-buyer') || url.searchParams.get('buyer') || '';
      return challenge(isAddress(b) ? getAddress(b) : null, p);
    }
    const r = await examine(raw, 'serve');
    if (r.code !== 200) return json(r.code, r.body);
    // produce first: if the resource fails, nothing is counted and the buyer can retry the same voucher
    let data;
    try { data = await produce(); } catch (e) { throw new Upstream(String(e.shortMessage || e.message || e).slice(0, 160)); }
    if (!(await o.store.commit(r.key, BigInt(r.voucher.usage), r.voucher))) return json(409, { error: 'WRONG_USAGE', detail: 'another call with this usage won the race; ask again' });
    return json(200, { data, billing: { usage: r.body.usage, cumulativeAmount: r.body.quotedOnChain, unsettled: r.body.due, period: r.body.period, settler, termsId } });
  }

  return async (req) => {
    try { return await handle(req); }
    catch (e) {
      if (e instanceof Upstream) return json(503, { error: 'UPSTREAM_BUSY', detail: `chain RPC did not answer (${e.message}); nothing was counted, retry the same request`, retryAfter: 2 }, { 'retry-after': '2' });
      return json(500, { error: 'INTERNAL', detail: String(e.shortMessage || e.message || e).slice(0, 200) });
    }
  };
}

/** In-memory store (Node server and tests). The Worker uses a Durable Object with the same three calls. */
export function memoryStore(seed = {}) {
  const m = new Map(Object.entries(seed));
  return {
    async served(k) { return BigInt(m.get(k)?.usage ?? 0); },
    async commit(k, usage, v) { const cur = BigInt(m.get(k)?.usage ?? 0); if (usage !== cur + 1n) return false; m.set(k, v); return true; },
    async latest(k) { return m.get(k) || null; },
    dump() { return Object.fromEntries(m); },
  };
}
