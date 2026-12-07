// TapeBill public 402 gateway on Cloudflare Workers: the same core as gateway/server.mjs, with a Durable Object holding each
// buyer's accepted usage per period (one object per buyer, so the usage = served + 1 check is atomic). Read-only on chain, NO keys.
// Vars: RPC, SETTLER, TERMS (comma list, first = default; TERMS_ID still accepted), CHAIN_ID (wrangler.toml / --var).
import { DurableObject } from 'cloudflare:workers';
import { createGateway, chainClient } from '../gateway/core.mjs';
import { gasOracle } from '../gateway/oracle.mjs';

export class Usage extends DurableObject {
  async served(k) { return String((await this.ctx.storage.get(k))?.usage ?? '0'); }
  async commit(k, usage, v) {
    const cur = BigInt((await this.ctx.storage.get(k))?.usage ?? 0);
    if (BigInt(usage) !== cur + 1n) return false;
    await this.ctx.storage.put(k, v);
    return true;
  }
  async latest(k) { return (await this.ctx.storage.get(k)) ?? null; }
}

const doStore = (env) => {
  const stub = (k) => env.USAGE.get(env.USAGE.idFromName(k.split(':')[0]));
  return {
    served: async (k) => BigInt(await stub(k).served(k)),
    commit: (k, usage, v) => stub(k).commit(k, usage.toString(), v),
    latest: (k) => stub(k).latest(k),
  };
};

// One gateway per terms id. TERMS = comma-separated list (first = the default for un-prefixed paths); /t/<id>/... selects another,
// e.g. /api/gas is billed under terms 0 (circuit 1) and /t/2/api/gas under terms 2 (circuit 2).
const gws = new Map();
function gatewayFor(env, id) {
  if (gws.has(id)) return gws.get(id);
  const client = chainClient(env.RPC);   // comma-separated RPC list: fallback + retries + JSON-RPC batching
  const g = createGateway({
    client, settler: env.SETTLER, termsId: BigInt(id), chainId: Number(env.CHAIN_ID || 196), store: doStore(env),
    asset: env.ASSET || null,
    resources: { '/api/gas': () => gasOracle({ rpc: env.RPC, client }) },
    about: {
      what: 'Pay-per-call API whose price list is a public TapeOut circuit on X Layer. Every call is priced by settler.quote(), an eth_call anyone can repeat.',
      paidResource: '/api/gas = live X Layer gas oracle (gas price, block, OKB/USD, what a transfer and a TapeBill settle cost now)',
      termsOnThisHost: String(env.TERMS || env.TERMS_ID || '0').split(',').map((t, i) => (i === 0 ? `/api/gas -> terms ${t}` : `/t/${t}/api/gas -> terms ${t}`)),
      tryIt: 'curl -i <this host>/api/gas   (402 with the terms), then: git clone https://github.com/swiftbotlabs/tapebill && cd tapebill/gateway && npm i && npm run poc',
      source: 'https://github.com/swiftbotlabs/tapebill',
    },
  });
  gws.set(id, g);
  return g;
}

export default {
  async fetch(req, env) {
    const ids = String(env.TERMS || env.TERMS_ID || '0').split(',').map((x) => x.trim()).filter((x) => /^\d{1,6}$/.test(x));
    const url = new URL(req.url);
    const m = url.pathname.match(/^\/t\/(\d{1,6})(\/.*)?$/);
    if (m) {
      if (!ids.includes(m[1])) {
        return new Response(JSON.stringify({ error: 'unknown terms id on this host', terms: ids }), { status: 404, headers: { 'content-type': 'application/json', 'access-control-allow-origin': '*' } });
      }
      url.pathname = m[2] || '/';
      return gatewayFor(env, m[1])(new Request(url, req));
    }
    return gatewayFor(env, ids[0])(req);
  },
};
