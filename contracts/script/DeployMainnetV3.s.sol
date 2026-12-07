// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TapeBillSettlerV3} from "../src/TapeBillSettlerV3.sol";
import {ICircuits, IERC20} from "../src/TapeBillSettler.sol";

/// TapeBillSettlerV3 on X Layer MAINNET with three terms on two live circuits of the ICAT-Flame Chip processor:
///   terms 0: circuit 1 (demo market data, 1,143 gates), unit 1      (same list as V2 terms 0)
///   terms 1: circuit 1,                                  unit 1,000  (same premium list as V2 terms 1)
///   terms 2: circuit 2 (inference-api-v1, 257 gates),    unit 1,000  (20 free, 0.01 USDC per call, cap 2 USDC a day)
contract DeployMainnetV3 is Script {
    address constant USDC = 0xB6CEceAB302E2E4948951eE7843FC24E92933061;

    function run() external {
        require(block.chainid == 196, "X Layer mainnet (or a fork of it) only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        ICircuits circuits = ICircuits(vm.envAddress("CIRCUITS"));
        uint256 c1 = vm.envUint("CIRCUIT_ID");
        uint256 c2 = vm.envUint("CIRCUIT2_ID");
        address feeTo = vm.envAddress("FEE_TO");
        vm.startBroadcast(pk);
        TapeBillSettlerV3 settler = new TapeBillSettlerV3(IERC20(USDC), feeTo);
        uint256 t0 = settler.registerTerms(circuits, c1, 3_500_000, 1);
        uint256 t1 = settler.registerTerms(circuits, c1, 3_500_000, 1000);
        uint256 t2 = settler.registerTerms(circuits, c2, 1_200_000, 1000);
        vm.stopBroadcast();
        require(t0 == 0 && t1 == 1 && t2 == 2, "terms ids");
        require(settler.quote(t0, 150) == 100_000, "terms 0: quote(150) != 0.1 USDC");
        require(settler.quote(t1, 150) == 100_000_000, "terms 1: quote(150) != 100 USDC");
        require(settler.quote(t2, 30) == 100_000, "terms 2: quote(30) != 0.1 USDC");
        require(settler.quote(t2, 65_535) == 2_000_000, "terms 2: cap != 2 USDC");
        string memory o = "out";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "circuits", address(circuits));
        vm.serializeUint(o, "circuitId", c1);
        vm.serializeUint(o, "circuit2Id", c2);
        vm.serializeAddress(o, "token", USDC);
        vm.serializeAddress(o, "feeTo", feeTo);
        vm.serializeAddress(o, "provider", vm.addr(pk));
        vm.serializeUint(o, "termsDemo", t0);
        vm.serializeUint(o, "termsPremium", t1);
        vm.serializeUint(o, "termsInference", t2);
        string memory json = vm.serializeAddress(o, "settler", address(settler));
        vm.writeJson(json, string.concat("deployments/196", vm.envOr("OUT_SUFFIX", string("")), "-v3.json"));
        console2.log("settler V3", address(settler));
    }
}
