# TapeBill gateway (HTTP 402) + buyer client + verify page
- `server.mjs`: GET /api/data. No voucher -> 402 with terms, the ON-CHAIN cumulative quote for the next call and what this call costs.
  With `x-tapebill-voucher` (EIP-712 Voucher, cumulative usage for today's UTC period) -> checks signature, usage = served+1,
  deadline >= 2 days, deposit covers quote(usage) - paid; then serves. Holds no keys. Env RPC, SETTLER, TERMS_ID, PORT, STORE.
- `buyer.mjs`: `paidFetch(url, {account, rpc, maxPerCall})` re-reads quote() from the chain itself and refuses a gateway quote that
  differs, or a call dearer than maxPerCall, before signing.
- `settle.mjs`: provider settles the latest voucher per buyer (one tx per buyer per period). Holds the provider key in-process; tested on local anvil.
- `verify.html`: mobile page; read-only eth_call to quote(); terms id + usage -> price, last-call cost, fee; paste a voucher ->
  recompute its invoice. Params ?rpc=&settler=&terms=. Shot verify-390.png.
- `e2e.sh` (local anvil only): deploy, 103 calls through the gateway (100 free, 3 paid at 0.002), replay refused (409), lying
  gateway refused by the buyer, settle, chain shows usage 103 / paid 6000. Planted wrong expectation -> RED (rc 1).
