// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ICircuits, IERC20} from "./TapeBillSettler.sol";

/// @title TapeBillSettlerV2
/// @notice Pay-per-call billing where the PRICE FORMULA is a public TapeOut circuit (same model as V1), with two changes:
///         1. The buyer's EIP-712 voucher signs the cumulative AMOUNT as well as the usage. settle() pays only when the circuit's
///            quote(usage) equals the signed amount, so a voucher is a complete invoice: the buyer agreed to exactly that price.
///         2. Wider range per period: each terms id has a `unit` (token base units per circuit output step) and the circuit may
///            output 24 or 32 bits. 24 bits x unit 1 = 16.77 USDC (V1), 24 bits x unit 1,000 = 16,777 USDC, 32 bits x unit 1 =
///            4,294 USDC, 32 bits x unit 1,000 = 4.29M USDC per buyer per period.
contract TapeBillSettlerV2 {
    struct Terms {
        address provider;     // receives payments
        ICircuits circuits;   // the TapeOut circuits contract holding the price circuit
        uint256 circuitId;    // the price circuit: 16-bit usage in, 24- or 32-bit amount (in units) out
        uint64 evalGas;       // gas cap for one eval() (a stranger's circuit can't burn unlimited gas)
        uint64 unit;          // token base units per circuit output step (1 = the output is the amount itself)
        uint8 amountBits;     // 24 or 32
    }

    struct Account {          // one buyer under one terms id
        uint256 deposit;      // unspent deposit
        uint256 pendingWithdrawal;
        uint64 unlockAt;      // a withdrawal waits WITHDRAW_DELAY, so the provider can still settle calls already served
    }

    struct Period {           // usage restarts each billing period (the circuit prices one period's usage)
        uint256 usage;        // highest cumulative usage settled in this period
        uint256 paid;         // = quote(usage)
    }

    uint32 public constant USAGE_BITS = 16;
    uint256 public constant FEE_BPS = 30;            // 0.3% of each settled amount goes to the protocol: the revenue model
    uint64 public constant WITHDRAW_DELAY = 1 days;
    uint64 public constant MAX_UNIT = 1e12;
    bytes32 public constant VOUCHER_TYPEHASH =
        keccak256("Voucher(uint256 termsId,address buyer,uint32 period,uint256 usage,uint256 amount,uint256 deadline)");

    IERC20 public immutable token;         // USDC on X Layer
    address public immutable feeTo;
    bytes32 public immutable DOMAIN_SEPARATOR;

    Terms[] public terms;
    mapping(uint256 => mapping(address => Account)) public accounts;
    mapping(uint256 => mapping(address => mapping(uint32 => Period))) public periods;

    event TermsRegistered(uint256 indexed termsId, address indexed provider, address circuits, uint256 circuitId, uint64 unit, uint8 amountBits);
    event Deposited(uint256 indexed termsId, address indexed buyer, uint256 amount);
    event Settled(uint256 indexed termsId, address indexed buyer, uint32 period, uint256 usage, uint256 cumulativeAmount, uint256 paidNow, uint256 fee);
    event WithdrawalRequested(uint256 indexed termsId, address indexed buyer, uint256 amount, uint64 unlockAt);
    event Withdrawn(uint256 indexed termsId, address indexed buyer, uint256 amount);

    error NotAPriceCircuit(uint32 nIn, uint32 nOut, uint32 nState);
    error BadUnit(uint64 unit);
    error UnknownTerms(uint256 termsId);
    error UsageTooLarge(uint256 usage);
    error UsageNotIncreasing(uint256 usage, uint256 settled);
    error PriceMismatch(uint256 quoted, uint256 signed);
    error VoucherExpired();
    error BadSignature();
    error EvalFailed();
    error AmountWentDown(uint256 cumulativeAmount, uint256 alreadyPaid);
    error InsufficientDeposit(uint256 needed, uint256 deposit);
    error NotProvider();
    error TransferFailed();
    error StillLocked(uint64 unlockAt);
    error NothingRequested();

    constructor(IERC20 token_, address feeTo_) {
        token = token_;
        feeTo = feeTo_;
        DOMAIN_SEPARATOR = keccak256(abi.encode(
            keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
            keccak256("TapeBill"), keccak256("2"), block.chainid, address(this)));
    }

    /// @notice Publish price terms. The circuit must be combinational (no state), 16 bits in, 24 or 32 bits out.
    function registerTerms(ICircuits circuits, uint256 circuitId, uint64 evalGas, uint64 unit) external returns (uint256 termsId) {
        (uint32 nIn, uint32 nOut, uint32 nState,) = circuits.circuitInfo(circuitId);
        if (nIn != USAGE_BITS || (nOut != 24 && nOut != 32) || nState != 0) revert NotAPriceCircuit(nIn, nOut, nState);
        if (unit == 0 || unit > MAX_UNIT) revert BadUnit(unit);
        termsId = terms.length;
        terms.push(Terms(msg.sender, circuits, circuitId, evalGas, unit, uint8(nOut)));
        emit TermsRegistered(termsId, msg.sender, address(circuits), circuitId, unit, uint8(nOut));
    }

    /// @notice What `usage` calls cost under these terms, in token base units: the circuit's own answer x unit (read-only, free).
    function quote(uint256 termsId, uint256 usage) public view returns (uint256 amount) {
        if (usage >= (1 << USAGE_BITS)) revert UsageTooLarge(usage);
        if (termsId >= terms.length) revert UnknownTerms(termsId);
        Terms memory t = terms[termsId];
        // eval() input packing: bit i of the usage in byte i/8, bit i%8 (LSB first, little-endian bytes)
        bytes memory input = abi.encodePacked(uint8(usage), uint8(usage >> 8));
        (bool ok, bytes memory ret) = address(t.circuits).staticcall{gas: t.evalGas}(abi.encodeCall(ICircuits.eval, (t.circuitId, input)));
        if (!ok || ret.length < 64) revert EvalFailed();
        bytes memory out = abi.decode(ret, (bytes));
        uint256 nBytes = t.amountBits / 8;
        if (out.length < nBytes) revert EvalFailed();
        for (uint256 i = 0; i < nBytes; i++) amount |= uint256(uint8(out[i])) << (8 * i);
        amount *= t.unit;
    }

    /// @notice The most one buyer can owe in one period under these terms (the circuit's output range x unit).
    function maxPerPeriod(uint256 termsId) external view returns (uint256) {
        Terms memory t = terms[termsId];
        return ((uint256(1) << t.amountBits) - 1) * t.unit;
    }

    function deposit(uint256 termsId, uint256 amount) external {
        if (termsId >= terms.length) revert UnknownTerms(termsId);
        accounts[termsId][msg.sender].deposit += amount;
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        emit Deposited(termsId, msg.sender, amount);
    }

    /// @notice The EIP-712 digest a buyer signs for a voucher (exposed so clients and gateways can cross-check their encoding).
    function voucherDigest(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 amount, uint256 deadline)
        public view returns (bytes32)
    {
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR,
            keccak256(abi.encode(VOUCHER_TYPEHASH, termsId, buyer, period, usage, amount, deadline))));
    }

    /// @notice Provider settles a buyer's signed cumulative voucher for one period: pays amount - alreadyPaid, minus the 0.3% fee.
    ///         The signed amount must equal the circuit's quote for the signed usage.
    function settle(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 amount, uint256 deadline,
        uint8 v, bytes32 r, bytes32 s) external
    {
        Terms memory t = terms[termsId];
        if (msg.sender != t.provider) revert NotProvider();
        if (block.timestamp > deadline) revert VoucherExpired();
        // reject malleable (high-s) signatures; ecrecover alone accepts both forms
        if (uint256(s) > 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0) revert BadSignature();
        address signer = ecrecover(voucherDigest(termsId, buyer, period, usage, amount, deadline), v, r, s);
        if (signer == address(0) || signer != buyer) revert BadSignature();

        Period storage p = periods[termsId][buyer][period];
        if (usage <= p.usage) revert UsageNotIncreasing(usage, p.usage);
        uint256 cumulative = quote(termsId, usage);
        if (cumulative != amount) revert PriceMismatch(cumulative, amount);
        if (cumulative < p.paid) revert AmountWentDown(cumulative, p.paid);
        uint256 due = cumulative - p.paid;
        Account storage a = accounts[termsId][buyer];
        uint256 available = a.deposit + a.pendingWithdrawal;   // a pending withdrawal still answers for calls already served
        if (due > available) revert InsufficientDeposit(due, available);
        if (due > a.deposit) { a.pendingWithdrawal -= due - a.deposit; a.deposit = 0; } else { a.deposit -= due; }
        uint256 fee = due * FEE_BPS / 10_000;

        p.usage = usage;
        p.paid = cumulative;
        if (!token.transfer(t.provider, due - fee)) revert TransferFailed();
        if (fee > 0 && !token.transfer(feeTo, fee)) revert TransferFailed();
        emit Settled(termsId, buyer, period, usage, cumulative, due, fee);
    }

    /// @notice A buyer asks for unspent deposit back. It stays available to settle calls already served for WITHDRAW_DELAY.
    function requestWithdrawal(uint256 termsId, uint256 amount) external {
        Account storage a = accounts[termsId][msg.sender];
        a.deposit -= amount;  // reverts on underflow
        a.pendingWithdrawal += amount;
        a.unlockAt = uint64(block.timestamp) + WITHDRAW_DELAY;
        emit WithdrawalRequested(termsId, msg.sender, amount, a.unlockAt);
    }

    function withdraw(uint256 termsId) external {
        Account storage a = accounts[termsId][msg.sender];
        uint256 amount = a.pendingWithdrawal;
        if (amount == 0) revert NothingRequested();
        if (block.timestamp < a.unlockAt) revert StillLocked(a.unlockAt);
        a.pendingWithdrawal = 0;
        if (!token.transfer(msg.sender, amount)) revert TransferFailed();
        emit Withdrawn(termsId, msg.sender, amount);
    }

    function termsCount() external view returns (uint256) { return terms.length; }
}
