// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TapeBillSettlerV3} from "../src/TapeBillSettlerV3.sol";
import {ICircuits, IERC20} from "../src/TapeBillSettler.sol";

interface IT { function mint(uint256 id, uint256 amount) external payable; function protocolFee() external view returns (uint256); }
interface IC is ICircuits {
    function tapeout(bytes calldata nl, uint32 nIn, uint32 nOut) external payable returns (uint256);
    function TAPEOUT_FEE() external view returns (uint256);
    function transistors() external view returns (address);
}

/// Rehearsal on a fork of X Layer MAINNET with the REAL TapeOut processor: tape out circuit 2, deploy V3 with circuit 1 (live) and
/// circuit 2, settle, and measure the real settle gas (first settle, pinned settle, lean circuit). Runs only with XLAYER_FORK_RPC set:
///   XLAYER_FORK_RPC=https://rpc.xlayer.tech forge test --match-contract ForkV3 -vv
contract ForkV3Test is Test {
    IC constant CIRCUITS = IC(0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8);
    IERC20 constant USDC = IERC20(0xB6CEceAB302E2E4948951eE7843FC24E92933061);
    TapeBillSettlerV3 settler;
    address provider = address(0xBEEF);
    uint256 k1 = 0xB0B; uint256 k2 = 0xB0B2;
    bool on;
    uint256 c2;

    function setUp() public {
        string memory rpc = vm.envOr("XLAYER_FORK_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        on = true;
        vm.deal(provider, 1 ether);
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/inference-api-v1.netlist.hex")));
        vm.startPrank(provider);
        IT t = IT(CIRCUITS.transistors());
        t.mint{value: t.protocolFee()}(0, 259);
        uint256 g = gasleft();
        c2 = CIRCUITS.tapeout{value: CIRCUITS.TAPEOUT_FEE()}(nl, 16, 24);
        emit log_named_uint("tapeout circuit 2 gas", g - gasleft());
        settler = new TapeBillSettlerV3(USDC, address(0xFEE));
        settler.registerTerms(CIRCUITS, 1, 3_500_000, 1);
        settler.registerTerms(CIRCUITS, 1, 3_500_000, 1000);
        settler.registerTerms(CIRCUITS, c2, 1_200_000, 1000);
        vm.stopPrank();
        deal(address(USDC), address(this), 10_000_000);
        (bool ok,) = address(USDC).call(abi.encodeWithSignature("approve(address,uint256)", address(settler), type(uint256).max));
        require(ok);
        settler.depositFor(0, vm.addr(k1), 1_000_000);
        settler.depositFor(0, vm.addr(k2), 1_000_000);
        settler.depositFor(2, vm.addr(k1), 1_000_000);
    }

    function settleGas(uint256 key, uint256 t, uint32 period, uint256 usage) internal returns (uint256 g) {
        address b = vm.addr(key);
        uint256 amount = settler.quote(t, usage);
        uint256 dl = block.timestamp + 3 days;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, settler.voucherDigest(t, b, period, usage, amount, dl));
        vm.prank(provider);
        g = gasleft();
        settler.settle(t, b, period, usage, amount, dl, v, r, s);
        g = g - gasleft();
    }

    function test_fork_real_processor_gas() public {
        if (!on) { emit log("skipped: set XLAYER_FORK_RPC"); return; }
        assertEq(settler.quote(0, 150), 100_000);
        assertEq(settler.quote(1, 150), 100_000_000);
        assertEq(settler.quote(2, 20), 0);
        assertEq(settler.quote(2, 30), 100_000);
        assertEq(settler.quote(2, 65_535), 2_000_000);
        uint256 a = settleGas(k1, 0, 20_794, 120);
        uint256 b = settleGas(k2, 0, 20_794, 120);
        uint256 c = settleGas(k1, 2, 20_794, 25);
        emit log_named_uint("settle gas, circuit 1, first at usage 120 (real eval + pin)", a);
        emit log_named_uint("settle gas, circuit 1, usage 120 pinned (2nd buyer)", b);
        emit log_named_uint("settle gas, circuit 2 (257 gates), first at usage 25", c);
        assertEq(settler.pinnedPlusOne(0, 120), 40_000 + 1);
        assertLt(b * 15, a);
        assertLt(c * 3, a);
    }
}
