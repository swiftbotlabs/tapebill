// Cross-check: the in-browser compiler (site/compiler.js) must emit byte-identical netlists to circuit/terms.py.
// node circuit/test_compiler_js.mjs [count]   (needs python3)
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const here = path.dirname(fileURLToPath(import.meta.url));
new Function(readFileSync(path.join(here, "../site/compiler.js"), "utf8"))();
const C = globalThis.TapeBillCompiler;
let seed = 12345; const rnd = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
const pick = (a) => a[rnd(a.length)];
const sets = [];
for (const p of ["demo", "wide", "wide32"]) sets.push(p);
const N = +(process.argv[2] || 40);
while (sets.length < N) {
  const nbits = pick([24, 24, 32]);
  const nt = 1 + rnd(4);
  const tiers = [];
  for (let i = 0; i < nt; i++) {
    const price = pick([1, 2, 5, 10, 25, 50, 100, 250, 1000, 1500, 2000, 2500, 3000, 7, 333, 12345, 20000, 65536]) * (1 + rnd(3));
    const t = { unit_price: price };
    if (i < nt - 1) t.length = pick([1, 10, 100, 500, 1000, 4000, 30000]) + rnd(50);
    tiers.push(t);
  }
  const max = nbits === 24 ? 2 ** 24 - 1 : 2 ** 32 - 1;
  const terms = { name: "r" + sets.length, amount_bits: nbits, free: pick([0, 0, 10, 100, 1000, 60000]) + rnd(5), tiers, cap: 1 + rnd(max) };
  try { C.validate(terms); sets.push(terms); } catch { /* out of range: skip */ }
}
const py = `
import json, sys
sys.path.insert(0, ${JSON.stringify(here)})
import terms as T
out = []
for s in json.load(sys.stdin):
    t = T.PRESETS[s] if isinstance(s, str) else s
    nl, _, _ = T.compile_terms(t)
    out.append(nl.hex())
print(json.dumps(out))`;
const pyHex = JSON.parse(execFileSync("python3", ["-c", py], { input: JSON.stringify(sets), maxBuffer: 1 << 28 }).toString());
const PRE = { demo: null, wide: null, wide32: null };
// presets in JS form
PRE.demo = { name: "demo-market-data-v1", free: 100, tiers: [{ length: 1000, unit_price: 2000 }, { length: 4000, unit_price: 1500 }, { unit_price: 1000 }], cap: 10_000_000 };
PRE.wide = { name: "wholesale-unit1000-v1", unit: 1000, free: 0, tiers: [{ length: 10000, unit_price: 50 }, { unit_price: 30 }], cap: 2_500_000 };
PRE.wide32 = { name: "pro-32bit-v1", amount_bits: 32, free: 1000, tiers: [{ unit_price: 20000 }], cap: 1_000_000_000 };
let fail = 0, ex = 0;
sets.forEach((s, i) => {
  const t = typeof s === "string" ? PRE[s] : s;
  const r = C.compile(t);
  const same = C.hex(r.netlist) === pyHex[i];
  let chk = "";
  if (i < 3 || i % 5 === 0) { const e = C.checkExhaustive(r.netlist, t, r.nOut); ex++; chk = e.bad ? ` EXHAUSTIVE ${e.bad} BAD ${JSON.stringify(e.first)}` : " exhaustive ok"; if (e.bad) fail++; }
  if (!same) fail++;
  console.log(`${String(i).padStart(3)} ${(typeof s === "string" ? s : s.name).padEnd(8)} gates ${String(r.gates).padStart(5)} ${same ? "same bytes" : "DIFFERENT"}${chk}`);
});
const liveHex = readFileSync(path.join(here, "demo-market-data-v1.netlist.hex"), "utf8").trim();
const demoSame = C.hex(C.compile(PRE.demo).netlist) === liveHex;
console.log("demo terms -> the netlist taped out as circuit 1 (demo-market-data-v1.netlist.hex):", demoSame ? "same bytes" : "DIFFERENT");
if (!demoSame) fail++;
console.log(fail ? `${fail} FAILED` : `ALL ${sets.length} SAME BYTES AS terms.py; ${ex} exhaustive checks ok`);
process.exit(fail ? 1 : 0);
