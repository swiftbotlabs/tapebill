// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice A TapeOut circuits contract (ERC-721 of netlists) as deployed on X Layer: eval() runs a circuit, read-only.
interface ICircuits {
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
    function circuitInfo(uint256 id) external view returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount);
}

interface IERC20 {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title TapeBillSettler
/// @notice Pay-per-call billing where the PRICE FORMULA is a public TapeOut circuit. A provider registers "terms" = (circuits
///         contract, circuit id). A buyer deposits USDC (any ERC-20 fixed at deploy) and signs cumulative usage vouchers (EIP-712). Settling asks the circuit
///         what that usage costs (eval, gas-capped) and pays the difference since the last settle. Anyone can recompute any invoice
///         for free with quote(), which is the same eval() call.
contract TapeBillSettler {
    struct Terms {
        address provider;     // receives payments
        ICircuits circuits;   // the TapeOut circuits contract holding the price circuit
        uint256 circuitId;    // the price circuit: 16-bit usage in, 24-bit amount (token base units) out
        uint64 evalGas;       // gas cap for one eval() (a stranger's circuit can't burn unlimited gas)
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
    uint32 public constant AMOUNT_BITS = 24;
    uint256 public constant FEE_BPS = 30;
    uint64 public constant WITHDRAW_DELAY = 1 days;  // 0.3% of each settled amount goes to the protocol: the revenue model
    bytes32 public constant VOUCHER_TYPEHASH =
        keccak256("Voucher(uint256 termsId,address buyer,uint32 period,uint256 usage,uint256 deadline)");

    IERC20 public immutable token;         // the settlement token (USDC on X Layer in the live deployment)
    address public immutable feeTo;
    bytes32 public immutable DOMAIN_SEPARATOR;

    Terms[] public terms;
    mapping(uint256 => mapping(address => Account)) public accounts;
    mapping(uint256 => mapping(address => mapping(uint32 => Period))) public periods;

    event TermsRegistered(uint256 indexed termsId, address indexed provider, address circuits, uint256 circuitId);
    event Deposited(uint256 indexed termsId, address indexed buyer, uint256 amount);
    event Settled(uint256 indexed termsId, address indexed buyer, uint32 period, uint256 usage, uint256 cumulativeAmount, uint256 paidNow, uint256 fee);
    event WithdrawalRequested(uint256 indexed termsId, address indexed buyer, uint256 amount, uint64 unlockAt);
    event Withdrawn(uint256 indexed termsId, address indexed buyer, uint256 amount);

    error NotAPriceCircuit(uint32 nIn, uint32 nOut, uint32 nState);
    error UsageTooLarge(uint256 usage);
    error UsageNotIncreasing(uint256 usage, uint256 settled);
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
            keccak256("TapeBill"), keccak256("1"), block.chainid, address(this)));
    }

    /// @notice Publish price terms. The circuit must be combinational (no state), 16 bits in, 24 bits out.
    function registerTerms(ICircuits circuits, uint256 circuitId, uint64 evalGas) external returns (uint256 termsId) {
        (uint32 nIn, uint32 nOut, uint32 nState,) = circuits.circuitInfo(circuitId);
        if (nIn != USAGE_BITS || nOut != AMOUNT_BITS || nState != 0) revert NotAPriceCircuit(nIn, nOut, nState);
        termsId = terms.length;
        terms.push(Terms(msg.sender, circuits, circuitId, evalGas));
        emit TermsRegistered(termsId, msg.sender, address(circuits), circuitId);
    }

    /// @notice What `usage` calls cost under these terms: the circuit's own answer, free to call (read-only).
    function quote(uint256 termsId, uint256 usage) public view returns (uint256 amount) {
        if (usage >= (1 << USAGE_BITS)) revert UsageTooLarge(usage);
        Terms memory t = terms[termsId];
        // eval() input packing: bit i of the usage in byte i/8, bit i%8 (LSB first, little-endian bytes)
        bytes memory input = abi.encodePacked(uint8(usage), uint8(usage >> 8));
        (bool ok, bytes memory ret) = address(t.circuits).staticcall{gas: t.evalGas}(abi.encodeCall(ICircuits.eval, (t.circuitId, input)));
        if (!ok || ret.length < 64) revert EvalFailed();
        bytes memory out = abi.decode(ret, (bytes));
        if (out.length < AMOUNT_BITS / 8) revert EvalFailed();
        for (uint256 i = 0; i < AMOUNT_BITS / 8; i++) amount |= uint256(uint8(out[i])) << (8 * i);
    }

    function deposit(uint256 termsId, uint256 amount) external {
        require(termsId < terms.length);
        accounts[termsId][msg.sender].deposit += amount;
        if (!token.transferFrom(msg.sender, address(this), amount)) revert TransferFailed();
        emit Deposited(termsId, msg.sender, amount);
    }

    /// @notice Provider settles a buyer's signed cumulative usage for one period: pays quote(usage) - alreadyPaid, minus the 0.3% fee.
    function settle(uint256 termsId, address buyer, uint32 period, uint256 usage, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external
    {
        Terms memory t = terms[termsId];
        if (msg.sender != t.provider) revert NotProvider();
        if (block.timestamp > deadline) revert VoucherExpired();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR,
            keccak256(abi.encode(VOUCHER_TYPEHASH, termsId, buyer, period, usage, deadline))));
        address signer = ecrecover(digest, v, r, s);
        if (signer == address(0) || signer != buyer) revert BadSignature();

        Period storage p = periods[termsId][buyer][period];
        if (usage <= p.usage) revert UsageNotIncreasing(usage, p.usage);
        uint256 cumulative = quote(termsId, usage);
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
