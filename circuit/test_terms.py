#!/usr/bin/env python3
"""Compiler test: random price terms (24- and 32-bit outputs), each circuit checked against the Python formula for ALL 65,536 usages.
python3 test_terms.py [n=30] [seed=1]"""
import random, sys, json
from terms import compile_terms, check_exhaustive
n = int(sys.argv[1]) if len(sys.argv) > 1 else 30
rnd = random.Random(int(sys.argv[2]) if len(sys.argv) > 2 else 1)
fails, sizes = 0, []
for i in range(n):
    tiers = [{"length": rnd.randint(1, 20000), "unit_price": rnd.choice([rnd.randint(1, 5000), rnd.randint(1, 50) * 100])} for _ in range(rnd.randint(0, 3))]
    tiers.append({"unit_price": rnd.randint(1, 3000)})
    bits = rnd.choice([24, 32])
    terms = {"name": f"rand{i}", "amount_bits": bits, "free": rnd.choice([0, rnd.randint(1, 5000)]), "tiers": tiers,
             "cap": rnd.randint(1, (1 << bits) - 1)}
    nl, _, _ = compile_terms(terms)
    bad = check_exhaustive(nl, terms)
    sizes.append(len(nl) // 7)
    if bad: fails += 1; print("FAIL", json.dumps(terms), bad)
print(json.dumps({"terms_sets": n, "failed": fails, "gates_min": min(sizes), "gates_median": sorted(sizes)[n // 2], "gates_max": max(sizes)}))
sys.exit(1 if fails else 0)
