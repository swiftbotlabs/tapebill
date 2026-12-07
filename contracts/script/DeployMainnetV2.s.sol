// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TapeBillSettlerV2} from "../src/TapeBillSettlerV2.sol";
import {ICircuits, IERC20} from "../src/TapeBillSettler.sol";

/// TapeBillSettlerV2 on X Layer MAINNET (chain 196), on the price circuit ALREADY taped out on 2026-12-01 (circuits CIRCUITS, id
/// CIRCUIT_ID = the demo market-data terms, 1,143 NAND gates):
///   terms 0: unit 1     -> the demo price list in micro-USDC (100 free/day, then 0.002 / 0.0015 / 0.001 USDC, cap 10 USDC)
///   terms 1: unit 1,000 -> the SAME public circuit as a premium price list x1,000 (2 / 1.5 / 1 USDC per call, cap 10,000 USDC/day),
///            i.e. per-period range up to 16,777 USDC from a 24-bit circuit (V1 stopped at 16.77 USDC)
/// Provider key from the environment (PROVIDER_KEY, a throwaway key holding cents), loaded in-process by the runner, never on argv.
/// No buyer actions here (the live run through the public gateway does deposit + calls + settle).
contract DeployMainnetV2 is Script {
    address constant USDC = 0xB6CEceAB302E2E4948951eE7843FC24E92933061; // USDC on X Layer

    function run() external {
        require(block.chainid == 196, "X Layer mainnet (or a fork of it) only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        ICircuits circuits = ICircuits(vm.envAddress("CIRCUITS"));
        uint256 circuitId = vm.envUint("CIRCUIT_ID");
        address feeTo = vm.envAddress("FEE_TO");
        (uint32 nIn, uint32 nOut, uint32 nState,) = circuits.circuitInfo(circuitId);
        require(nIn == 16 && nOut == 24 && nState == 0, "not the 16-in/24-out price circuit");

        vm.startBroadcast(pk);
        TapeBillSettlerV2 settler = new TapeBillSettlerV2(IERC20(USDC), feeTo);
        uint256 t0 = settler.registerTerms(circuits, circuitId, 3_500_000, 1);
        uint256 t1 = settler.registerTerms(circuits, circuitId, 3_500_000, 1000);
        vm.stopBroadcast();

        require(settler.quote(t0, 150) == 100_000, "terms 0: quote(150) != 0.1 USDC");
        require(settler.quote(t1, 150) == 100_000_000, "terms 1: quote(150) != 100 USDC");
        require(settler.maxPerPeriod(t1) == 16_777_215_000, "terms 1 range");

        string memory o = "out";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "circuits", address(circuits));
        vm.serializeUint(o, "circuitId", circuitId);
        vm.serializeAddress(o, "token", USDC);
        vm.serializeAddress(o, "feeTo", feeTo);
        vm.serializeAddress(o, "provider", vm.addr(pk));
        vm.serializeUint(o, "termsDemo", t0);
        vm.serializeUint(o, "termsPremium", t1);
        string memory json = vm.serializeAddress(o, "settler", address(settler));
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), vm.envOr("OUT_SUFFIX", string("")), "-v2.json"));
        console2.log("settler V2", address(settler));
    }
}
