// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ICircuits, IERC20} from "../TapeBillSettler.sol";

/// Runs a TapeOut netlist exactly as decoded from the app (NAND = 0x00 a:u24 b:u24; signals 0/1 constants, then inputs LSB-first,
/// then each gate; outputs = the last nOut signals, packed LSB-first). Our Python simulator matches the real X Layer eval() on 14 live
/// circuits (tapebill/sim/chaincheck.json), so this stand-in runs the SAME compiled price circuit the provider would tape out.
contract NetlistCircuits is ICircuits {
    bytes public nl;
    uint32 public nIn;
    uint32 public nOut;
    constructor(bytes memory nl_, uint32 nIn_, uint32 nOut_) { nl = nl_; nIn = nIn_; nOut = nOut_; }

    function circuitInfo(uint256) external view returns (uint32, uint32, uint32, uint32) {
        return (nIn, nOut, 0, uint32(nl.length / 7));
    }

    function eval(uint256, bytes calldata inputs) external view returns (bytes memory out) {
        bytes memory n = nl;
        uint256 gates = n.length / 7;
        uint256 total = 2 + nIn + gates;
        bytes memory sig = new bytes(total);
        sig[1] = 0x01;
        for (uint256 i = 0; i < nIn; i++) sig[2 + i] = bytes1((uint8(inputs[i / 8]) >> (i % 8)) & 1);
        for (uint256 g = 0; g < gates; g++) {
            uint256 p = g * 7;
            require(uint8(n[p]) == 0, "only NAND");
            uint256 a = (uint256(uint8(n[p + 1])) << 16) | (uint256(uint8(n[p + 2])) << 8) | uint256(uint8(n[p + 3]));
            uint256 b = (uint256(uint8(n[p + 4])) << 16) | (uint256(uint8(n[p + 5])) << 8) | uint256(uint8(n[p + 6]));
            sig[2 + nIn + g] = (sig[a] == 0x01 && sig[b] == 0x01) ? bytes1(0x00) : bytes1(0x01);
        }
        out = new bytes((nOut + 7) / 8);
        for (uint256 j = 0; j < nOut; j++) {
            if (sig[total - nOut + j] == 0x01) out[j / 8] = bytes1(uint8(out[j / 8]) | uint8(1 << (j % 8)));
        }
    }
}

/// LOCAL/TESTNET ONLY: anyone can mint. Stands in for USDC (6 decimals) where no real token route exists.
contract MockUSDT is IERC20 {
    string public constant name = "TapeBill Test USD (testnet, no value)";
    string public constant symbol = "tUSD";
    uint8 public constant decimals = 6;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    function mint(address to, uint256 a) external { balanceOf[to] += a; }
    function approve(address s, uint256 a) external returns (bool) { allowance[msg.sender][s] = a; return true; }
    function transfer(address to, uint256 a) external returns (bool) { balanceOf[msg.sender] -= a; balanceOf[to] += a; return true; }
    function transferFrom(address f, address to, uint256 a) external returns (bool) {
        allowance[f][msg.sender] -= a; balanceOf[f] -= a; balanceOf[to] += a; return true;
    }
}

