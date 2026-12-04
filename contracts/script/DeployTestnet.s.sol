// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TapeBillSettler} from "../src/TapeBillSettler.sol";
import {NetlistCircuits, MockUSDT} from "../src/testnet/TestnetKit.sol";

/// TapeBill end to end on a TESTNET (X Layer testnet, chain 1952) or a local anvil. Never mainnet: refuses chain 196.
///   1 provider deploys the price circuit (our NAND interpreter running the compiled demo netlist), a test token and the settler,
///     and registers the terms;
///   2 buyer mints test tokens, approves, deposits;
///   3 buyer signs a cumulative usage voucher (period 1, usage USAGE) and the provider settles it: one real paid call.
/// Keys come from the environment (PROVIDER_KEY, BUYER_KEY), loaded in-process by the runner, never on argv.
/// Writes the addresses to deployments/<chainId>.json.
contract DeployTestnet is Script {
    function run() external {
        require(block.chainid != 196, "mainnet refused: testnet only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        uint256 bk = vm.envUint("BUYER_KEY");
        uint256 usage = vm.envOr("USAGE", uint256(1234));
        address provider = vm.addr(pk);
        address buyer = vm.addr(bk);
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/demo-market-data-v1.netlist.hex")));

        vm.startBroadcast(pk);
        NetlistCircuits circuits = new NetlistCircuits(nl, 16, 24);
        MockUSDT usdt = new MockUSDT();
        TapeBillSettler settler = new TapeBillSettler(usdt, provider);
        uint256 termsId = settler.registerTerms(circuits, 1, 30_000_000);
        vm.stopBroadcast();

        uint256 q = settler.quote(termsId, usage);
        vm.startBroadcast(bk);
        usdt.mint(buyer, 50_000_000);
        usdt.approve(address(settler), type(uint256).max);
        settler.deposit(termsId, 20_000_000);
        vm.stopBroadcast();

        uint256 deadline = block.timestamp + 1 days;
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settler.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(settler.VOUCHER_TYPEHASH(), termsId, buyer, uint32(1), usage, deadline))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(bk, digest);
        uint256 before = usdt.balanceOf(provider);
        vm.startBroadcast(pk);
        settler.settle(termsId, buyer, 1, usage, deadline, v, r, s);
        vm.stopBroadcast();
        uint256 got = usdt.balanceOf(provider) - before;
        require(got == q, "provider was not paid the quoted amount (fee goes to provider here)");

        string memory o = "out";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "circuits", address(circuits));
        vm.serializeAddress(o, "token", address(usdt));
        vm.serializeAddress(o, "settler", address(settler));
        vm.serializeAddress(o, "provider", provider);
        vm.serializeAddress(o, "buyer", buyer);
        vm.serializeUint(o, "termsId", termsId);
        vm.serializeUint(o, "usage", usage);
        string memory json = vm.serializeUint(o, "paid", got);
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), ".json"));
        console2.log("quote(usage) =", q);
        console2.log("provider paid =", got);
    }
}
