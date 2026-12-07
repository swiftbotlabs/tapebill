# TapeBill

**TapeBill turns an API's price list into a TapeOut circuit, so a buyer's AI agent can check every bill before it pays, and X Layer settles only the amount the circuit computes.**

```console
$ curl -i https://tapebill-api.swiftbotlab.workers.dev/api/gas
HTTP/2 402
x-tapebill-scheme: tapebill-v2

{ "x402Version": 1, "error": "PAYMENT_REQUIRED", "resource": "/api/gas",
  "accepts": [{ "scheme": "tapebill-v2", "chainId": 196, "settler": "0x88cd4B0cB5CDc1df23088C83b15CfA51cbA29976",
                "termsId": "0", "nextUsage": "1", "cumulativeQuote": "0", "thisCallCosts": "0", ... }] }
```
(abridged: the full answer also carries the EIP-712 domain and voucher types to sign.)

One transaction settled 139 paid calls made through that endpoint:
[0x54746cf3…f87f on the X Layer explorer](https://web3.okx.com/explorer/x-layer/evm/tx/0x54746cf3168620baa6a79a601aded084b9614f6e65db43e581e3a037a2f2f87f)
(0.078 USDC, the amount `quote(139)` returns, for $0.004 of gas).

Settler V3 runs the circuit once per price point and pins the answer on chain: the next buyer's 120 calls at the same usage settled
for **129,303 gas ($0.00019)** instead of 2,768,040 ([0xfd79b272074d490327652299df33efed7b3e1bbdf59cc4012b1e95c8ba1e2f67](https://web3.okx.com/explorer/x-layer/evm/tx/0xfd79b272074d490327652299df33efed7b3e1bbdf59cc4012b1e95c8ba1e2f67)), 21x cheaper.

| | |
|---|---|
| TapeOut processor | circuits contract [`0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8`](https://web3.okx.com/explorer/x-layer/evm/address/0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8) (ICAT-Flame Chip): **circuit ID 1** (market-data price list, 1,143 NAND) and **circuit ID 8** (inference price list, 257 NAND), both 16 in / 24 out |
| Settlement contract | TapeBillSettlerV3 [`0x7641E454c80b5815D459f564ac06ae3478A5FA12`](https://web3.okx.com/explorer/x-layer/evm/address/0x7641E454c80b5815D459f564ac06ae3478A5FA12) (V2 and V1 stay on chain with their receipts) |
| Paid API (HTTP 402) | `https://tapebill-api.swiftbotlab.workers.dev/api/gas` (terms 0, circuit 1) and `https://tapebill-api.swiftbotlab.workers.dev/t/2/api/gas` (terms 2, circuit 8) |
| Website | [apps.swiftbotlab.workers.dev/tapebill](https://apps.swiftbotlab.workers.dev/tapebill/): live quotes, receipts, and **compile your own price list** in the browser |
| On-chain website (DeWEB) | [1.2.215.tape](https://1-2-215.tapekit.org/): the same website, served from the ERC-6551 container of circuit 1, every file read from X Layer and checked by SHA-256 in your browser |
| Demo video | [https://youtu.be/Fvwqspzdd4o](https://youtu.be/Fvwqspzdd4o) |
| Be a buyer in one click | the website's "Make a paid-path call as a new buyer": a key made in your browser reads the 402, checks `quote()` on chain, signs the voucher, gets served (first 100 calls a day are free) |
| Prove it yourself | `git clone https://github.com/swiftbotlabs/tapebill && cd tapebill/gateway && npm i && npm run poc` (fresh throwaway key, no funds, 11 checks) |

![TapeBill page at 390 px](docs/site-390.png)

## The problem

APIs sold per call to AI agents (x402-style "402 Payment Required" services) send the buyer a number and expect it to be paid.
The buyer's agent cannot tell whether that number follows the price list it agreed to: free quota, volume tiers, a daily cap.
Today it either trusts the seller's meter or re-implements the seller's pricing in its own code, and the two drift apart.
Disputes end in screenshots.

## How TapeBill works

1. **Price terms become a circuit.** `circuit/terms.py` compiles a price list (free calls, tiers, cap) into a NAND-only netlist:
   16 bits of usage in, 24 or 32 bits of amount out. The demo terms compile to **1,143 NAND gates**, checked against the plain
   formula on **all 65,536 inputs**.
   The same compiler runs in the browser (`site/compiler.js`, on the website): it emits byte-identical netlists to `terms.py`
   (`node circuit/test_compiler_js.mjs 200`), and our live terms reproduce circuit 1's exact bytes.
2. **The circuit is taped out on TapeOut.** It lives on a live X Layer processor (ICAT-Flame Chip) as circuit id 1. Anyone can run it
   with the processor's read-only `eval()`.
3. **`quote()` is the invoice.** `TapeBillSettlerV2.quote(termsId, usage)` packs the usage into bits, calls `eval()` with a gas cap,
   multiplies by the terms' `unit` and returns the amount. Free to call from any wallet, agent or page.
4. **The buyer signs the price, not just the count.** Each call carries an EIP-712 voucher for the day's cumulative usage AND the
   cumulative amount (`termsId, buyer, period, usage, amount, deadline`). The gateway serves only if the signature is valid,
   the usage is the next one, `amount == quote(usage)` on chain and the deposit covers what is not yet settled.
5. **The buyer checks before it signs.** `paidFetch()` re-reads `quote()` from the chain itself and refuses a gateway quote that
   differs, a different chain or settler, or a call dearer than its own `maxPerCall`.
6. **Settle once a day.** The provider sends the latest voucher. The contract prices the signed usage with the circuit and pays only if
   the signed amount equals the circuit's answer; `amount - alreadyPaid` goes to the provider minus a 0.3% protocol fee. Older vouchers
   can't be replayed; high-s signatures are refused.
7. **Pay for each price once (V3).** Terms and taped-out circuits are immutable, so the price of a usage never changes. The first
   settle at a usage runs the circuit and pins its answer (`pinnedPlusOne`); every later settle at that usage, by any buyer on any
   day, reuses it. `evalPrice()` re-runs the circuit for anyone who wants to check a pin. `settleBatch()` settles many buyers in one
   transaction, and `depositFor()` lets an agent's owner fund the agent's key, which then only signs vouchers and never needs gas.

Demo terms (`demo-market-data-v1`): first 100 calls a day free, then 0.002 USDC per call for 1,000 calls, 0.0015 for the next 4,000,
0.001 beyond, capped at 10 USDC per day. Terms 1 on the same settler reuse the SAME public circuit with `unit = 1,000`: a premium
list at 2 / 1.5 / 1 USDC per call, capped at 10,000 USDC per day. Terms 2 (`inference-api-v1`, circuit 8) is a lean list for an AI
inference API: 20 calls a day free, then 0.01 USDC per call, at most 2 USDC a day; 257 gates, so its settle runs 3.6x cheaper.

## Try the live endpoint

```sh
curl -i https://tapebill-api.swiftbotlab.workers.dev/api/gas                                   # 402 + terms id, settler, quote for the next call
curl -s https://tapebill-api.swiftbotlab.workers.dev/health                                    # settler, chain 196, quote(150) read live
cast call 0x7641E454c80b5815D459f564ac06ae3478A5FA12 "quote(uint256,uint256)(uint256)" 0 150 --rpc-url https://rpc.xlayer.tech   # 100000 = 0.1 USDC
curl -i https://tapebill-api.swiftbotlab.workers.dev/t/2/api/gas                               # the same API priced by circuit 8 (terms 2)
```

The paid resource is a real API we run: a live **X Layer gas oracle** (gas price, block, OKB/USD, and what a transfer and a TapeBill
settle cost right now in USD). The gateway is a Cloudflare Worker (`worker/`) running the same core as `gateway/server.mjs`; it reads
the chain over public RPC and holds no keys. A Durable Object per buyer keeps the day's usage so `usage = served + 1` is atomic.

`npm run poc` (`gateway/poc.mjs`) against the live endpoint, with a fresh key that holds nothing:

```
gateway https://tapebill-api.swiftbotlab.workers.dev/api/gas
chain   https://rpc.xlayer.tech,https://xlayer.drpc.org
buyer   0x763fF61deCDAC6829f591B585ec13fAFaBb5A6A6 (fresh throwaway key, holds nothing)

PASS  1 unpaid call is refused with 402 Payment Required  settler 0x7641E454c80b5815D459f564ac06ae3478A5FA12 terms 0 next usage 1 quote 0
PASS  2a the RPC and the gateway name the same chain  chain id 196
PASS  2b the gateway quote equals settler.quote() read straight from the chain  quote(1) = 0
      price circuit: TapeOut circuits 0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8 id 1, 24-bit output x unit 1
PASS  3 a voucher for the right price (usage 1, amount 0) is accepted and served  gas price 0.021 gwei, settle now 0.004364 USD
PASS  4 a voucher for a wrong price (amount 1, chain says 0) is refused  402 PRICE_MISMATCH
PASS  5a a voucher signed by another key is refused  401 BAD_SIGNATURE
PASS  5b replaying the accepted voucher is refused  409 WRONG_USAGE
PASS  6a dry run, usage 150 = 0.100000 USDC: signature ok, price ok, refused only for no deposit  DEPOSIT_TOO_SMALL
PASS  6b the same voucher 1 base unit cheaper is a price mismatch  PRICE_MISMATCH
PASS  7 the buyer client refuses a gateway that inflates the quote, before signing  gateway quote 999 != on-chain 0: refused

ALL CHECKS PASSED: the live gateway prices every call from the on-chain circuit and accepts only vouchers signed for exactly that price.
```

## Live on X Layer mainnet (chain 196)

### V3: pinned prices and a second circuit (7 Dec 2026)

| Step | Transaction | Result |
|---|---|---|
| Free-mint NAND for circuit 8 on ICAT-Flame Chip | [0x3f479daa…da5f8f](https://web3.okx.com/explorer/x-layer/evm/tx/0x3f479daa108634f48ed41f014ac35e49b37b9cc4990817ecf7150e0259da5f8f) | status 1 |
| Tape out circuit 8 (`inference-api-v1`, 257 gates, 16 in / 24 out) | [0xd1a13702…a20849](https://web3.okx.com/explorer/x-layer/evm/tx/0xd1a13702e721809808a6d56217876ce2ba41c6d910ef1959f2d4b8751fa20849) | circuit id 8; live `eval()` = formula on 6 usages |
| Deploy `TapeBillSettlerV3` | [0x60cc4138…d5d025](https://web3.okx.com/explorer/x-layer/evm/tx/0x60cc4138164ea26195842d43cd3e99aecdda12e5c3e7995b814b149877d5d025) | [0x7641…FA12](https://web3.okx.com/explorer/x-layer/evm/address/0x7641E454c80b5815D459f564ac06ae3478A5FA12) |
| Register terms 0, 1 (circuit 1, unit 1 and 1,000) and 2 (circuit 8, unit 1,000) | [0x303c2679…08854c](https://web3.okx.com/explorer/x-layer/evm/tx/0x303c267998df44c5c40b9462cf1bc1f18a57bd53b80710f28f0eb9d28c08854c), [0xc2985e5f…25671d](https://web3.okx.com/explorer/x-layer/evm/tx/0xc2985e5f806f8f13b67a66a6e6b446d7b04bd9daca1d3204b7259fe6f925671d), [0x85484e19…729eb1](https://web3.okx.com/explorer/x-layer/evm/tx/0x85484e192d6fee781f8783e7a672934300adf2b1d6fe95e3a663e95343729eb1) | `quote()` checked against the formula in the deploy script |
| Buyer 1: 120 calls through the gateway, then settle: runs circuit 1 and pins quote(120) | [0x6df3598e…9f9774](https://web3.okx.com/explorer/x-layer/evm/tx/0x6df3598ea9b48dedcd83b357f0b9f530e539bfe417773e65052ff660e89f9774) | 0.04 USDC, **2,768,040 gas** ($0.0041) |
| Buyer 2: 120 calls, then settle at the same usage: pinned price, no circuit run | [0xfd79b272…1e2f67](https://web3.okx.com/explorer/x-layer/evm/tx/0xfd79b272074d490327652299df33efed7b3e1bbdf59cc4012b1e95c8ba1e2f67) | 0.04 USDC, **129,303 gas** ($0.00019) |
| Buyer 1, terms 2: 25 calls through `/t/2/api/gas`, then settle on circuit 8 | [0x8ada6fdd…e0ee68](https://web3.okx.com/explorer/x-layer/evm/tx/0x8ada6fddc7f95e532f43d48f9a74aa26b6fa0b0b2a8860fe6b73d0b547e0ee68) | 0.05 USDC, **767,371 gas** ($0.0011) |

Both buyers are our own test keys; the provider funded their deposits with `depositFor()`, so the buyer keys never held gas.
Raw records: `contracts/deployments/196-v3.json`, `196-circuit2.json`, `196-v3-live.json`, `mainnet-broadcast/v3/`.

### V2 + the public gateway (7 Dec 2026)

| Step | Transaction | Result |
|---|---|---|
| Deploy `TapeBillSettlerV2` (fee to the protocol address) | [0xd8f0016e…5ddb81](https://web3.okx.com/explorer/x-layer/evm/tx/0xd8f0016e7da1fa1f72ca3287982798414c676f5b19eb7d261b71ba7fd75ddb81) | [0x88cd…9976](https://web3.okx.com/explorer/x-layer/evm/address/0x88cd4B0cB5CDc1df23088C83b15CfA51cbA29976) |
| Register terms 0 = (ICAT-Flame Chip, circuit 1, unit 1) | [0x40a6478c…b0a594](https://web3.okx.com/explorer/x-layer/evm/tx/0x40a6478cd193f53e3e8032562566f2793c7a5622d2b4768f08c52f4143b0a594) | demo list, up to 16.77 USDC/day |
| Register terms 1 = (same circuit 1, unit 1,000) | [0xd6be7759…ed0967](https://web3.okx.com/explorer/x-layer/evm/tx/0xd6be7759560c9405b07df356d68c4d488c5ff13f62e9e403f9cb44f33fed0967) | premium list, up to 16,777 USDC/day |
| Buyer deposits USDC | [0xd3e1b080…a54f32](https://web3.okx.com/explorer/x-layer/evm/tx/0xd3e1b0803ec6a78fe6948d35721a8ee77da18272d75375d008cf7354d0a54f32) | 0.078000 USDC |
| 139 calls through the public gateway, each voucher signed for the on-chain price | off chain, `https://tapebill-api.swiftbotlab.workers.dev/api/gas` | latest voucher: usage 139, amount 0.078 USDC |
| Provider settles the gateway's latest voucher (one tx for the day) | [0x54746cf3…f2f87f](https://web3.okx.com/explorer/x-layer/evm/tx/0x54746cf3168620baa6a79a601aded084b9614f6e65db43e581e3a037a2f2f87f) | 0.078 USDC, 2,755,922 gas |

Raw records: `contracts/deployments/196-v2.json`, `196-v2-live.json`, `mainnet-broadcast/v2/`. The first attempt of this run stopped at
call 33 when the public RPC throttled the Worker; the gateway now falls back across three X Layer RPCs, retries, caches quotes and
answers 503 (nothing counted) if all are busy, and the run resumed from call 33 on the same deposit.

### V1 run, 1 Dec 2026 (first tapeout and first settled voucher)

| Step | Transaction | Block | Result |
|---|---|---|---|
| Mint 1,153 NAND on ICAT-Flame Chip (free mint, 0.00066 OKB protocol fee) | [0x9792b255…c5498fe](https://web3.okx.com/explorer/x-layer/evm/tx/0x9792b25597c9bd204af4818a88921dafe4d1b3f355dac95a5184664b4c5498fe) | 77,347,304 | status 1 |
| Tape out the price circuit (1,143 gates, 16-in / 24-out, 0.0013 OKB fee) | [0x0d559be4…805ee7a6](https://web3.okx.com/explorer/x-layer/evm/tx/0x0d559be4f14b97a328a09efb631f750f907235fdcbf2293550725914805ee7a6) | 77,347,306 | circuit id 1 |
| Deploy `TapeBillSettler` | [0xdb91540a…c2703](https://web3.okx.com/explorer/x-layer/evm/tx/0xdb91540a26112ba9fdc39beebaa3da7b6388034665a9499c856f9d4ed5ec2703) | 77,347,327 | [0x769D…DA6C](https://web3.okx.com/explorer/x-layer/evm/address/0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C) |
| Register terms 0 = (ICAT-Flame Chip, circuit 1, eval gas cap 3.5M) | [0x642936d3…cb6a0](https://web3.okx.com/explorer/x-layer/evm/tx/0x642936d31c1c23705fa2ea083d3ec26c9565e2d7bbe4c025f3b49fd8f02cb6a0) | 77,347,328 | terms id 0 |
| Buyer approves USDC | [0x486f238c…343d1](https://web3.okx.com/explorer/x-layer/evm/tx/0x486f238c2d861da501325b151147c31f0ac19440796dbffc91bb05a40d5343d1) | 77,347,330 | status 1 |
| Buyer deposits 0.2 USDC | [0x565650ea…f96](https://web3.okx.com/explorer/x-layer/evm/tx/0x565650eaad407c69fd6d39ebd1f42bc00e9151fa2fac5e67bf47812ad7b35f96) | 77,347,333 | status 1 |
| Provider settles a signed voucher for 150 calls | [0x1edebaed…29a6b](https://web3.okx.com/explorer/x-layer/evm/tx/0x1edebaed20e488ea51ad8c004b8a212d3583f99f18773efe90dc2069bfc29a6b) | 77,347,335 | quote 0.100000 USDC: 0.099700 to the provider, 0.000300 fee |

All seven receipts were re-read from the public RPC (`https://rpc.xlayer.tech`, `eth_getTransactionReceipt`): status 1 each.
Total cost of the run: 0.00196 OKB in TapeOut fees plus 7.71M gas at 0.02 gwei (about 0.00015 OKB).

Contracts: settler [0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C](https://web3.okx.com/explorer/x-layer/evm/address/0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C),
ICAT-Flame Chip circuits [0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8](https://web3.okx.com/explorer/x-layer/evm/address/0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8),
its transistors (NAND) [0xaFB261D2b3b1E443A6EE127d9c31fBA6d15440C5](https://web3.okx.com/explorer/x-layer/evm/address/0xaFB261D2b3b1E443A6EE127d9c31fBA6d15440C5),
USDC on X Layer [0xB6CEceAB302E2E4948951eE7843FC24E92933061](https://web3.okx.com/explorer/x-layer/evm/address/0xB6CEceAB302E2E4948951eE7843FC24E92933061).
Raw records: `contracts/deployments/196.json`, `196-circuit.json`, `mainnet-broadcast/`.

Contracts: V2 settler [0x88cd4B0cB5CDc1df23088C83b15CfA51cbA29976](https://web3.okx.com/explorer/x-layer/evm/address/0x88cd4B0cB5CDc1df23088C83b15CfA51cbA29976),
V1 settler [0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C](https://web3.okx.com/explorer/x-layer/evm/address/0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C),
ICAT-Flame Chip circuits [0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8](https://web3.okx.com/explorer/x-layer/evm/address/0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8),
its transistors (NAND) [0xaFB261D2b3b1E443A6EE127d9c31fBA6d15440C5](https://web3.okx.com/explorer/x-layer/evm/address/0xaFB261D2b3b1E443A6EE127d9c31fBA6d15440C5),
USDC on X Layer [0xB6CEceAB302E2E4948951eE7843FC24E92933061](https://web3.okx.com/explorer/x-layer/evm/address/0xB6CEceAB302E2E4948951eE7843FC24E92933061).

Live `quote()` against the Python reference formula (terms 0), all equal:

| usage | 0 | 100 | 101 | 150 | 250 | 1,100 | 1,234 | 5,100 | 5,101 | 20,000 | 65,535 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| USDC | 0 | 0 | 0.002 | 0.1 | 0.3 | 2.0 | 2.201 | 8.0 | 8.001 | 10 (cap) | 10 (cap) |

## What settlement costs (measured)

Gas is paid by the provider, one settle per buyer per day. Measured on X Layer mainnet; dollars at **0.02 gwei** (`eth_gasPrice` on
`rpc.xlayer.tech`, 7 Dec 2026) and OKB **$73.42** (CoinGecko), and at a 10x gas spike (0.2 gwei):

| Settle | Gas | Cost | At 10x gas |
|---|---|---|---|
| Circuit 1 (1,143 gates), first settle at a usage: runs the circuit, pins the price | 2,768,040 | $0.0041 | $0.041 |
| Circuit 1, a usage already pinned (any buyer, any day) | 129,303 | $0.00019 | $0.0019 |
| Circuit 8 (257 gates), first settle at a usage | 767,371 | $0.0011 | $0.011 |

Against paying per call (one 65k-gas ERC-20 transfer each), at any gas price:

| Calls per buyer per day | Bill (demo terms) | Unpinned settle, per call | Share of the bill | Per-call transfers instead |
|---|---|---|---|---|
| 150 | 0.10 USDC | $0.000027 | 4.1% | $0.0143 (3.5x more) |
| 10,000 | 10.00 USDC | $0.00000041 | 0.04% | $0.95 (234x more) |

A gas spike scales both sides the same, so the ratio holds; at 10x gas an unpinned settle of circuit 1 is still about 4 cents a day.
Earlier measurements: V1 mainnet settle 2,781,861 gas (tx 0x1edebaed…29a6b); V2 mainnet settle 2,755,922 gas (V2 table below).
The gas oracle behind the paywall recomputes the dollar figures live on every paid call (`cost.tapebillSettle.usd`).

## Range per buyer per period

| Terms | Circuit output | unit | Max per buyer per day |
|---|---|---|---|
| V1 (1 Dec) | 24 bits | 1 micro-USDC | 16.77 USDC |
| V2 terms 0 (live) | 24 bits | 1 | 16.77 USDC |
| V2/V3 terms 1 (live, same circuit) | 24 bits | 1,000 (0.001 USDC) | **16,777 USDC** |
| V3 terms 2 (circuit 8, live) | 24 bits | 1,000 | 16,777 USDC (its own cap: 2 USDC) |
| V2 + a 32-bit circuit (`terms.py wide32`, tested) | 32 bits | 1 | 4,294 USDC |
| V2 + a 32-bit circuit, unit 1,000 | 32 bits | 1,000 | 4.29M USDC |

`settler.maxPerPeriod(termsId)` returns the ceiling on chain. Usage stays 16 bits (65,535 calls per buyer per day per terms id);
that is what keeps the exhaustive check over every input possible.

## Use it from a buyer agent (x402-style)

```js
import { paidFetch } from 'tapebill';                 // gateway/ in this repo: package "tapebill", exports ./buyer ./gateway ./settle
import { privateKeyToAccount } from 'viem/accounts';
const account = privateKeyToAccount(process.env.AGENT_KEY);
const res = await paidFetch('https://tapebill-api.swiftbotlab.workers.dev/api/gas', { account, rpc: 'https://rpc.xlayer.tech', maxPerCall: 5000n, chainId: 196 });
console.log(res.status, await res.json());           // 200 + data + billing { usage, cumulativeAmount, unsettled }
```

Install (not on npm yet): clone the repo, then `npm i ./tapebill/gateway` in your project. A provider puts its own API behind the
same core with `createGateway({ rpc, settler, termsId, chainId, store, resources })` from `tapebill/gateway` (Node or Workers).

## Repository

| Path | What |
|---|---|
| `circuit/terms.py` | Price-terms compiler: free quota, tiers, cap -> NAND netlist (24- or 32-bit output; constant folding, CSD constant multipliers, dead-gate pruning) and the reference formula; presets `demo`, `wide` (unit 1,000), `wide32` |
| `circuit/test_terms.py` | 30 random price lists (24- and 32-bit), each checked on all 65,536 usages |
| `circuit/test_buyer_js.mjs` | the in-browser buyer (`site/buyer.js`: keccak, secp256k1, EIP-712, no libraries) vs viem: 25 fresh keys, digests equal, signatures recover to the buyer, low-s |
| `circuit/test_compiler_js.mjs` | the in-browser compiler vs `terms.py` on 200 random price lists: same bytes; 42 also run exhaustively in JS |
| `sim/netlist.py`, `sim/chaincheck.py` | Netlist simulator and a read-only check that it equals the live `eval()` on X Layer circuits of 9 to 1,204 gates |
| `contracts/src/TapeBillSettlerV3.sol` | V2 + pinned prices (`price`, `evalPrice`, `pinnedPlusOne`), `settleBatch`, `depositFor`; the live settler |
| `contracts/src/TapeBillSettlerV2.sol` | Terms (circuit, unit, 24/32-bit), gas-capped `quote()`, `maxPerPeriod()`, deposits, EIP-712 vouchers that sign the amount, `settle`, delayed withdrawals |
| `contracts/src/TapeBillSettler.sol` | V1, live since 1 Dec (kept for its receipts) |
| `contracts/test/` | 64 Foundry tests (V1 16, V2 19, V3 29) incl. fuzzed `quote()` == formula for all four compiled circuits, pins == circuit, batch all-or-nothing, wrong-price and high-s vouchers refused; `ForkV3.t.sol` runs the real processor on a mainnet fork |
| `contracts/script/`, `run-*.sh` | Mainnet tapeouts (circuits 1 and 2), V1, V2 and V3 deploy scripts (refuse any chain but 196 and any quote that differs from the formula) |
| `gateway/` | Package `tapebill`: 402 core (`core.mjs`), Node server, buyer client (`buyer.mjs`), provider settle (`settle.mjs`), gas oracle, `poc.mjs`, `live-run.mjs`, `live-run-v3.mjs`, local `e2e.sh` |
| `worker/` | The public endpoint: Cloudflare Worker + Durable Object around the same core; one gateway per terms id (`/t/<id>/...`) |
| `site/index.html` | The public page: live `quote()`, live 402 from the gateway, receipt checks, no build step |

## Run the tests

Needs Foundry (forge, anvil, cast), Python 3.10+ and Node 20+.

```sh
cd contracts && forge test                    # 64 tests (V1 16 + V2 19 + V3 29)
XLAYER_FORK_RPC=https://rpc.xlayer.tech forge test --match-contract ForkV3 -vv   # real processor on a fork: tapeout circuit 2, V3 settle gas
cd circuit && python3 test_terms.py           # 30 random price lists x 65,536 usages; python3 terms.py demo|wide|wide32|inference
node circuit/test_compiler_js.mjs 200          # in-browser compiler == terms.py, byte for byte
node circuit/test_buyer_js.mjs                # in-browser buyer signatures == viem (run after gateway npm ci)
cd gateway && npm ci && bash e2e.sh           # local anvil: 103 calls, replay 409, settle 103/6000, then poc.mjs vs the local gateway
cd gateway && npm run poc                     # the live mainnet endpoint, read-only, fresh key, no funds
```

Results on 7 Dec 2026: 64/64 forge tests (+ the fork test on the real processor); 30/30 term sets exhaustive OK (362 to 3,483 gates); 200/200 JS = Python netlists; `E2E GREEN: settled usage 103, paid 6000`;
`poc.mjs` 11/11 against the local gateway and against the live endpoint, for terms 0 and for terms 2 (`/t/2`).

## Who it is for, and how it makes money

- **Providers** of per-call APIs sold to agents (market data, inference, scraping, checks) who want buyers to accept their bill
  without a support ticket. They publish one circuit id instead of a pricing page, and get vouchers that already say the amount.
- **Buyer agents and their owners**, who get a spending rule they can verify before signing, and a deposit they can withdraw
  after a one-day delay that still covers calls already served.
- **Revenue:** 0.3% of every settled amount goes to the protocol (`FEE_BPS = 30`, visible in both settles above). Price circuits are
  shared public objects: one well-tested "free quota, tiers, cap" circuit serves many providers, at different scales via `unit`.

## How it relates to verification protocols

Projects such as Overclock verify big circuits off chain with bonds and a dispute game. TapeBill sits one layer up: it is the
product that moves money on a circuit's output (a price list, metered per call, settled in USDC). The two fit together; a priced
service could use a verified circuit as its price list.

## Limits, stated plainly

- Traction: one provider (us), and our own test buyer. Two settled vouchers on mainnet (150 calls on V1 on 1 Dec, 139 calls
  through the public gateway on V2 on 7 Dec). No outside users yet.
- A price circuit takes 16 bits of usage: 65,535 calls per buyer per day per terms id.
- The provider carries the risk of calls served but not yet settled; the gateway serves only while the deposit covers them.
- Gas is paid in OKB by the provider at settle; at today's 0.02 gwei that is $0.0041 per buyer per day. A gas spike scales it.
- The 0.3% fee and the fee address are fixed at deploy. The contracts are not audited.
- The demo gateway serves a small gas oracle; it is not rate-limited beyond Cloudflare's own limits.

## Built for

X Layer "Build X: TapeOut Accelerate" (OKX x TapeOut). Built from scratch during the event, 25 Nov to 7 Dec 2026: netlist decoding,
the simulator, the compiler, the settlers, the gateway, the mainnet tapeout and settlements. By Swift Bot Labs. MIT licence.
