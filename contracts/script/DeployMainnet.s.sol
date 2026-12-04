// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";
import {TapeBillSettler, ICircuits} from "../src/TapeBillSettler.sol";
import {IERC20} from "../src/TapeBillSettler.sol";

interface IERC20Approve { function approve(address, uint256) external returns (bool); function balanceOf(address) external view returns (uint256); }

/// TapeBill on X Layer MAINNET (chain 196) with a price circuit already taped out on a live processor (CIRCUITS + CIRCUIT_ID, from the
/// tapeout step), real USDC on X Layer, and ONE small real paid call:
///   1 provider deploys the settler (fee to FEE_TO) and registers the terms on the live circuit;
///   2 buyer approves + deposits DEPOSIT (micro-USDC);
///   3 buyer signs a cumulative voucher (period 1, USAGE calls), the provider settles it: paid = quote(USAGE) - 0.3% fee.
/// Keys from the environment (PROVIDER_KEY, BUYER_KEY: throwaway keys holding cents), loaded in-process by the runner, never on argv.
/// Refuses any chain but 196, a circuit that is not 16-in/24-out, or a quote that differs from EXPECT_QUOTE.
contract DeployMainnet is Script {
    address constant USDC = 0xB6CEceAB302E2E4948951eE7843FC24E92933061; // USDC on X Layer (Relay's USDC for chain 196)

    function run() external {
        require(block.chainid == 196, "X Layer mainnet only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        uint256 bk = vm.envUint("BUYER_KEY");
        ICircuits circuits = ICircuits(vm.envAddress("CIRCUITS"));
        uint256 circuitId = vm.envUint("CIRCUIT_ID");
        uint256 usage = vm.envOr("USAGE", uint256(150));
        uint256 deposit = vm.envOr("DEPOSIT", uint256(200_000));
        uint256 expectQuote = vm.envOr("EXPECT_QUOTE", uint256(100_000));
        address feeTo = vm.envAddress("FEE_TO");
        address provider = vm.addr(pk);
        address buyer = vm.addr(bk);
        (uint32 nIn, uint32 nOut,,) = circuits.circuitInfo(circuitId);
        require(nIn == 16 && nOut == 24, "circuit is not the 16-in/24-out price circuit");

        vm.startBroadcast(pk);
        TapeBillSettler settler = new TapeBillSettler(IERC20(USDC), feeTo);
        uint256 termsId = settler.registerTerms(circuits, circuitId, 3_500_000);
        vm.stopBroadcast();
        uint256 q = settler.quote(termsId, usage);
        require(q == expectQuote, "live quote differs from the formula");

        vm.startBroadcast(bk);
        IERC20Approve(USDC).approve(address(settler), deposit);
        settler.deposit(termsId, deposit);
        vm.stopBroadcast();

        uint256 deadline = block.timestamp + 1 days;
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settler.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(settler.VOUCHER_TYPEHASH(), termsId, buyer, uint32(1), usage, deadline))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(bk, digest);
        uint256 before = IERC20Approve(USDC).balanceOf(provider);
        vm.startBroadcast(pk);
        settler.settle(termsId, buyer, 1, usage, deadline, v, r, s);
        vm.stopBroadcast();
        uint256 got = IERC20Approve(USDC).balanceOf(provider) - before;
        require(got > 0 && got <= q, "provider not paid");

        string memory o = "out";
        vm.serializeUint(o, "chainId", block.chainid);
        vm.serializeAddress(o, "circuits", address(circuits));
        vm.serializeUint(o, "circuitId", circuitId);
        vm.serializeAddress(o, "token", USDC);
        vm.serializeAddress(o, "settler", address(settler));
        vm.serializeAddress(o, "provider", provider);
        vm.serializeAddress(o, "buyer", buyer);
        vm.serializeUint(o, "termsId", termsId);
        vm.serializeUint(o, "usage", usage);
        vm.serializeUint(o, "quote", q);
        string memory json = vm.serializeUint(o, "paidToProvider", got);
        vm.writeJson(json, string.concat("deployments/", vm.toString(block.chainid), vm.envOr("OUT_SUFFIX", string("")), ".json"));
        console2.log("quote(usage) =", q);
        console2.log("provider paid =", got);
    }
}
