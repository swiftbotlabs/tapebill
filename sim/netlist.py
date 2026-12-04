#!/usr/bin/env python3
"""TapeOut netlist format (decoded from the tapeout.net app: encoder I3, decoder M3, simulator F3) + a local simulator.

Bytes: a sequence of elements, opcode u8 then big-endian fields:
  0x00 NAND  a:u24 b:u24          -> one new signal = NOT(a AND b)
  0x01 LATCH d:u24                -> one new signal = stored state; next state = signal d
  0x02 REF   cpu:addr20 id:u64 nIn:u8 nOut:u8 ins:u24*nIn   -> nOut new signals (sub-circuit)
Signals: 0 = const 0, 1 = const 1, 2..2+nIn-1 = inputs, then each element's outputs in order.
Outputs: the LAST nOut signals. Inputs may only reference earlier signals (latches excepted).
"""
from dataclasses import dataclass

NAND, LATCH, REF = 0, 1, 2


@dataclass
class El:
    op: int
    a: int = 0
    b: int = 0
    d: int = 0


def decode(nl: bytes, n_in: int) -> list[El]:
    els, p, s = [], 0, 2 + n_in
    u24 = lambda i: int.from_bytes(nl[i:i + 3], "big")
    while p < len(nl):
        op = nl[p]; p += 1
        if op == NAND:
            a, b = u24(p), u24(p + 3); p += 6
            if not (0 <= a < s and 0 <= b < s):
                raise ValueError(f"NAND@{s}: future signal {a},{b}")
            els.append(El(NAND, a, b)); s += 1
        elif op == LATCH:
            els.append(El(LATCH, d=u24(p))); p += 3; s += 1
        elif op == REF:
            raise NotImplementedError("REF elements: resolve the sub-circuit first")
        else:
            raise ValueError(f"unknown opcode {op:#x} at byte {p-1}")
    return els


def encode(els: list[El]) -> bytes:
    out = bytearray()
    for e in els:
        if e.op == NAND:
            out += bytes([NAND]) + e.a.to_bytes(3, "big") + e.b.to_bytes(3, "big")
        elif e.op == LATCH:
            out += bytes([LATCH]) + e.d.to_bytes(3, "big")
        else:
            raise NotImplementedError
    return bytes(out)


def step(els: list[El], n_in: int, n_out: int, inputs: list[int], state: list[int] | None = None):
    n_state = sum(1 for e in els if e.op == LATCH)
    state = list(state or [0] * n_state)
    sig = [0, 1] + [1 if x else 0 for x in inputs]
    k = 0
    latch_d = []
    for e in els:
        if e.op == NAND:
            sig.append(0 if (sig[e.a] and sig[e.b]) else 1)
        else:
            sig.append(state[k]); latch_d.append(e.d); k += 1
    new_state = [sig[d] for d in latch_d]
    return sig[-n_out:], new_state


class Builder:
    """Write circuits in NAND: every helper returns a signal index."""
    def __init__(self, n_in: int):
        self.n_in, self.els, self.next = n_in, [], 2 + n_in
        self._not = {}

    def inp(self, i): return 2 + i
    ZERO, ONE = 0, 1

    def nand(self, a, b):
        self.els.append(El(NAND, a, b)); self.next += 1; return self.next - 1

    def not_(self, a):
        if a not in self._not:
            self._not[a] = self.nand(a, a)
        return self._not[a]

    def and_(self, a, b): return self.not_(self.nand(a, b))
    def or_(self, a, b): return self.nand(self.not_(a), self.not_(b))

    def xor(self, a, b):
        t = self.nand(a, b)
        return self.nand(self.nand(a, t), self.nand(b, t))

    def mux(self, sel, a, b):
        """sel ? b : a"""
        return self.nand(self.nand(a, self.not_(sel)), self.nand(b, sel))

    def finish_exact(self, outs: list[int]) -> bytes:
        """Pre-invert every output, then emit one NOT per output consecutively: the last len(outs) signals are the outputs."""
        inv = [self.nand(o, o) for o in outs]
        for i in inv:
            self.els.append(El(NAND, i, i)); self.next += 1
        return encode(self.els)
