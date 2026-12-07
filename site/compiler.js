/* TapeBill price-list compiler, in the browser. A line-by-line port of circuit/terms.py (constant folding, CSD multipliers,
   prune, finish_bits) + a 32-way bit-parallel simulator for the exhaustive check. Same input -> byte-identical netlist
   (tested against the Python compiler on random terms: circuit/test_compiler_js.mjs). No keys, no network, no writes. */
(function (root) {
  "use strict";
  const USAGE_BITS = 16;
  // A "bit" is 0 or 1 (a constant) or a live signal index >= 2 (0 and 1 are also the constant signal indices).
  const isC = (x) => x === 0 || x === 1;
  const bitLength = (v) => { let n = 0; while (v >= 1) { v = Math.floor(v / 2); n++; } return n; };
  const bl = (v) => Math.max(1, bitLength(v));
  const bitOf = (k, i) => Math.floor(k / 2 ** i) % 2;
  const pad = (xs, w) => { const o = xs.slice(0, w); while (o.length < w) o.push(0); return o; };
  const gcd = (a, b) => { while (b) { [a, b] = [b, a % b]; } return a; };

  function Builder(nIn) {
    this.nIn = nIn; this.els = []; this.next = 2 + nIn; this.memo = new Map();
  }
  const B = Builder.prototype;
  B.inp = function (i) { return 2 + i; };
  B.nand = function (a, b) { this.els.push([a, b]); this.next += 1; return this.next - 1; };
  B.NAND = function (a, b) {
    if (a === 0 || b === 0) return 1;
    if (a === 1 && b === 1) return 0;
    if (a === 1) return this.NOT(b);
    if (b === 1) return this.NOT(a);
    const key = "n" + Math.min(a, b) + "," + Math.max(a, b);
    if (!this.memo.has(key)) this.memo.set(key, this.nand(a, b));
    return this.memo.get(key);
  };
  B.NOT = function (a) {
    if (isC(a)) return 1 - a;
    const key = "t" + a;
    if (!this.memo.has(key)) {
      const s = this.nand(a, a);
      this.memo.set(key, s);
      this.memo.set("t" + s, a);
    }
    return this.memo.get(key);
  };
  B.AND = function (a, b) { return this.NOT(this.NAND(a, b)); };
  B.OR = function (a, b) { return this.NAND(this.NOT(a), this.NOT(b)); };
  B.XOR = function (a, b) {
    if (isC(a) && isC(b)) return a ^ b;
    if (a === 0) return b;
    if (b === 0) return a;
    if (a === 1) return this.NOT(b);
    if (b === 1) return this.NOT(a);
    if (a === b) return 0;
    const t = this.NAND(a, b);
    return this.NAND(this.NAND(a, t), this.NAND(b, t));
  };
  B.MUX = function (sel, a, b) { // sel ? b : a
    if (sel === 0) return a;
    if (sel === 1) return b;
    if (a === b) return a;
    if (a === 0 && b === 1) return sel;
    if (a === 1 && b === 0) return this.NOT(sel);
    return this.NAND(this.NAND(a, this.NOT(sel)), this.NAND(b, sel));
  };
  B.fullAdd = function (a, b, c) {
    if (!isC(a) && !isC(b) && !isC(c)) {
      const t1 = this.NAND(a, b), t2 = this.NAND(a, t1), t3 = this.NAND(b, t1), s1 = this.NAND(t2, t3);
      const t4 = this.NAND(s1, c), t5 = this.NAND(s1, t4), t6 = this.NAND(c, t4);
      return [this.NAND(t5, t6), this.NAND(t1, t4)];
    }
    const s1 = this.XOR(a, b);
    const s = this.XOR(s1, c);
    const carry = this.OR(this.AND(a, b), this.AND(s1, c));
    return [s, carry];
  };
  B.sub = function (xs, ys, w) {
    xs = pad(xs, w); ys = pad(ys, w);
    const out = []; let c = 1;
    for (let i = 0; i < w; i++) { const r = this.fullAdd(xs[i], this.NOT(ys[i]), c); out.push(r[0]); c = r[1]; }
    return out;
  };
  B.add = function (xs, ys, w) {
    xs = pad(xs, w); ys = pad(ys, w);
    const out = []; let c = 0;
    for (let i = 0; i < w; i++) { const r = this.fullAdd(xs[i], ys[i], c); out.push(r[0]); c = r[1]; }
    return out;
  };
  B.subConst = function (xs, k, w) {
    xs = pad(xs, w);
    const out = []; let c = 1;
    for (let i = 0; i < w; i++) { const r = this.fullAdd(xs[i], 1 - bitOf(k, i), c); out.push(r[0]); c = r[1]; }
    return [out, this.NOT(c)];
  };
  B.geConst = function (xs, k, w) { return this.NOT(this.subConst(xs, k, w)[1]); };
  function csd(k) {
    const out = []; let i = 0;
    while (k) {
      if (k % 2) { const d = 2 - (k % 4); out.push([i, d]); k -= d; }
      k /= 2; i++;
    }
    return out;
  }
  B.mulConst = function (xs, k, w) {
    const digits = csd(k);
    let acc = new Array(w).fill(0);
    const sh = (i) => new Array(i).fill(0).concat(xs);
    for (const [i, d] of digits) if (d > 0) acc = this.add(acc, sh(i), w);
    for (const [i, d] of digits) if (d < 0) acc = this.sub(acc, sh(i), w);
    return acc;
  };
  B.clampConst = function (xs, k, w) {
    const over = this.geConst(xs, k + 1, w);
    const p = pad(xs, w);
    return p.map((a, i) => this.MUX(over, a, bitOf(k, i)));
  };
  B.finishBits = function (bits) {
    let one = null;
    if (bits.some(isC)) { const t = this.nand(2, 2); one = this.nand(2, t); }
    const pre = bits.map((b) => (b === 1 ? this.nand(one, one) : b === 0 ? one : this.nand(b, b)));
    for (const p of pre) { this.els.push([p, p]); this.next += 1; }
    return prune(this.els, this.nIn, bits.length);
  };

  function prune(els, nIn, nOut) {
    const base = 2 + nIn;
    const live = new Uint8Array(base + els.length);
    for (let s = base + els.length - nOut; s < base + els.length; s++) live[s] = 1;
    for (let k = els.length - 1; k >= 0; k--) if (live[base + k]) { live[els[k][0]] = 1; live[els[k][1]] = 1; }
    const idx = new Int32Array(base + els.length);
    for (let i = 0; i < base; i++) idx[i] = i;
    const out = [];
    for (let k = 0; k < els.length; k++) if (live[base + k]) {
      idx[base + k] = base + out.length;
      out.push([idx[els[k][0]], idx[els[k][1]]]);
    }
    return out;
  }

  function encode(gates) { // opcode 0x00 NAND, a:u24, b:u24 big-endian
    const nl = new Uint8Array(gates.length * 7);
    gates.forEach(([a, b], g) => {
      const o = g * 7;
      nl[o + 1] = a >> 16; nl[o + 2] = (a >> 8) & 255; nl[o + 3] = a & 255;
      nl[o + 4] = b >> 16; nl[o + 5] = (b >> 8) & 255; nl[o + 6] = b & 255;
    });
    return nl;
  }

  function amountRef(usage, terms) {
    const b = Math.max(usage - terms.free, 0);
    let total = 0, start = 0;
    for (const t of terms.tiers) {
      const L = t.length == null ? null : t.length;
      const u = L === null ? Math.max(b - start, 0) : Math.min(Math.max(b - start, 0), L);
      total += u * t.unit_price;
      if (L === null) break;
      start += L;
    }
    return Math.min(total, terms.cap);
  }

  function validate(terms) {
    const int = (v) => Number.isSafeInteger(v) && v >= 0;
    const nbits = terms.amount_bits == null ? 24 : terms.amount_bits;
    if (nbits !== 24 && nbits !== 32) throw new Error("output width must be 24 or 32 bits");
    if (!int(terms.free) || terms.free > 65535) throw new Error("free calls must be 0 to 65,535");
    if (!Array.isArray(terms.tiers) || terms.tiers.length < 1 || terms.tiers.length > 8) throw new Error("1 to 8 tiers");
    terms.tiers.forEach((t, i) => {
      if (!int(t.unit_price) || t.unit_price < 1 || t.unit_price > 2 ** 24) throw new Error(`tier ${i + 1}: price must be 1 to 16,777,216 units`);
      const last = i === terms.tiers.length - 1;
      if (!last && !(int(t.length) && t.length >= 1)) throw new Error(`tier ${i + 1}: only the last tier may be open-ended`);
      if (t.length != null && !(int(t.length) && t.length >= 1 && t.length <= 65535)) throw new Error(`tier ${i + 1}: length must be 1 to 65,535`);
    });
    if (!int(terms.cap) || terms.cap < 1 || terms.cap >= 2 ** nbits) throw new Error(`cap must be 1 to ${(2 ** nbits - 1).toLocaleString("en-US")} units for a ${nbits}-bit output`);
    if (amountRef(65535, { ...terms, cap: 2 ** 52 }) >= 2 ** 40) throw new Error("uncapped total too large (keep 65,535 calls under 2^40 units)");
    return nbits;
  }

  function compile(terms) {
    const nbits = validate(terms);
    const b = new Builder(USAGE_BITS);
    const u = []; for (let i = 0; i < USAGE_BITS; i++) u.push(b.inp(i));
    const umax = 2 ** USAGE_BITS - 1;
    const [diff, neg] = b.subConst(u, terms.free, USAGE_BITS);
    const bmax = Math.max(umax - terms.free, 0);
    const billable = diff.map((d) => b.MUX(neg, d, 0)).slice(0, bl(bmax));
    let g = 0; for (const t of terms.tiers) g = gcd(g, t.unit_price);
    const capScaledFirst = terms.cap % g === 0;
    let total = [0], tmax = 0, start = 0;
    for (const t of terms.tiers) {
      let part;
      if (start) { const [d, n] = b.subConst(billable, start, billable.length); part = d.map((x) => b.MUX(n, x, 0)); }
      else part = billable.slice();
      let pmax = Math.max(bmax - start, 0);
      if (t.length != null) {
        if (pmax > t.length) part = b.clampConst(part, t.length, part.length);
        pmax = Math.min(pmax, t.length); start += t.length;
      }
      part = part.slice(0, bl(pmax));
      const k = t.unit_price / g;
      const prodMax = pmax * k;
      const prod = b.mulConst(part, k, bl(prodMax));
      tmax += prodMax;
      total = b.add(total, prod, bl(tmax));
    }
    let out;
    if (capScaledFirst) {
      const capk = terms.cap / g;
      if (tmax > capk) { total = b.clampConst(total, capk, total.length); tmax = capk; }
      total = b.mulConst(total, g, bl(tmax * g)); tmax *= g;
      out = total;
    } else {
      total = b.mulConst(total, g, bl(tmax * g)); tmax *= g;
      out = tmax > terms.cap ? b.clampConst(total, terms.cap, total.length) : total;
    }
    out = pad(out, nbits);
    const gates = b.finishBits(out);
    return { netlist: encode(gates), gates: gates.length, nIn: USAGE_BITS, nOut: nbits };
  }

  // Evaluate the netlist for all 65,536 usages, 32 at a time (one bit lane per usage), and compare with the formula.
  function checkExhaustive(nl, terms, nOut) {
    const G = nl.length / 7, base = 2 + USAGE_BITS, N = base + G;
    const A = new Int32Array(G), Bb = new Int32Array(G);
    for (let g = 0; g < G; g++) {
      const o = g * 7;
      if (nl[o] !== 0) throw new Error("not a NAND-only netlist");
      A[g] = (nl[o + 1] << 16) | (nl[o + 2] << 8) | nl[o + 3];
      Bb[g] = (nl[o + 4] << 16) | (nl[o + 5] << 8) | nl[o + 6];
      if (A[g] >= base + g || Bb[g] >= base + g) throw new Error("gate reads a later signal");
    }
    const sig = new Int32Array(N);
    let bad = 0, first = null;
    for (let chunk = 0; chunk < 2048; chunk++) {
      sig[0] = 0; sig[1] = -1;
      for (let i = 0; i < USAGE_BITS; i++) {
        let v = 0;
        for (let lane = 0; lane < 32; lane++) if (((chunk * 32 + lane) >> i) & 1) v |= 1 << lane;
        sig[2 + i] = v;
      }
      for (let g = 0; g < G; g++) sig[base + g] = ~(sig[A[g]] & sig[Bb[g]]);
      for (let lane = 0; lane < 32; lane++) {
        let got = 0;
        for (let j = 0; j < nOut; j++) if ((sig[N - nOut + j] >>> lane) & 1) got += 2 ** j;
        const x = chunk * 32 + lane, want = amountRef(x, terms);
        if (got !== want) { bad++; if (!first) first = { usage: x, got, want }; }
      }
    }
    return { bad, first };
  }

  const hex = (nl) => Array.from(nl, (x) => x.toString(16).padStart(2, "0")).join("");
  root.TapeBillCompiler = { compile, checkExhaustive, amountRef, validate, hex, USAGE_BITS };
})(typeof window !== "undefined" ? window : globalThis);
