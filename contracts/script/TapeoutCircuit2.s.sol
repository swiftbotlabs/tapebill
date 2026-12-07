// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";

interface ITransistors2 {
    function mint(uint256 id, uint256 amount) external payable;
    function mintPrice() external view returns (uint256);
    function protocolFee() external view returns (uint256);
    function balanceOf(address a, uint256 id) external view returns (uint256);
}
interface ITapeCircuits2 {
    function tapeout(bytes calldata nl, uint32 nIn, uint32 nOut) external payable returns (uint256);
    function TAPEOUT_FEE() external view returns (uint256);
    function transistors() external view returns (address);
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
    function circuitInfo(uint256 id) external view returns (uint32 nIn, uint32 nOut, uint32 nState, uint32 gateCount);
}

/// Circuit 2 on X Layer MAINNET: tape out the lean "inference-api-v1" price list (257 NAND, 16-in/24-out, unit 1,000:
/// 20 free calls a day, then 0.01 USDC per call, at most 2 USDC a day) on the SAME processor as circuit 1 (ICAT-Flame Chip).
/// Free-mints the missing NAND first. Checks the live eval() against the formula on 6 usages. Writes deployments/196<OUT_SUFFIX>-circuit2.json.
contract TapeoutCircuit2 is Script {
    ITapeCircuits2 constant CIRCUITS = ITapeCircuits2(0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8);

    function ref(uint256 u) internal pure returns (uint256) {
        uint256 b = u > 20 ? u - 20 : 0;
        uint256 units = b * 10;
        return units < 2000 ? units : 2000;  // circuit output, in units of 0.001 USDC
    }

    function out24(uint256 id, uint256 u) internal view returns (uint256) {
        bytes memory o = CIRCUITS.eval(id, abi.encodePacked(uint8(u), uint8(u >> 8)));
        return uint8(o[0]) | (uint256(uint8(o[1])) << 8) | (uint256(uint8(o[2])) << 16);
    }

    function run() external {
        require(block.chainid == 196, "X Layer mainnet (or a fork of it) only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        address me = vm.addr(pk);
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/inference-api-v1.netlist.hex")));
        uint256 gates = nl.length / 7;
        require(gates == 257, "unexpected netlist size");
        ITransistors2 t = ITransistors2(CIRCUITS.transistors());
        require(t.mintPrice() == 0, "mint is no longer free: stop");
        uint256 fee = CIRCUITS.TAPEOUT_FEE();
        require(fee <= 0.002 ether, "tapeout fee above 0.002 OKB: stop");
        require(t.protocolFee() <= 0.001 ether, "mint protocol fee above 0.001 OKB: stop");
        uint256 have = t.balanceOf(me, 0);
        uint256 need = gates + 2;
        vm.startBroadcast(pk);
        if (have < need) t.mint{value: t.protocolFee()}(0, need - have);
        uint256 id = CIRCUITS.tapeout{value: fee}(nl, 16, 24);
        vm.stopBroadcast();
        (uint32 nIn, uint32 nOut, uint32 nState, uint32 gc) = CIRCUITS.circuitInfo(id);
        require(nIn == 16 && nOut == 24 && nState == 0 && gc == gates, "circuitInfo differs");
        uint16[6] memory us = [uint16(0), 20, 21, 150, 220, 65535];
        for (uint256 i = 0; i < us.length; i++) require(out24(id, us[i]) == ref(us[i]), "live eval differs from the formula");
        string memory o = "c2";
        vm.serializeAddress(o, "circuits", address(CIRCUITS));
        vm.serializeUint(o, "gates", gates);
        vm.serializeString(o, "terms", "inference-api-v1");
        string memory json = vm.serializeUint(o, "circuitId", id);
        vm.writeJson(json, string.concat("deployments/196", vm.envOr("OUT_SUFFIX", string("")), "-circuit2.json"));
        console2.log("circuit 2 id", id);
    }
}
