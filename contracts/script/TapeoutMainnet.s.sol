// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console2} from "forge-std/Script.sol";

interface ITransistors {
    function mint(uint256 id, uint256 amount) external payable;
    function mintPrice() external view returns (uint256);
    function protocolFee() external view returns (uint256);
    function balanceOf(address a, uint256 id) external view returns (uint256);
}
interface ITapeCircuits {
    function tapeout(bytes calldata nl, uint32 nIn, uint32 nOut) external payable returns (uint256);
    function TAPEOUT_FEE() external view returns (uint256);
    function transistors() external view returns (address);
    function eval(uint256 id, bytes calldata inputs) external view returns (bytes memory);
}

/// Step 1 on X Layer MAINNET: free-mint the NAND transistors on the "ICAT-Flame Chip" processor and tape out our compiled price netlist
/// (demo-market-data-v1, 1,143 NAND, 16-in/24-out). Rehearsed on a mainnet fork (fork/rehearsal.json: eval() = the formula on 11 usages).
/// Key from the environment (PROVIDER_KEY), loaded in-process by run-mainnet.sh. Writes deployments/196-circuit.json.
contract TapeoutMainnet is Script {
    ITapeCircuits constant CIRCUITS = ITapeCircuits(0x244fA5B479096A8f3493b3Dbb9122b7DB18D15c8);

    function run() external {
        require(block.chainid == 196, "X Layer mainnet only");
        uint256 pk = vm.envUint("PROVIDER_KEY");
        address me = vm.addr(pk);
        bytes memory nl = vm.parseBytes(string.concat("0x", vm.readFile("../circuit/demo-market-data-v1.netlist.hex")));
        uint256 gates = nl.length / 7;
        ITransistors t = ITransistors(CIRCUITS.transistors());
        require(t.mintPrice() == 0, "mint is no longer free: stop");
        uint256 need = gates + 10;
        uint256 have = t.balanceOf(me, 0);
        uint256 fee = CIRCUITS.TAPEOUT_FEE();
        require(fee <= 0.002 ether, "tapeout fee above 0.002 OKB: stop");
        vm.startBroadcast(pk);
        if (have < need) t.mint{value: t.protocolFee()}(0, need - have);
        uint256 id = CIRCUITS.tapeout{value: fee}(nl, 16, 24);
        vm.stopBroadcast();
        bytes memory out = CIRCUITS.eval(id, hex"e204");          // usage 1250 (LSB-first) -> 2,225,000 micro-USDC under the demo terms
        uint256 amt = uint8(out[0]) | (uint256(uint8(out[1])) << 8) | (uint256(uint8(out[2])) << 16);
        require(amt == 2_225_000, "live eval differs from the formula");
        string memory o = "c";
        vm.serializeAddress(o, "circuits", address(CIRCUITS));
        vm.serializeUint(o, "gates", gates);
        string memory json = vm.serializeUint(o, "circuitId", id);
        vm.writeJson(json, "deployments/196-circuit.json");
        console2.log("circuit id", id);
    }
}
