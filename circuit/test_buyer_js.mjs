// Cross-check the in-browser buyer (site/buyer.js) against viem: keccak, address derivation, EIP-712 digest, low-s signatures
// that recover to the buyer, and the gateway's own decodeVoucher. node circuit/test_buyer_js.mjs  (needs gateway/node_modules)
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
const gw = path.join(here, "../gateway");
const { keccak256, toBytes, recoverTypedDataAddress, hashTypedData, parseSignature } = await import(path.join(gw, "node_modules/viem/_esm/index.js"));
const { VOUCHER_TYPES, decodeVoucher } = await import(path.join(gw, "lib.mjs"));
new Function(readFileSync(path.join(here, "../site/buyer.js"), "utf8"))();
const B = globalThis.TapeBillBuyer;
let fail = 0;
const ok = (c, m) => { if (!c) { fail++; console.log("FAIL", m); } };
for (const s of ["", "abc", "x".repeat(135), "x".repeat(136), "y".repeat(137), "z".repeat(500)]) ok("0x" + B.hex(B.keccak256(new TextEncoder().encode(s))) === keccak256(toBytes(s)), "keccak len " + s.length);
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const SETTLER = "0x88cd4B0cB5CDc1df23088C83b15CfA51cbA29976";
for (let i = 0; i < 25; i++) {
  const buyer = B.newBuyer();
  const offer = { termsId: "0", period: 20794 + i, nextUsage: String(1 + i * 7), cumulativeQuote: String(i * 1234567), domain: { name: "TapeBill", version: "2", chainId: 196, verifyingContract: SETTLER } };
  const deadline = 1765000000 + i;
  const v = decodeVoucher(buyer.voucher(offer, deadline));
  const message = { termsId: 0n, buyer: v.buyer, period: v.period, usage: BigInt(v.usage), amount: BigInt(v.amount), deadline: BigInt(v.deadline) };
  const dom = { name: "TapeBill", version: "2", chainId: 196, verifyingContract: SETTLER };
  ok("0x" + B.hex(B.voucherDigest({ ...dom, chainId: 196n }, message)) === hashTypedData({ domain: dom, types: VOUCHER_TYPES, primaryType: "Voucher", message }), "digest " + i);
  const rec = await recoverTypedDataAddress({ domain: dom, types: VOUCHER_TYPES, primaryType: "Voucher", message, signature: v.signature });
  ok(rec === buyer.address, `recover ${i}: ${rec} vs ${buyer.address}`);
  const sig = parseSignature(v.signature);
  ok(BigInt(sig.s) <= N / 2n, "low-s " + i);
}
console.log(fail ? `${fail} FAILED` : "BUYER JS OK: keccak x6, 25 fresh keys: EIP-712 digest = viem, signature recovers to the buyer, low-s, decodeVoucher accepts");
process.exit(fail ? 1 : 0);
