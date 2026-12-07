# tapebill (gateway/): HTTP 402 core, buyer client, provider settle, one-command proof

Package `tapebill` (Node 20+, one dependency: viem). Not on npm yet: `npm i ./tapebill/gateway` after cloning.

| Export | File | What |
|---|---|---|
| `tapebill` / `tapebill/buyer` | `buyer.mjs` | `paidFetch(url, { account, rpc, maxPerCall, chainId?, settler? })`: fetch() that answers a 402 by re-reading `quote()` from the chain itself, refusing a gateway quote that differs, another chain/settler, or a call dearer than `maxPerCall`, then signing the EIP-712 voucher for exactly the on-chain usage + amount and retrying once |
| `tapebill/gateway` | `core.mjs` | `createGateway({ rpc, settler, termsId, chainId, store, resources })`: Web-standard `Request -> Response` handler (Node, Workers, Deno). No keys. `memoryStore()` for one process |
| `tapebill/settle` | `settle.mjs` | `settleLatest(...)`: provider settles a buyer's latest accepted voucher from the gateway in one tx, after re-checking amount == quote on chain |
| `tapebill/lib` | `lib.mjs` | ABI, EIP-712 types/domain (`TapeBill`, version `2`), voucher encoding, `periodOf()` (UTC day) |

Buyer, five lines:

```js
import { paidFetch } from 'tapebill';
import { privateKeyToAccount } from 'viem/accounts';
const account = privateKeyToAccount(process.env.AGENT_KEY);
const res = await paidFetch('https://tapebill-api.swiftbotlab.workers.dev/api/gas', { account, rpc: 'https://rpc.xlayer.tech', maxPerCall: 5000n, chainId: 196 });
console.log(res.status, await res.json());
```

The wire format (x402-style): an unpaid request gets `402` with `{ x402Version: 1, accepts: [{ scheme: "tapebill-v2", chainId, settler,
termsId, period, nextUsage, cumulativeQuote, thisCallCosts, maxPerPeriod, domain, types }] }`. The paid retry sends header
`x-tapebill-voucher: base64url(JSON {termsId, buyer, period, usage, amount, deadline, signature})`. Errors say why:
`PRICE_MISMATCH` (402), `DEPOSIT_TOO_SMALL` (402), `BAD_SIGNATURE` (401), `WRONG_USAGE` / `ALREADY_SETTLED` (409), `WRONG_PERIOD`,
`DEADLINE_TOO_SOON`, `BAD_VOUCHER` (400). Free routes: `/health`, `/api/check?voucher=` (all checks as a dry run, any usage),
`/api/voucher?buyer=&period=` (the latest accepted voucher, for the provider's settle; only the provider can settle it).

Scripts:
- `poc.mjs` (`npm run poc [gateway] [rpc]`): the sceptic's proof against the live endpoint, fresh key, no funds, 11 checks.
- `e2e.sh`: local anvil: V2 deploy, 103 calls through `server.mjs` (100 free, 3 paid), replay 409, one settle, chain shows 103 / 6000,
  then `poc.mjs` against the local gateway.
- `live-run.mjs` (via `contracts/run-live-v2.sh <keyfile>`): mainnet: buyer deposit, N calls through the public gateway, one settle.
- `server.mjs`: the same core as a Node server (env RPC, SETTLER, TERMS_ID, CHAIN_ID, PORT, STORE). `oracle.mjs`: the paid resource
  behind the public endpoint (X Layer gas oracle).
- `verify.html`: the V1 mobile verify page (kept for the 1 Dec receipts).

The public endpoint is `../worker/` (Cloudflare Worker + a Durable Object per buyer holding the day's usage).
