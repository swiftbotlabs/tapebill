#!/usr/bin/env python3
"""Mainnet fork rehearsal (X Layer, chain 196), local only: nothing is sent to the real chain.
Starts anvil on a fork of X Layer mainnet, then on the REAL "TapeFour CPU" contracts: free-mint the NAND we need, tapeout() our compiled
pricing netlist, read the circuit id from the TapedOut event, and check eval() against the Python formula on sample usages + its gas.
Usage: python3 -u fork/rehearse.py   (writes fork/rehearsal.json)"""
import json, os, re, subprocess, sys, time, signal
sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "circuit"))
from terms import DEMO, amount_ref  # noqa: E402

RPC_MAIN = "https://rpc.xlayer.tech"
PORT = 8547
LOCAL = f"http://127.0.0.1:{PORT}"
# "ICAT-Flame Chip": mintPrice 0, protocol fee 0.00066 OKB per mint call paid in OKB (no BEM token), 202,699 NAND supply, 0 minted.
# ("TapeFour CPU" 0xc849... charges its protocol fee in the BEM token: we hold none, so it is not the cheap route.)
CIRCUITS = "0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8"
TRANSISTORS = "0xaFB261D2b3b1E443A6EE127d9c31fBA6d15440C5"
ME = "0x7a9b0000000000000000000000000000000c0ffe"            # an empty address impersonated on the fork (anvil's account 0 has code on X Layer)
here = os.path.dirname(os.path.abspath(__file__))
NL = open(os.path.join(here, "..", "circuit", "demo-market-data-v1.netlist.hex")).read().strip()
NL = NL if NL.startswith("0x") else "0x" + NL


def cast(*a):
    r = subprocess.run(["cast", *a, "--rpc-url", LOCAL], capture_output=True, text=True, timeout=120)
    if r.returncode: raise RuntimeError(f"cast {a[0]} {a[1] if len(a) > 1 else ''}: {r.stderr.strip()[:400]}")
    return r.stdout.strip()


def send(to, sig, *args, value="0"):
    out = cast("send", to, sig, *args, "--value", value, "--from", ME, "--unlocked", "--json")
    rc = json.loads(out)
    if rc.get("status") not in ("0x1", 1, "1"): raise RuntimeError(f"{sig} reverted: {rc.get('transactionHash')}")
    return rc


USDC = "0xB6CEceAB302E2E4948951eE7843FC24E92933061"
PK = "0x" + "a1" * 32      # fork-only throwaway keys (never used on the real chain)
BK = "0x" + "b2" * 32


def set_usdc(addr, amount):
    """Find USDC's balance mapping slot on the fork (try slots 0..60, plain and namespaced OZ v5) and write a balance."""
    import subprocess as sp
    bal = lambda: int(cast("call", USDC, "balanceOf(address)(uint256)", addr).split()[0])
    impl_slot = None
    cands = [str(i) for i in range(0, 61)] + ["0x52c63247e1f47db19d5ce0460030c497f067ca4cebf71ba98eeadabe20bace00"]  # OZ v5 ERC20 storage
    for slot in cands:
        key = sp.run(["cast", "index", "address", addr, slot], capture_output=True, text=True).stdout.strip()
        old = cast("storage", USDC, key)
        cast("rpc", "anvil_setStorageAt", USDC, key, "0x" + format(amount, "064x"))
        if bal() == amount: return slot
        cast("rpc", "anvil_setStorageAt", USDC, key, old)
    raise RuntimeError("USDC balance slot not found")


def settle_on_fork(cid):
    pa = cast("wallet", "address", PK) if False else subprocess.run(["cast", "wallet", "address", PK], capture_output=True, text=True).stdout.strip()
    ba = subprocess.run(["cast", "wallet", "address", BK], capture_output=True, text=True).stdout.strip()
    for a in (pa, ba): cast("rpc", "anvil_setBalance", a, hex(10**17))
    slot = set_usdc(ba, 1_000_000)
    env = dict(os.environ, PROVIDER_KEY=PK, BUYER_KEY=BK, CIRCUITS=CIRCUITS, CIRCUIT_ID=str(cid), USAGE="150", DEPOSIT="200000",
               EXPECT_QUOTE=str(amount_ref(150, DEMO)), FEE_TO=pa, OUT_SUFFIX="-fork")
    r = subprocess.run(["forge", "script", "script/DeployMainnet.s.sol", "--rpc-url", LOCAL, "--broadcast", "--slow"],
                       cwd=os.path.join(here, "..", "contracts"), env=env, capture_output=True, text=True, timeout=600)
    tail = (r.stdout + r.stderr).strip().splitlines()[-25:]
    dep = None
    p = os.path.join(here, "..", "contracts", "deployments", "196-fork.json")
    if os.path.exists(p): dep = json.load(open(p))
    return {"rc": r.returncode, "usdc_slot": slot, "deployment": dep, "log_tail": tail}


def main():
    anvil = subprocess.Popen(["anvil", "--fork-url", RPC_MAIN, "--port", str(PORT), "--silent"], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        for _ in range(60):
            try: cast("chain-id"); break
            except Exception: time.sleep(1)
        cast("rpc", "anvil_impersonateAccount", ME); cast("rpc", "anvil_setBalance", ME, hex(10**18))
        if cast("code", ME) != "0x": raise RuntimeError("ME has code on the fork")
        out = {"chain_id": cast("chain-id"), "fork_block": cast("block-number"), "circuits": CIRCUITS, "transistors": TRANSISTORS}
        gates = (len(NL) - 2) // 14
        price, fee = int(cast("call", TRANSISTORS, "mintPrice()(uint256)").split()[0]), int(cast("call", TRANSISTORS, "protocolFee()(uint256)").split()[0])
        tfee = int(cast("call", CIRCUITS, "TAPEOUT_FEE()(uint256)").split()[0])
        left = int(cast("call", TRANSISTORS, "supplyCap()(uint256)").split()[0]) - int(cast("call", TRANSISTORS, "minted()(uint256)").split()[0])
        out.update(gates=gates, mint_price=price, protocol_fee=fee, tapeout_fee=tfee, supply_left=left)
        need = gates + 10
        rc = send(TRANSISTORS, "mint(uint256,uint256)", "0", str(need), value=str(price * need + fee))
        out["mint"] = {"nand": need, "value_wei": price * need + fee, "gas": int(rc["gasUsed"], 16)}
        out["nand_balance"] = int(cast("call", TRANSISTORS, "balanceOf(address,uint256)(uint256)", ME, "0").split()[0])
        rc = send(CIRCUITS, "tapeout(bytes,uint32,uint32)", NL, "16", "24", value=str(tfee))
        topic_tapedout = None
        cid = None
        for lg in rc["logs"]:
            if lg["address"].lower() == CIRCUITS.lower() and len(lg["topics"]) >= 2:
                # TapedOut(uint256 indexed circuitId, ...) or similar: try each indexed topic as the id, confirm with circuitInfo()
                for t in lg["topics"][1:]:
                    try:
                        info = cast("call", CIRCUITS, "circuitInfo(uint256)(uint32,uint32)", str(int(t, 16)))
                        if info.split()[:2] == ["16", "24"]: cid = int(t, 16); topic_tapedout = lg["topics"][0]; break
                    except Exception: pass
            if cid is not None: break
        out["tapeout"] = {"gas": int(rc["gasUsed"], 16), "circuit_id": cid, "event_topic0": topic_tapedout, "nand_after": int(cast("call", TRANSISTORS, "balanceOf(address,uint256)(uint256)", ME, "0").split()[0])}
        if cid is None: raise RuntimeError("no circuit id found in the tapeout logs")
        checks = []
        for usage in [0, 100, 101, 250, 1100, 1234, 5100, 5101, 6000, 20000, 65535]:
            inp = usage.to_bytes(2, "little")              # bit i in byte i//8, LSB first
            ret = cast("call", CIRCUITS, "eval(uint256,bytes)(bytes)", str(cid), "0x" + inp.hex())
            amt = int.from_bytes(bytes.fromhex(ret[2:])[:3], "little")
            gas = int(cast("estimate", CIRCUITS, "eval(uint256,bytes)", str(cid), "0x" + inp.hex()))
            checks.append({"usage": usage, "eval": amt, "formula": amount_ref(usage, DEMO), "ok": amt == amount_ref(usage, DEMO), "gas": gas})
        out["eval_checks"] = checks
        out["all_ok"] = all(c["ok"] for c in checks)
        out["settler"] = settle_on_fork(cid)
        json.dump(out, open(os.path.join(here, "rehearsal.json"), "w"), indent=1)
        print(json.dumps({k: v for k, v in out.items() if k != "eval_checks"}, indent=1))
        for c in checks: print(c)
        return 0 if out["all_ok"] else 1
    finally:
        anvil.send_signal(signal.SIGTERM)


if __name__ == "__main__":
    sys.exit(main())
