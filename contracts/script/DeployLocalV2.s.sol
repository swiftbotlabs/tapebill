// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script} from "forge-std/Script.sol";
import {TapeBillSettlerV2} from "../src/TapeBillSettlerV2.sol";
import {NetlistCircuits, MockUSDT} from "../src/testnet/TestnetKit.sol";

/// LOCAL anvil only (refuses chain 196): the compiled demo price circuit in the NAND interpreter, a mock USDC, TapeBillSettlerV2,
/// terms 0 (unit 1) + terms 1 (same circuit, unit 1,000), and a 20 USDC deposit by the buyer. Used by gateway/e2e.sh.
contract DeployLocalV2 is Script {
    function run() external {
        require(block.chainid != 196, "local only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        uint256 bk = vm.envUint("BUYER_KEY");
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/demo-market-data-v1.netlist.hex")));
        vm.startBroadcast(pk);
        NetlistCircuits circuits = new NetlistCircuits(nl, 16, 24);
        MockUSDT usdc = new MockUSDT();
        TapeBillSettlerV2 settler = new TapeBillSettlerV2(usdc, vm.addr(pk));
        settler.registerTerms(circuits, 1, 30_000_000, 1);
        settler.registerTerms(circuits, 1, 30_000_000, 1000);
        vm.stopBroadcast();
        vm.startBroadcast(bk);
        usdc.mint(vm.addr(bk), 50_000_000);
        usdc.approve(address(settler), type(uint256).max);
        settler.deposit(0, 20_000_000);
        vm.stopBroadcast();
        string memory o = "out";
        vm.serializeAddress(o, "token", address(usdc));
        vm.serializeAddress(o, "circuits", address(circuits));
        vm.serializeAddress(o, "buyer", vm.addr(bk));
        string memory json = vm.serializeAddress(o, "settler", address(settler));
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), "-v2.json"));
    }
}
