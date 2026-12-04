// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TapeBillSettler, ICircuits, IERC20} from "../src/TapeBillSettler.sol";
import {NetlistCircuits, MockUSDT} from "../src/testnet/TestnetKit.sol";

contract TapeBillTest is Test {
    TapeBillSettler settler;
    NetlistCircuits circuits;
    MockUSDT usdt;
    address provider = address(0xBEEF);
    address feeTo = address(0xFEE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    uint256 termsId;

    /// The same terms as tapebill/circuit/terms.py DEMO, written out as the reference formula.
    function ref(uint256 u) internal pure returns (uint256) {
        uint256 b = u > 100 ? u - 100 : 0;
        uint256 t1 = b < 1000 ? b : 1000;
        uint256 rest = b - t1;
        uint256 t2 = rest < 4000 ? rest : 4000;
        uint256 t3 = rest - t2;
        uint256 amt = t1 * 2000 + t2 * 1500 + t3 * 1000;
        return amt < 10_000_000 ? amt : 10_000_000;
    }

    function setUp() public {
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/demo-market-data-v1.netlist.hex")));
        circuits = new NetlistCircuits(nl, 16, 24);
        usdt = new MockUSDT();
        settler = new TapeBillSettler(usdt, feeTo);
        vm.prank(provider);
        termsId = settler.registerTerms(circuits, 1, 30_000_000);
        buyer = vm.addr(buyerKey);
        usdt.mint(buyer, 100_000_000);
        vm.startPrank(buyer);
        usdt.approve(address(settler), type(uint256).max);
        settler.deposit(termsId, 20_000_000);
        vm.stopPrank();
    }

    function voucher(uint32 period, uint256 usage, uint256 deadline) internal view returns (uint8 v, bytes32 r, bytes32 s) {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settler.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(settler.VOUCHER_TYPEHASH(), termsId, buyer, period, usage, deadline))));
        return vm.sign(buyerKey, digest);
    }

    function settle(uint32 period, uint256 usage) internal {
        (uint8 v, bytes32 r, bytes32 s) = voucher(period, usage, block.timestamp + 1 hours);
        vm.prank(provider);
        settler.settle(termsId, buyer, period, usage, block.timestamp + 1 hours, v, r, s);
    }

    // ---- the circuit is the price ----
    function test_quote_matches_the_formula_at_the_tier_edges() public view {
        uint256[14] memory us = [uint256(0), 1, 99, 100, 101, 1099, 1100, 1101, 5099, 5100, 5101, 9999, 12000, 65535];
        for (uint256 i; i < us.length; i++) assertEq(settler.quote(termsId, us[i]), ref(us[i]));
    }

    function testFuzz_quote_matches_the_formula(uint16 u) public view {
        assertEq(settler.quote(termsId, u), ref(u));
    }

    function test_register_refuses_a_circuit_of_the_wrong_shape() public {
        NetlistCircuits wrong = new NetlistCircuits(hex"00000002000003", 2, 1);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettler.NotAPriceCircuit.selector, uint32(2), uint32(1), uint32(0)));
        settler.registerTerms(wrong, 1, 1_000_000);
    }

    function test_usage_beyond_16_bits_is_refused() public {
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettler.UsageTooLarge.selector, uint256(65536)));
        settler.quote(termsId, 65536);
    }

    function test_eval_gas_cap_fails_closed() public {
        vm.prank(provider);
        uint256 tiny = settler.registerTerms(circuits, 1, 10_000);
        vm.expectRevert(TapeBillSettler.EvalFailed.selector);
        settler.quote(tiny, 500);
    }

    // ---- settling ----
    function test_settle_pays_the_circuit_amount_minus_fee() public {
        settle(1, 1500);
        uint256 due = ref(1500); // 100 free, 1000 x 2000, 400 x 1500 = 2,600,000
        assertEq(due, 2_600_000);
        uint256 fee = due * 30 / 10_000;
        assertEq(usdt.balanceOf(provider), due - fee);
        assertEq(usdt.balanceOf(feeTo), fee);
        (uint256 dep,,) = settler.accounts(termsId, buyer);
        assertEq(dep, 20_000_000 - due);
    }

    function test_cumulative_vouchers_pay_only_the_difference() public {
        settle(1, 1500);
        settle(1, 6000);
        (uint256 usage, uint256 paid) = settler.periods(termsId, buyer, 1);
        assertEq(usage, 6000);
        assertEq(paid, ref(6000));
        assertEq(usdt.balanceOf(provider) + usdt.balanceOf(feeTo), ref(6000));
    }

    function test_old_voucher_cannot_be_replayed() public {
        settle(1, 1500);
        (uint8 v, bytes32 r, bytes32 s) = voucher(1, 1500, block.timestamp + 1 hours);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettler.UsageNotIncreasing.selector, uint256(1500), uint256(1500)));
        settler.settle(termsId, buyer, 1, 1500, block.timestamp + 1 hours, v, r, s);
    }

    function test_new_period_starts_from_zero_usage() public {
        settle(1, 1500);
        settle(2, 200);
        (, uint256 paid2) = settler.periods(termsId, buyer, 2);
        assertEq(paid2, ref(200));
    }

    function test_forged_voucher_is_refused() public {
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", settler.DOMAIN_SEPARATOR(),
            keccak256(abi.encode(settler.VOUCHER_TYPEHASH(), termsId, buyer, uint32(1), uint256(9000), block.timestamp + 1))));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(0xBAD, digest);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettler.BadSignature.selector);
        settler.settle(termsId, buyer, 1, 9000, block.timestamp + 1, v, r, s);
    }

    function test_voucher_for_more_usage_than_signed_is_refused() public {
        (uint8 v, bytes32 r, bytes32 s) = voucher(1, 1500, block.timestamp + 1 hours);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettler.BadSignature.selector);
        settler.settle(termsId, buyer, 1, 15000, block.timestamp + 1 hours, v, r, s);
    }

    function test_expired_voucher_is_refused() public {
        (uint8 v, bytes32 r, bytes32 s) = voucher(1, 1500, block.timestamp + 10);
        vm.warp(block.timestamp + 11);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettler.VoucherExpired.selector);
        settler.settle(termsId, buyer, 1, 1500, block.timestamp - 1, v, r, s);
    }

    function test_only_the_provider_settles() public {
        (uint8 v, bytes32 r, bytes32 s) = voucher(1, 1500, block.timestamp + 1 hours);
        vm.expectRevert(TapeBillSettler.NotProvider.selector);
        settler.settle(termsId, buyer, 1, 1500, block.timestamp + 1 hours, v, r, s);
    }

    function test_insufficient_deposit_is_refused() public {
        vm.prank(buyer);
        settler.requestWithdrawal(termsId, 15_000_000);
        vm.warp(block.timestamp + 1 days);
        vm.prank(buyer);
        settler.withdraw(termsId); // 5,000,000 left; 60,000 calls cost the 10,000,000 cap
        (uint8 v, bytes32 r, bytes32 s) = voucher(1, 60000, block.timestamp + 1 hours);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettler.InsufficientDeposit.selector, ref(60000), uint256(5_000_000)));
        settler.settle(termsId, buyer, 1, 60000, block.timestamp + 1 hours, v, r, s);
    }

    function test_cap_holds_however_high_the_usage() public {
        vm.prank(buyer);
        settler.deposit(termsId, 20_000_000);
        settle(1, 65535);
        (, uint256 paid) = settler.periods(termsId, buyer, 1);
        assertEq(paid, 10_000_000);
    }

    // ---- withdrawals can't dodge served calls ----
    function test_withdrawal_waits_and_still_pays_served_calls() public {
        vm.prank(buyer);
        settler.requestWithdrawal(termsId, 20_000_000);
        settle(1, 1500); // the provider settles from the pending withdrawal during the delay
        assertEq(usdt.balanceOf(provider) + usdt.balanceOf(feeTo), ref(1500));
        vm.prank(buyer);
        vm.expectRevert();
        settler.withdraw(termsId);
        vm.warp(block.timestamp + 1 days);
        uint256 before = usdt.balanceOf(buyer);
        vm.prank(buyer);
        settler.withdraw(termsId);
        assertEq(usdt.balanceOf(buyer) - before, 20_000_000 - ref(1500));
    }
}
