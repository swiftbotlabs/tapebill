# TapeBill

**Pay-per-call invoices that a buyer's agent can check on chain before it pays: the price list is a TapeOut circuit on X Layer.**

![TapeBill verify page at 390 px](docs/site-390.png)

> [!NOTE]
> Live on X Layer mainnet since 1 Dec 2026. The price circuit is taped out on a live TapeOut processor, the settlement contract calls
> that circuit's `eval()` to decide how much moves, and one real paid call has settled. Every hash below links to the OKX X Layer explorer.

## The problem

APIs sold per call to AI agents (x402-style "402 Payment Required" services) send the buyer a number and expect it to be paid.
The buyer's agent cannot tell whether that number follows the price list it agreed to: free quota, volume tiers, a monthly cap.
Today it either trusts the seller's meter or re-implements the seller's pricing in its own code, and the two drift apart.
Disputes end in screenshots.

## How TapeBill works

1. **Price terms become a circuit.** `circuit/terms.py` compiles a price list (free calls, tiers, cap) into a NAND-only netlist:
   16 bits of usage in, 24 bits of amount out. The demo terms below compile to **1,143 NAND gates**.
2. **The circuit is taped out on TapeOut.** It lives on a live X Layer processor (ICAT-Flame Chip) as circuit id 1. Anyone can run it
   with the processor's read-only `eval()`.
3. **`quote()` is the invoice.** `TapeBillSettler.quote(termsId, usage)` packs the usage into bits, calls `eval()` with a gas cap and
   returns the amount. It is free to call from any wallet, agent or page.
4. **Vouchers, not per-call transfers.** The buyer deposits USDC once and signs a cumulative EIP-712 voucher per call
   (`termsId, buyer, period, usage, deadline`). The HTTP 402 gateway checks the signature, the usage count and that the deposit covers
   `quote(usage) - paid` before it serves.
5. **The buyer checks before it signs.** `gateway/buyer.mjs` re-reads `quote()` from the chain itself and refuses a gateway quote that
   differs, or a single call dearer than its own `maxPerCall`.
6. **Settle once a day.** The provider sends the latest voucher. The contract calls the circuit again, pays
   `quote(usage) - alreadyPaid` to the provider minus a 0.3% protocol fee, and records the period. Older vouchers can't be replayed.

Demo terms (`demo-market-data-v1`, a market-data API): first 100 calls a day free, then 0.002 USDC per call for 1,000 calls,
0.0015 for the next 4,000, 0.001 beyond, capped at 10 USDC per day.

## Live on X Layer mainnet (chain 196)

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

Check it yourself, no wallet needed:

```sh
cast call 0x769D911D51B8A1d2Cb7E229024C2A7C47116DA6C "quote(uint256,uint256)(uint256)" 0 1234 --rpc-url https://rpc.xlayer.tech
# 2201000 micro-USDC = 2.201 USDC: 100 calls free, 1,000 at 0.002, 134 at 0.0015
```

Live `quote()` against the Python reference formula on 4 Dec 2026, all equal:

| usage | 0 | 100 | 101 | 150 | 250 | 1,100 | 1,234 | 5,100 | 5,101 | 20,000 | 65,535 |
|---|---|---|---|---|---|---|---|---|---|---|---|
| USDC | 0 | 0 | 0.002 | 0.1 | 0.3 | 2.0 | 2.201 | 8.0 | 8.001 | 10 (cap) | 10 (cap) |

## Repository

| Path | What |
|---|---|
| `circuit/terms.py` | Price-terms compiler: free quota, any number of tiers, cap -> NAND netlist (constant folding, CSD constant multipliers, dead-gate pruning) and the reference formula |
| `sim/netlist.py`, `sim/chaincheck.py` | Netlist simulator and a read-only check that it equals the live `eval()` on 6 existing X Layer circuits of 9 to 1,204 gates (`sim/chaincheck.json`) |
| `contracts/src/TapeBillSettler.sol` | Terms registry, gas-capped `quote()`, deposits, EIP-712 cumulative vouchers, `settle`, delayed withdrawals |
| `contracts/test/TapeBill.t.sol` | 16 Foundry tests, run against the compiled netlist through a Solidity NAND interpreter with the same semantics as `eval()` |
| `contracts/script/` | Mainnet tapeout + deploy scripts (refuse any chain but 196 and any quote that differs from the formula) |
| `gateway/` | HTTP 402 gateway (`server.mjs`), buyer client (`buyer.mjs`), provider settlement (`settle.mjs`), end-to-end run (`e2e.sh`) |
| `site/index.html` | The public page: live `quote()` and receipt checks from the browser, no build step, no external scripts |
| `fork/rehearse.py` | Mainnet-fork rehearsal of mint + tapeout + `eval()` (`fork/rehearsal.json`); `deployments/196-fork.json` and `deployments/fork-rehearsal/` are fork results, not mainnet |

## Run the tests

Needs Foundry (forge, anvil, cast), Python 3.10+ and Node 20+.

```sh
# 1. Contracts: 16 tests incl. a fuzz test that quote() equals the formula
cd contracts && forge test

# 2. Compiler: 30 random price lists, each checked on all 65,536 usages
cd circuit && python3 test_terms.py

# 3. Gateway end to end on a local anvil: 103 calls (100 free, 3 paid), replayed voucher -> 409,
#    lying gateway -> refused by the buyer, one settle, chain shows usage 103 / paid 6000
cd gateway && npm ci && bash e2e.sh

# 4. Optional, read-only, needs internet: simulator vs live eval() on X Layer circuits
cd sim && python3 chaincheck.py
```

Results on 4 Dec 2026: 16/16 forge tests pass; 30/30 term sets exhaustive OK (586 to 3,923 gates); `E2E GREEN: settled usage 103, paid 6000`.

## Who it is for, and how it makes money

- **Providers** of per-call APIs sold to agents (market data, inference, scraping, checks) who want buyers to accept their bill
  without a support ticket. They publish one circuit id instead of a pricing page.
- **Buyer agents and their owners**, who get a spending rule they can verify before signing, and a deposit they can withdraw
  after a one-day delay that still covers calls already served.
- **Revenue:** 0.3% of every settled amount goes to the protocol (`FEE_BPS = 30`, visible in the settle above). Price circuits are
  shared public objects: one well-tested "100 free, then tiers, cap" circuit can serve many providers.

## Limits, stated plainly

- One provider, one price list and one settled voucher (150 calls, 0.1 USDC) on mainnet so far. That proves the path; it is not traffic.
- The 402 gateway has only run against a local anvil chain. The mainnet voucher was signed and settled by the Foundry script.
- A price circuit takes 16 bits of usage (65,535 calls per buyer per day) and returns 24 bits (at most 16.77 USDC per day).
  Bigger plans need a wider circuit.
- `eval()` of the 1,143-gate circuit costs about 2.67M gas, so `settle` costs about 2.78M gas (about 0.00006 OKB at 0.02 gwei).
  That is why settlement is one transaction per buyer per day, not per call.
- The provider carries the risk of calls served but not yet settled; the gateway serves only while the deposit covers them.
- The gateway keeps vouchers in a JSON file and runs as one process.
- The 0.3% fee and the fee address are fixed at deploy. The contracts are not audited.
- The settler accepts any ERC-20 at deploy; the live one uses USDC on X Layer (a source comment still says USDT0).

## Built for

X Layer "Build X: TapeOut Accelerate" (OKX x TapeOut). Built from scratch during the event, 25 Nov to 4 Dec 2026: netlist decoding,
the simulator, the compiler, the settler, the gateway, the mainnet tapeout and settlement. By Swift Bot Labs. MIT licence.
