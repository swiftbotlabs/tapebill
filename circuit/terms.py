#!/usr/bin/env python3
"""TapeBill terms compiler: a provider's price terms -> one NAND-only TapeOut netlist.

The circuit takes the period's usage (number of calls, 16 bits) and outputs the amount due (24 or 32 bits, LSB first, the
on-chain eval() packing), counted in the terms' `unit` of token base units (default 1 = micro-USDC; TapeBillSettlerV2 multiplies
the circuit output by the unit registered with the terms, so unit 1,000 with 24 bits covers up to 16,777 USDC per period). The terms are baked in as constants, so each provider's terms are ONE public circuit id that anyone can
eval() for free to recompute any invoice:

    amount = min(cap, sum over tiers of unit_price_i * clamp(usage - free - start_i, 0, length_i))

Constants are folded at build time (a bit that is a known 0/1 never becomes a gate), which keeps the circuit small.

    python3 terms.py demo          # build the demo terms, print gate count, test exhaustively (all 65,536 usages)
    python3 terms.py wide|wide32|inference   # the wide-range examples, the lean circuit 2 (unit 1000 / 32-bit output); or a path to a terms JSON file
"""
import json, sys, os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "sim"))
import netlist as N

USAGE_BITS, AMOUNT_BITS = 16, 24


class C(N.Builder):
    """Builder with constant folding: a 'bit' is either 0, 1 (python ints, constants) or ('s', index) for a live signal."""

    def __init__(self, n_in):
        super().__init__(n_in)
        self._memo = {}

    def s(self, i):
        return ("s", i)

    def NAND(self, a, b):
        if a == 0 or b == 0: return 1
        if a == 1 and b == 1: return 0
        if a == 1: return self.NOT(b)
        if b == 1: return self.NOT(a)
        key = ("nand",) + tuple(sorted([a[1], b[1]]))
        if key not in self._memo:
            self._memo[key] = ("s", self.nand(a[1], b[1]))
        return self._memo[key]

    def NOT(self, a):
        if a in (0, 1): return 1 - a
        key = ("not", a[1])
        if key not in self._memo:
            self._memo[key] = ("s", self.nand(a[1], a[1]))
            self._memo[("not", self._memo[key][1])] = a  # double negation folds away
        return self._memo[key]

    def AND(self, a, b): return self.NOT(self.NAND(a, b))
    def OR(self, a, b): return self.NAND(self.NOT(a), self.NOT(b))

    def XOR(self, a, b):
        if a in (0, 1) and b in (0, 1): return a ^ b
        if a == 0: return b
        if b == 0: return a
        if a == 1: return self.NOT(b)
        if b == 1: return self.NOT(a)
        if a == b: return 0
        t = self.NAND(a, b)
        return self.NAND(self.NAND(a, t), self.NAND(b, t))

    def MUX(self, sel, a, b):
        """sel ? b : a"""
        if sel == 0: return a
        if sel == 1: return b
        if a == b: return a
        if a == 0 and b == 1: return sel
        if a == 1 and b == 0: return self.NOT(sel)
        return self.NAND(self.NAND(a, self.NOT(sel)), self.NAND(b, sel))

    def full_add(self, a, b, c):
        consts = [x for x in (a, b, c) if x in (0, 1)]
        if not consts:  # the classic 9-NAND full adder
            t1 = self.NAND(a, b); t2 = self.NAND(a, t1); t3 = self.NAND(b, t1); s1 = self.NAND(t2, t3)
            t4 = self.NAND(s1, c); t5 = self.NAND(s1, t4); t6 = self.NAND(c, t4)
            return self.NAND(t5, t6), self.NAND(t1, t4)
        s1 = self.XOR(a, b)
        s = self.XOR(s1, c)
        carry = self.OR(self.AND(a, b), self.AND(s1, c))
        return s, carry

    def sub(self, xs, ys, width):
        """xs - ys mod 2^width (callers make sure the result is not negative)."""
        xs = (list(xs) + [0] * width)[:width]; ys = (list(ys) + [0] * width)[:width]
        out, c = [], 1
        for a, b in zip(xs, ys):
            s, c = self.full_add(a, self.NOT(b), c)
            out.append(s)
        return out

    def add(self, xs, ys, width):
        xs = (list(xs) + [0] * width)[:width]; ys = (list(ys) + [0] * width)[:width]
        out, c = [], 0
        for a, b in zip(xs, ys):
            s, c = self.full_add(a, b, c)
            out.append(s)
        return out  # overflow dropped: widths are chosen so it cannot happen (checked by the tests)

    def sub_const(self, xs, k, width):
        """xs - k as (diff bits, negative flag), two's complement over width+1 bits."""
        kb = [(k >> i) & 1 for i in range(width)]
        out, c = [], 1  # x + ~k + 1
        for a, b in zip((list(xs) + [0] * width)[:width], kb):
            s, c = self.full_add(a, 1 - b, c)
            out.append(s)
        return out, self.NOT(c)  # no final carry <=> x < k

    def ge_const(self, xs, k, width):
        _, neg = self.sub_const(xs, k, width)
        return self.NOT(neg)

    @staticmethod
    def csd(k):
        """Canonical signed digits of k: [(shift, +1 or -1)], the fewest nonzero digits (fewest adders)."""
        out, i = [], 0
        while k:
            if k & 1:
                d = 2 - (k & 3)  # +1 if ...01, -1 if ...11
                out.append((i, d)); k -= d
            k >>= 1; i += 1
        return out

    def mul_const(self, xs, k, width):
        """x * k with shift-and-add/subtract over the signed digits of k (all partial sums stay >= 0 when added in this order)."""
        digits = self.csd(k)
        pos = [d for d in digits if d[1] > 0]; neg = [d for d in digits if d[1] < 0]
        acc = [0] * width
        for i, _ in pos:
            acc = self.add(acc, [0] * i + list(xs), width)
        for i, _ in neg:
            acc = self.sub(acc, [0] * i + list(xs), width)
        return acc

    def clamp_const(self, xs, k, width):
        """min(xs, k) for a constant k."""
        over = self.ge_const(xs, k + 1, width)
        kb = [(k >> i) & 1 for i in range(width)]
        return [self.MUX(over, a, b) for a, b in zip((list(xs) + [0] * width)[:width], kb)]

    def finish_bits(self, bits):
        """Make the outputs the LAST len(bits) signals (eval() reads the last nOut signals): one fresh gate per output bit."""
        # constants need a live signal to invert: x NAND (NOT x) = 1 for any input x
        one = ("s", self.nand(2, self.nand(2, 2))) if any(b in (0, 1) for b in bits) else None
        pre = []
        for b in bits:
            if b == 1: pre.append(self.nand(one[1], one[1]))  # constant 0 -> the final NOT gives 1
            elif b == 0: pre.append(one[1])  # final NOT(1) = 0
            else: pre.append(self.nand(b[1], b[1]))
        for p in pre:
            self.els.append(N.El(N.NAND, p, p)); self.next += 1
        return N.encode(prune(self.els, self.n_in, len(bits)))


def prune(els, n_in, n_out):
    """Drop every gate the outputs do not depend on (e.g. the unused difference bits of a comparison), then renumber."""
    base = 2 + n_in
    live = set(range(base + len(els) - n_out, base + len(els)))
    for k in range(len(els) - 1, -1, -1):
        if base + k in live:
            live.update((els[k].a, els[k].b))
    keep = [k for k in range(len(els)) if base + k in live]
    new_index = {i: i for i in range(base)}
    out = []
    for k in keep:
        e = els[k]
        new_index[base + k] = base + len(out)
        out.append(N.El(N.NAND, new_index[e.a], new_index[e.b]))
    return out


def amount_ref(usage, terms):
    """The reference formula, in plain Python: what the circuit must equal for every input."""
    b = max(usage - terms["free"], 0)
    total, start = 0, 0
    for t in terms["tiers"]:
        length = t.get("length")
        units = max(b - start, 0) if length is None else min(max(b - start, 0), length)
        total += units * t["unit_price"]
        if length is None: break
        start += length
    return min(total, terms["cap"])


def amount_bits(terms):
    """Output width of the price circuit: 24 (default, the live demo) or 32 bits."""
    n = int(terms.get("amount_bits", AMOUNT_BITS))
    assert n in (24, 32), "amount_bits must be 24 or 32"
    return n


def compile_terms(terms):
    for t in terms["tiers"][:-1]:
        assert t.get("length"), "only the last tier may be open-ended"
    assert amount_ref((1 << USAGE_BITS) - 1, {**terms, "cap": 1 << 60}) < (1 << 40)
    nbits = amount_bits(terms)
    assert terms["cap"] < (1 << nbits)
    b = C(USAGE_BITS)
    u = [b.s(b.inp(i)) for i in range(USAGE_BITS)]
    bl = lambda v: max(1, int(v).bit_length())
    umax = (1 << USAGE_BITS) - 1
    diff, neg = b.sub_const(u, terms["free"], USAGE_BITS)
    bmax = max(umax - terms["free"], 0)
    billable = [b.MUX(neg, d, 0) for d in diff][:bl(bmax)]
    # Factor the prices' common divisor out: multiply by small numbers per tier, then once by g at the end (fewer, narrower adders).
    from math import gcd
    g = 0
    for t in terms["tiers"]: g = gcd(g, t["unit_price"])
    cap_scaled_first = terms["cap"] % g == 0
    total, tmax, start = [0], 0, 0
    for t in terms["tiers"]:
        if start:
            d, n = b.sub_const(billable, start, len(billable))
            part = [b.MUX(n, x, 0) for x in d]
        else:
            part = list(billable)
        pmax = max(bmax - start, 0)
        if t.get("length") is not None:
            if pmax > t["length"]:
                part = b.clamp_const(part, t["length"], len(part))
            pmax = min(pmax, t["length"]); start += t["length"]
        part = part[:bl(pmax)]
        k = t["unit_price"] // g
        prod_max = pmax * k
        prod = b.mul_const(part, k, bl(prod_max))
        tmax += prod_max
        total = b.add(total, prod, bl(tmax))
    if cap_scaled_first:
        capk = terms["cap"] // g
        if tmax > capk:
            total = b.clamp_const(total, capk, len(total)); tmax = capk
        total = b.mul_const(total, g, bl(tmax * g)); tmax *= g
        out = total
    else:
        total = b.mul_const(total, g, bl(tmax * g)); tmax *= g
        out = b.clamp_const(total, terms["cap"], len(total)) if tmax > terms["cap"] else total
    out = (list(out) + [0] * nbits)[:nbits]
    nl = b.finish_bits(out)
    return nl, USAGE_BITS, nbits


def check_exhaustive(nl, terms):
    """Bit-parallel: every signal is a 65,536-bit integer (one bit per possible usage), so all inputs are evaluated at once."""
    els = N.decode(nl, USAGE_BITS)
    n = 1 << USAGE_BITS; mask = (1 << n) - 1
    sig = [0, mask]
    for i in range(USAGE_BITS):  # input bit i over all usages
        v = 0
        for x in range(n):
            if (x >> i) & 1: v |= 1 << x
        sig.append(v)
    for e in els:
        sig.append(mask ^ (sig[e.a] & sig[e.b]))
    nbits = amount_bits(terms)
    outs = sig[-nbits:]
    bad = 0
    for x in range(n):
        got = sum(((outs[j] >> x) & 1) << j for j in range(nbits))
        if got != amount_ref(x, terms):
            bad += 1
            if bad <= 5: print("MISMATCH usage", x, "got", got, "want", amount_ref(x, terms))
    return bad


DEMO = {  # a market-data API: first 100 calls free, then 2,000 micro-USDC (0.002 USDC) per call for 1,000 calls,
          # 1,500 for the next 4,000, 1,000 beyond; at most 10 USDC per period
    "name": "demo-market-data-v1", "free": 100,
    "tiers": [{"length": 1000, "unit_price": 2000}, {"length": 4000, "unit_price": 1500}, {"unit_price": 1000}],
    "cap": 10_000_000,
}

WIDE = {  # wholesale terms in units of 1,000 micro-USDC (0.001 USDC; register with unit=1000): 0.05 USDC/call for 10,000 calls,
          # then 0.03; at most 2,500 USDC per period (24-bit output x unit 1000 -> up to 16,777.215 USDC per period)
    "name": "wholesale-unit1000-v1", "unit": 1000, "free": 0,
    "tiers": [{"length": 10000, "unit_price": 50}, {"unit_price": 30}],
    "cap": 2_500_000,
}

WIDE32 = {  # 32-bit output in micro-USDC (unit 1): 0.02 USDC/call after 1,000 free, at most 1,000 USDC per period
    "name": "pro-32bit-v1", "amount_bits": 32, "free": 1000,
    "tiers": [{"unit_price": 20000}],
    "cap": 1_000_000_000,
}
INFERENCE = {  # circuit 2: an AI inference API in units of 1,000 micro-USDC (unit=1000): first 20 calls a day free, then 0.01 USDC
               # per call, at most 2 USDC per buyer per day. A lean list: 257 gates, so one settle runs ~4x cheaper than the demo.
    "name": "inference-api-v1", "unit": 1000, "free": 20,
    "tiers": [{"unit_price": 10}],
    "cap": 2000,
}
PRESETS = {"demo": DEMO, "wide": WIDE, "wide32": WIDE32, "inference": INFERENCE}

if __name__ == "__main__":
    arg = sys.argv[1] if len(sys.argv) > 1 else "demo"
    terms = json.load(open(arg)) if os.path.isfile(arg) else PRESETS[arg]
    nl, nin, nout = compile_terms(terms)
    gates = len(nl) // 7
    print(json.dumps({"terms": terms["name"], "gates": gates, "bytes": len(nl), "nIn": nin, "nOut": nout,
                      "est_eval_gas": 53000 + 2290 * gates}))
    bad = check_exhaustive(nl, terms)
    print("exhaustive over all", 1 << USAGE_BITS, "usages:", "OK" if bad == 0 else f"{bad} MISMATCHES")
    open(os.path.join(os.path.dirname(os.path.abspath(__file__)), terms["name"] + ".netlist.hex"), "w").write(nl.hex())
    sys.exit(1 if bad else 0)
