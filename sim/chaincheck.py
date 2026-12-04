#!/usr/bin/env python3
"""Read-only: compare our simulator with eval() on real X Layer circuits, and find the input/output bit packing.
python3 -u chaincheck.py [max_circuits]"""
import json, sys, time, urllib.request, itertools
sys.path.insert(0, __file__.rsplit("/", 1)[0])
import netlist as N
RPC = "https://rpc.xlayer.tech"
SEL = {"circuitInfo": "0x" + "", "netlist": "", "eval": ""}


def keccak_sel(sig):
    from hashlib import sha3_256  # NOT keccak; use a tiny keccak below
    raise RuntimeError


# minimal keccak-256 (for 4-byte selectors only)
def keccak256(data: bytes) -> bytes:
    RC = [0x1, 0x8082, 0x800000000000808a, 0x8000000080008000, 0x808b, 0x80000001, 0x8000000080008081, 0x8000000000008009, 0x8a, 0x88,
          0x80008009, 0x8000000a, 0x8000808b, 0x800000000000008b, 0x8000000000008089, 0x8000000000008003, 0x8000000000008002,
          0x8000000000000080, 0x800a, 0x800000008000000a, 0x8000000080008081, 0x8000000000008080, 0x80000001, 0x8000000080008008]
    R = [[0, 36, 3, 41, 18], [1, 44, 10, 45, 2], [62, 6, 43, 15, 61], [28, 55, 25, 21, 56], [27, 20, 39, 8, 14]]
    rot = lambda x, n: ((x << n) | (x >> (64 - n))) & (2**64 - 1) if n else x
    rate = 136
    p = bytearray(data) + b"\x01" + b"\x00" * ((-len(data) - 2) % rate) + b"\x80"
    if len(p) % rate: p = bytearray(data) + b"\x81"
    A = [[0] * 5 for _ in range(5)]
    for off in range(0, len(p), rate):
        blk = p[off:off + rate]
        for i in range(rate // 8):
            A[i % 5][i // 5] ^= int.from_bytes(blk[8 * i:8 * i + 8], "little")
        for rnd in range(24):
            C = [A[x][0] ^ A[x][1] ^ A[x][2] ^ A[x][3] ^ A[x][4] for x in range(5)]
            D = [C[(x - 1) % 5] ^ rot(C[(x + 1) % 5], 1) for x in range(5)]
            A = [[A[x][y] ^ D[x] for y in range(5)] for x in range(5)]
            B = [[0] * 5 for _ in range(5)]
            for x in range(5):
                for y in range(5):
                    B[y][(2 * x + 3 * y) % 5] = rot(A[x][y], R[x][y])
            A = [[B[x][y] ^ ((~B[(x + 1) % 5][y]) & B[(x + 2) % 5][y]) for y in range(5)] for x in range(5)]
            A[0][0] ^= RC[rnd]
    return b"".join(A[i % 5][i // 5].to_bytes(8, "little") for i in range(4))


sel = lambda s: keccak256(s.encode())[:4].hex()
assert sel("transfer(address,uint256)") == "a9059cbb", sel("transfer(address,uint256)")


def call(to, data):
    body = json.dumps({"jsonrpc": "2.0", "id": 1, "method": "eth_call", "params": [{"to": to, "data": data}, "latest"]}).encode()
    for i in range(5):
        try:
            r = json.loads(urllib.request.urlopen(urllib.request.Request(RPC, body, {"Content-Type": "application/json", "User-Agent": "curl/8"}), timeout=30).read())
            if "error" in r: return None
            return bytes.fromhex(r["result"][2:])
        except Exception:
            time.sleep(2 + 2 * i)
    return None


u = lambda x: x.to_bytes(32, "big").hex()


def dyn_bytes(ret):  # decode a single `bytes` return
    off = int.from_bytes(ret[:32], "big"); n = int.from_bytes(ret[off:off + 32], "big")
    return ret[off + 32:off + 32 + n]


def eval_onchain(c, cid, inp: bytes):
    data = "0x" + sel("eval(uint256,bytes)") + u(cid) + u(64) + u(len(inp)) + inp.hex().ljust(((len(inp) + 31) // 32) * 64, "0")
    r = call(c, data)
    return None if r is None else dyn_bytes(r)


def pack(bits, how):
    if how == "byte-per-bit": return bytes(bits)
    n = (len(bits) + 7) // 8; v = 0
    for i, b in enumerate(bits):
        v |= b << i
    if how == "lsb-first-le": return v.to_bytes(n, "little")
    if how == "lsb-first-be": return v.to_bytes(n, "big")
    if how == "msb-first":
        v = 0
        for b in bits: v = (v << 1) | b
        v <<= (8 * n - len(bits)); return v.to_bytes(n, "big")


def main():
    lim = int(sys.argv[1]) if len(sys.argv) > 1 else 12
    rows = [l.split() for l in open("/data/xlayer/research/cpus.txt") if l.strip()]
    done = 0; results = []
    for cnt, c in rows:
        if done >= lim: break
        for cid in range(1, min(int(cnt), 6) + 1):
            info = call(c, "0x" + sel("circuitInfo(uint256)") + u(cid))
            if not info: continue
            nIn, nOut, nState, gates = (int.from_bytes(info[32 * i:32 * i + 32], "big") for i in range(4))
            if nState or nIn > 24 or nIn < 3 or nOut == 0 or nOut > 32: continue
            nl = dyn_bytes(call(c, "0x" + sel("netlist(uint256)") + u(cid)))
            try:
                els = N.decode(nl, nIn)
            except Exception as e:
                print("skip", c, cid, e); continue
            ok = {h: True for h in ("byte-per-bit", "lsb-first-le", "lsb-first-be", "msb-first")}
            import random; rnd = random.Random(cid)
            space = list(itertools.product([0, 1], repeat=nIn)) if nIn <= 5 else [tuple(rnd.randint(0, 1) for _ in range(nIn)) for _ in range(24)]
            for bits in space:
                outs, _ = N.step(els, nIn, nOut, list(bits))
                for h in ok:
                    if not ok[h]: continue
                    got = eval_onchain(c, cid, pack(list(bits), h))
                    if got is None or got != pack(outs, h): ok[h] = False
                if not any(ok.values()): break
            print(f"{c} #{cid} in={nIn} out={nOut} gates={gates} bytes={len(nl)} match={[h for h, v in ok.items() if v]}", flush=True)
            results.append((c, cid, nIn, nOut, gates, [h for h, v in ok.items() if v])); done += 1
            break
    json.dump(results, open("chaincheck.json", "w"), indent=1)


if __name__ == "__main__":
    main()
