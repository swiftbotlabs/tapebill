// The paid resource behind the public gateway: a live X Layer gas oracle (ours). Gas price and block from the chain, OKB/USD from a
// public price API (cached 60 s; null if unreachable), and what a TapeBill settle() costs right now in USD.
import { chainClient } from './core.mjs';

export const SETTLE_GAS = { v1MainnetMeasured: 2_781_861, note: 'gasUsed of the real settle tx 0x1edebaed..29a6b (X Layer, 1,143-gate price circuit)' };
let okbCache = { at: 0, usd: null, source: null };

const SOURCES = [
  ['coingecko', 'https://api.coingecko.com/api/v3/simple/price?ids=okb&vs_currencies=usd', (j) => j?.okb?.usd],
  ['okx', 'https://www.okx.com/api/v5/market/ticker?instId=OKB-USDT', (j) => j?.data?.[0]?.last],
  ['gate', 'https://api.gateio.ws/api/v4/spot/tickers?currency_pair=OKB_USDT', (j) => j?.[0]?.last],
];

async function okbUsd() {
  if (Date.now() - okbCache.at < 60_000 && okbCache.usd != null) return okbCache;
  for (const [name, url, pick] of SOURCES) {
    try {
      const r = await fetch(url, { headers: { accept: 'application/json', 'user-agent': 'tapebill-gas-oracle/1' } });
      if (!r.ok) { console.warn('okb price', name, r.status); continue; }
      const usd = Number(pick(await r.json()));
      if (Number.isFinite(usd) && usd > 0) { okbCache = { at: Date.now(), usd, source: name }; return okbCache; }
    } catch (e) { console.warn('okb price', name, String(e)); }
  }
  return { usd: okbCache.usd ?? null, source: okbCache.usd != null ? `${okbCache.source} (stale)` : null };
}

let last = { at: 0, key: '', value: null };
/** rpc: URL, list or comma-separated list; client: an existing viem client (the gateway's, with fallback). Cached 5 s. */
export async function gasOracle({ rpc, client, okbUsd: fixed }) {
  const key = String(rpc);
  if (last.value && last.key === key && Date.now() - last.at < 5_000) return { ...last.value, cachedMs: Date.now() - last.at };
  const c = client || chainClient(rpc);
  const [gasPrice, block, px] = await Promise.all([c.getGasPrice(), c.getBlockNumber(), fixed != null ? { usd: fixed, source: 'fixed' } : okbUsd()]);
  const usd = px.usd;
  const cost = (gas) => {
    const okb = Number(gas * gasPrice) / 1e18;
    return { gas, okb, usd: usd == null ? null : Number((okb * usd).toFixed(6)) };
  };
  const value = {
    chain: 'X Layer', block, gasPriceWei: gasPrice, gasPriceGwei: Number(gasPrice) / 1e9, okbUsd: usd, okbUsdSource: px.source,
    cost: { transfer: cost(21_000n), erc20Transfer: cost(65_000n), tapebillSettle: cost(BigInt(SETTLE_GAS.v1MainnetMeasured)) },
    settleGasSource: SETTLE_GAS.note, asOf: new Date().toISOString(),
  };
  last = { at: Date.now(), key, value };
  return value;
}
