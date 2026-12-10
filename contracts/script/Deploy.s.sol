// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {CallLedger} from "../src/CallLedger.sol";

/// forge script script/Deploy.s.sol --rpc-url arc_testnet --broadcast
/// Env: DEPLOYER_PRIVATE_KEY, SERVER_ADDRESS, CHECK_FEE_WEI (optional, default 0.05 USDC = 5e16)
contract Deploy is Script {
    function run() external returns (CallLedger ledger) {
        uint256 pk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address server = vm.envAddress("SERVER_ADDRESS");
        uint256 fee = vm.envOr("CHECK_FEE_WEI", uint256(5e16));

        vm.startBroadcast(pk);
        ledger = new CallLedger(server, fee);
        vm.stopBroadcast();

        console.log("CallLedger deployed at", address(ledger));
        console.log("server", server);
        console.log("fee (18-decimal native USDC)", fee);
    }
}
