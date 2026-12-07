// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TapeBillSettlerV3} from "../src/TapeBillSettlerV3.sol";
import {ICircuits, IERC20} from "../src/TapeBillSettler.sol";
import {NetlistCircuits, MockUSDT} from "../src/testnet/TestnetKit.sol";

/// V3 = every V2 test (same behaviour) + pinned prices (one eval per terms id and usage, reused by later settles) + settleBatch.
/// V2: the voucher signs the cumulative amount; terms carry a unit and may use a 32-bit output circuit.
/// All three circuits are the COMPILED netlists from circuit/terms.py, run by the Solidity NAND interpreter.
contract TapeBillV3Test is Test {
    TapeBillSettlerV3 settler;
    NetlistCircuits demo;    // demo-market-data-v1: 24-bit, micro-USDC (the circuit live on X Layer as circuit id 1)
    NetlistCircuits wide;    // wholesale-unit1000-v1: 24-bit, unit 1,000
    NetlistCircuits wide32;  // pro-32bit-v1: 32-bit, micro-USDC
    NetlistCircuits infer;   // inference-api-v1: circuit 2 (257 gates), unit 1,000
    MockUSDT usdc;
    address provider = address(0xBEEF);
    address feeTo = address(0xFEE);
    uint256 buyerKey = 0xB0B;
    address buyer;
    uint256 tDemo;
    uint256 tWide;
    uint256 tWide32;
    uint256 tInfer;
    uint256 buyer2Key = 0xB0B2;
    address buyer2;

    function refDemo(uint256 u) internal pure returns (uint256) {
        uint256 b = u > 100 ? u - 100 : 0;
        uint256 t1 = b < 1000 ? b : 1000;
        uint256 rest = b - t1;
        uint256 t2 = rest < 4000 ? rest : 4000;
        uint256 t3 = rest - t2;
        uint256 amt = t1 * 2000 + t2 * 1500 + t3 * 1000;
        return amt < 10_000_000 ? amt : 10_000_000;
    }

    /// wholesale: 0.05 USDC/call for 10,000 calls, then 0.03; cap 2,500 USDC (amounts in base units of USDC, 6 decimals)
    function refWide(uint256 u) internal pure returns (uint256) {
        uint256 t1 = u < 10_000 ? u : 10_000;
        uint256 units = t1 * 50 + (u - t1) * 30;
        if (units > 2_500_000) units = 2_500_000;
        return units * 1000;
    }

    /// pro-32: 1,000 free, then 0.02 USDC/call; cap 1,000 USDC
    function refWide32(uint256 u) internal pure returns (uint256) {
        uint256 b = u > 1000 ? u - 1000 : 0;
        uint256 amt = b * 20_000;
        return amt < 1_000_000_000 ? amt : 1_000_000_000;
    }

    function load(string memory name, uint32 nOut) internal returns (NetlistCircuits) {
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile(string.concat("../circuit/", name, ".netlist.hex"))));
        return new NetlistCircuits(nl, 16, nOut);
    }

    function setUp() public {
        demo = load("demo-market-data-v1", 24);
        wide = load("wholesale-unit1000-v1", 24);
        wide32 = load("pro-32bit-v1", 32);
        infer = load("inference-api-v1", 24);
        usdc = new MockUSDT();
        settler = new TapeBillSettlerV3(usdc, feeTo);
        vm.startPrank(provider);
        tDemo = settler.registerTerms(demo, 1, 30_000_000, 1);
        tWide = settler.registerTerms(wide, 1, 30_000_000, 1000);
        tWide32 = settler.registerTerms(wide32, 1, 30_000_000, 1);
        tInfer = settler.registerTerms(infer, 1, 30_000_000, 1000);
        vm.stopPrank();
        buyer = vm.addr(buyerKey);
        usdc.mint(buyer, 10_000_000_000);
        vm.startPrank(buyer);
        usdc.approve(address(settler), type(uint256).max);
        settler.deposit(tDemo, 20_000_000);
        settler.deposit(tWide, 3_000_000_000);
        settler.deposit(tWide32, 2_000_000_000);
        settler.deposit(tInfer, 5_000_000);
        vm.stopPrank();
        buyer2 = vm.addr(buyer2Key);
        usdc.mint(buyer2, 100_000_000);
        vm.startPrank(buyer2);
        usdc.approve(address(settler), type(uint256).max);
        settler.deposit(tDemo, 20_000_000);
        vm.stopPrank();
    }

    function sign(uint256 key, uint256 t, uint32 period, uint256 usage, uint256 amount, uint256 deadline)
        internal view returns (uint8 v, bytes32 r, bytes32 s)
    {
        return vm.sign(key, settler.voucherDigest(t, buyer, period, usage, amount, deadline));
    }

    function settleAt(uint256 t, uint32 period, uint256 usage) internal returns (uint256 amount) {
        amount = settler.quote(t, usage);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, t, period, usage, amount, dl);
        vm.prank(provider);
        settler.settle(t, buyer, period, usage, amount, dl, v, r, s);
    }

    // ---- the circuits are the price, at every width ----
    function testFuzz_demo_quote_matches_formula(uint16 u) public view { assertEq(settler.quote(tDemo, u), refDemo(u)); }
    function testFuzz_wide_quote_matches_formula(uint16 u) public view { assertEq(settler.quote(tWide, u), refWide(u)); }
    function testFuzz_wide32_quote_matches_formula(uint16 u) public view { assertEq(settler.quote(tWide32, u), refWide32(u)); }

    function test_range_per_period_is_wider_than_v1() public view {
        assertEq(settler.maxPerPeriod(tDemo), 16_777_215);                 // 16.77 USDC (the V1 ceiling)
        assertEq(settler.maxPerPeriod(tWide), 16_777_215_000);             // 16,777 USDC
        assertEq(settler.maxPerPeriod(tWide32), 4_294_967_295);            // 4,294 USDC
        assertEq(settler.quote(tWide, 65_535), 2_166_050_000);             // 2,166.05 USDC for 65,535 calls in one period
        assertEq(settler.quote(tWide32, 50_000), 980_000_000);             // 980 USDC
        assertGt(settler.quote(tWide, 1_000), 16_777_215);                 // 50 USDC: above anything V1 could bill
    }

    function test_register_refuses_wrong_shapes_and_units() public {
        NetlistCircuits wrong = new NetlistCircuits(hex"00000002000003", 2, 1);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.NotAPriceCircuit.selector, uint32(2), uint32(1), uint32(0)));
        settler.registerTerms(wrong, 1, 1_000_000, 1);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.BadUnit.selector, uint64(0)));
        settler.registerTerms(demo, 1, 1_000_000, 0);
    }

    function test_unknown_terms_and_big_usage_are_refused() public {
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.UsageTooLarge.selector, uint256(65536)));
        settler.quote(tDemo, 65536);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.UnknownTerms.selector, uint256(99)));
        settler.quote(99, 5);
    }

    function test_eval_gas_cap_fails_closed() public {
        vm.prank(provider);
        uint256 tiny = settler.registerTerms(demo, 1, 10_000, 1);
        vm.expectRevert(TapeBillSettlerV3.EvalFailed.selector);
        settler.quote(tiny, 500);
    }

    // ---- settling with a signed amount ----
    function test_settle_pays_the_signed_amount_that_equals_the_circuit() public {
        uint256 amt = settleAt(tDemo, 1, 1500);
        assertEq(amt, 2_600_000);
        uint256 fee = amt * 30 / 10_000;
        assertEq(usdc.balanceOf(provider), amt - fee);
        assertEq(usdc.balanceOf(feeTo), fee);
    }

    function test_a_voucher_with_the_wrong_amount_is_refused() public {
        uint256 right = settler.quote(tDemo, 1500);
        uint256 dl = block.timestamp + 1 hours;
        // the buyer signed a LOWER amount than the circuit says: the provider cannot collect on it
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 1500, right - 1, dl);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.PriceMismatch.selector, right, right - 1));
        settler.settle(tDemo, buyer, 1, 1500, right - 1, dl, v, r, s);
        // and the provider cannot raise the signed amount: the signature no longer matches
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.BadSignature.selector);
        settler.settle(tDemo, buyer, 1, 1500, right + 1, dl, v, r, s);
    }

    function test_wide_terms_settle_above_the_v1_ceiling() public {
        uint256 amt = settleAt(tWide, 1, 30_000); // 10,000 x 0.05 + 20,000 x 0.03 = 1,100 USDC
        assertEq(amt, 1_100_000_000);
        assertEq(usdc.balanceOf(provider) + usdc.balanceOf(feeTo), amt);
        uint256 amt2 = settleAt(tWide32, 1, 40_000); // 39,000 x 0.02 = 780 USDC
        assertEq(amt2, 780_000_000);
    }

    function test_cumulative_vouchers_pay_only_the_difference() public {
        settleAt(tWide, 7, 1500);
        settleAt(tWide, 7, 12_000);
        (uint256 usage, uint256 paid) = settler.periods(tWide, buyer, 7);
        assertEq(usage, 12_000);
        assertEq(paid, refWide(12_000));
        assertEq(usdc.balanceOf(provider) + usdc.balanceOf(feeTo), refWide(12_000));
    }

    function test_old_voucher_cannot_be_replayed() public {
        uint256 amt = settleAt(tDemo, 1, 1500);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 1500, amt, dl);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.UsageNotIncreasing.selector, uint256(1500), uint256(1500)));
        settler.settle(tDemo, buyer, 1, 1500, amt, dl, v, r, s);
    }

    function test_voucher_is_bound_to_its_terms_id() public {
        uint256 amt = settler.quote(tDemo, 1500);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 1500, amt, dl);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.BadSignature.selector);
        settler.settle(tWide32, buyer, 1, 1500, amt, dl, v, r, s);
    }

    function test_forged_and_malleable_signatures_are_refused() public {
        uint256 amt = settler.quote(tDemo, 9000);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(0xBAD, tDemo, 1, 9000, amt, dl);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.BadSignature.selector);
        settler.settle(tDemo, buyer, 1, 9000, amt, dl, v, r, s);
        // the high-s twin of a valid signature recovers the same signer but is refused
        (v, r, s) = sign(buyerKey, tDemo, 1, 9000, amt, dl);
        uint256 n = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141;
        bytes32 s2 = bytes32(n - uint256(s));
        uint8 v2 = v == 27 ? 28 : 27;
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.BadSignature.selector);
        settler.settle(tDemo, buyer, 1, 9000, amt, dl, v2, r, s2);
    }

    function test_expired_voucher_is_refused() public {
        uint256 amt = settler.quote(tDemo, 1500);
        uint256 dl = block.timestamp + 10;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 1500, amt, dl);
        vm.warp(block.timestamp + 11);
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.VoucherExpired.selector);
        settler.settle(tDemo, buyer, 1, 1500, amt, dl, v, r, s);
    }

    function test_only_the_provider_settles() public {
        uint256 amt = settler.quote(tDemo, 1500);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 1500, amt, dl);
        vm.expectRevert(TapeBillSettlerV3.NotProvider.selector);
        settler.settle(tDemo, buyer, 1, 1500, amt, dl, v, r, s);
    }

    function test_insufficient_deposit_is_refused() public {
        vm.prank(buyer);
        settler.requestWithdrawal(tDemo, 15_000_000);
        vm.warp(block.timestamp + 1 days);
        vm.prank(buyer);
        settler.withdraw(tDemo);
        uint256 amt = settler.quote(tDemo, 60000);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 60000, amt, dl);
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.InsufficientDeposit.selector, amt, uint256(5_000_000)));
        settler.settle(tDemo, buyer, 1, 60000, amt, dl, v, r, s);
    }

    function test_withdrawal_waits_and_still_pays_served_calls() public {
        vm.prank(buyer);
        settler.requestWithdrawal(tDemo, 20_000_000);
        uint256 amt = settleAt(tDemo, 1, 1500);
        assertEq(usdc.balanceOf(provider) + usdc.balanceOf(feeTo), amt);
        vm.prank(buyer);
        vm.expectRevert();
        settler.withdraw(tDemo);
        vm.warp(block.timestamp + 1 days);
        uint256 before = usdc.balanceOf(buyer);
        vm.prank(buyer);
        settler.withdraw(tDemo);
        assertEq(usdc.balanceOf(buyer) - before, 20_000_000 - amt);
    }

    /// Settle gas with the real 1,143-gate demo circuit (reported in the README; the interpreter here is the test kit, the live
    /// TapeOut eval() is measured on the fork by script/GasFork.s.sol).
    function test_gas_settle_demo() public {
        uint256 amt = settler.quote(tDemo, 150);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = sign(buyerKey, tDemo, 1, 150, amt, dl);
        vm.prank(provider);
        uint256 g = gasleft();
        settler.settle(tDemo, buyer, 1, 150, amt, dl, v, r, s);
        emit log_named_uint("settle gas (test interpreter)", g - gasleft());
    }

    // ---- V3: pinned prices and batch settlement ----
    function refInfer(uint256 u) internal pure returns (uint256) {
        uint256 b = u > 20 ? u - 20 : 0;
        uint256 units = b * 10;
        return (units < 2000 ? units : 2000) * 1000;
    }

    function testFuzz_inference_quote_matches_formula(uint16 u) public view { assertEq(settler.quote(tInfer, u), refInfer(u)); }

    function voucherOf(uint256 key, address who, uint256 t, uint32 period, uint256 usage) internal view returns (TapeBillSettlerV3.Voucher memory x) {
        uint256 amount = settler.quote(t, usage);
        uint256 dl = block.timestamp + 1 hours;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, settler.voucherDigest(t, who, period, usage, amount, dl));
        x = TapeBillSettlerV3.Voucher(who, period, usage, amount, dl, v, r, s);
    }

    function settleV(uint256 t, TapeBillSettlerV3.Voucher memory x) internal returns (uint256 g) {
        vm.prank(provider);
        g = gasleft();
        settler.settle(t, x.buyer, x.period, x.usage, x.amount, x.deadline, x.v, x.r, x.s);
        g = g - gasleft();
    }

    function test_first_settle_pins_the_price_and_later_settles_reuse_it() public {
        assertEq(settler.pinnedPlusOne(tDemo, 150), 0);
        uint256 g1 = settleV(tDemo, voucherOf(buyerKey, buyer, tDemo, 1, 150));
        assertEq(settler.pinnedPlusOne(tDemo, 150), refDemo(150) + 1);
        // another buyer, same usage: no eval
        uint256 g2 = settleV(tDemo, voucherOf(buyer2Key, buyer2, tDemo, 1, 150));
        // the same buyer, another period, same usage: no eval either
        uint256 g3 = settleV(tDemo, voucherOf(buyerKey, buyer, tDemo, 2, 150));
        emit log_named_uint("settle gas, first at usage 150 (eval + pin, test interpreter)", g1);
        emit log_named_uint("settle gas, pinned usage 150 (another buyer)", g2);
        emit log_named_uint("settle gas, pinned usage 150 (next period)", g3);
        assertLt(g2, 140_000);
        assertLt(g3, 140_000);
        assertGt(g1, 10 * g2);
        (, uint256 paid) = settler.periods(tDemo, buyer2, 1);
        assertEq(paid, refDemo(150));
    }

    function test_pins_are_per_terms_id() public {
        settleV(tDemo, voucherOf(buyerKey, buyer, tDemo, 1, 150));
        assertEq(settler.pinnedPlusOne(tWide, 150), 0);
        assertEq(settler.quote(tWide, 150), refWide(150));  // terms 1 still runs its own circuit x its own unit
    }

    function test_pinned_price_always_equals_the_circuit() public {
        for (uint256 u = 95; u < 110; u++) {
            uint256 p = settler.price(tDemo, u);   // anyone can pin
            assertEq(p, settler.evalPrice(tDemo, u));
            assertEq(settler.quote(tDemo, u), p);
            assertEq(p, refDemo(u));
        }
    }

    function test_price_refuses_out_of_range_usage() public {
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.UsageTooLarge.selector, 65_536));
        settler.price(tDemo, 65_536);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.UnknownTerms.selector, 99));
        settler.price(99, 1);
    }

    function test_a_wrong_amount_is_refused_even_when_pinned() public {
        settler.price(tDemo, 150);
        uint256 dl = block.timestamp + 1 hours;
        uint256 wrong = refDemo(150) + 1;
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, settler.voucherDigest(tDemo, buyer, 1, 150, wrong, dl));
        vm.prank(provider);
        vm.expectRevert(abi.encodeWithSelector(TapeBillSettlerV3.PriceMismatch.selector, refDemo(150), wrong));
        settler.settle(tDemo, buyer, 1, 150, wrong, dl, v, r, s);
    }

    function test_settle_batch_pays_each_buyer_once() public {
        TapeBillSettlerV3.Voucher[] memory vs = new TapeBillSettlerV3.Voucher[](2);
        vs[0] = voucherOf(buyerKey, buyer, tDemo, 7, 1234);
        vs[1] = voucherOf(buyer2Key, buyer2, tDemo, 7, 1234);
        uint256 before = usdc.balanceOf(provider);
        vm.prank(provider);
        uint256 g = gasleft();
        settler.settleBatch(tDemo, vs);
        emit log_named_uint("settleBatch gas, 2 buyers at the same usage (one eval)", g - gasleft());
        uint256 amt = refDemo(1234);
        assertEq(usdc.balanceOf(provider) - before, 2 * (amt - amt * 30 / 10_000));
        (uint256 u2, uint256 p2) = settler.periods(tDemo, buyer2, 7);
        assertEq(u2, 1234); assertEq(p2, amt);
    }

    function test_settle_batch_is_all_or_nothing_and_provider_only() public {
        TapeBillSettlerV3.Voucher[] memory vs = new TapeBillSettlerV3.Voucher[](2);
        vs[0] = voucherOf(buyerKey, buyer, tDemo, 8, 500);
        vs[1] = voucherOf(buyer2Key, buyer2, tDemo, 8, 500);
        vs[1].amount += 1;  // tampered: the signature no longer matches
        vm.prank(provider);
        vm.expectRevert(TapeBillSettlerV3.BadSignature.selector);
        settler.settleBatch(tDemo, vs);
        (uint256 u0,) = settler.periods(tDemo, buyer, 8);
        assertEq(u0, 0);  // the first voucher was rolled back too
        vs[1] = voucherOf(buyer2Key, buyer2, tDemo, 8, 500);
        vm.prank(address(0xBAD));
        vm.expectRevert(TapeBillSettlerV3.NotProvider.selector);
        settler.settleBatch(tDemo, vs);
    }

    function test_inference_circuit_settles_cheaper_than_the_demo() public {
        uint256 gDemo = settleV(tDemo, voucherOf(buyerKey, buyer, tDemo, 9, 150));
        uint256 gInf = settleV(tInfer, voucherOf(buyerKey, buyer, tInfer, 9, 150));
        emit log_named_uint("first settle, demo circuit 1,143 gates (test interpreter)", gDemo);
        emit log_named_uint("first settle, inference circuit 257 gates (test interpreter)", gInf);
        assertLt(gInf * 3, gDemo);
        (, uint256 paid) = settler.periods(tInfer, buyer, 9);
        assertEq(paid, refInfer(150));
    }

    function test_deposit_for_funds_a_gasless_buyer_key() public {
        uint256 k3 = 0xC0C; address b3 = vm.addr(k3);
        usdc.mint(address(this), 1_000_000);
        usdc.approve(address(settler), type(uint256).max);
        settler.depositFor(tDemo, b3, 100_000);
        (uint256 d,,) = settler.accounts(tDemo, b3);
        assertEq(d, 100_000);
        settleV(tDemo, voucherOf(k3, b3, tDemo, 1, 150));
        (uint256 d2,,) = settler.accounts(tDemo, b3);
        assertEq(d2, 0);
        vm.expectRevert();  // the funder cannot pull it back: only the buyer can
        settler.requestWithdrawal(tDemo, 1);
    }
}
