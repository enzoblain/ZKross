// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {Deploy} from "../script/Deploy.s.sol";

/// The deploy script's testnet-only guards. Its success path is not run here:
/// it writes deploy-out/31337.json, which would overwrite the file of a local
/// anvil deployment.
contract DeployTest is Test {
    Deploy deploy;

    function setUp() public {
        deploy = new Deploy();
    }

    function test_refusesAChainOtherThanAnvilAndSepolia() public {
        vm.chainId(1);
        vm.expectRevert(bytes("testnet only: anvil or Sepolia"));
        deploy.run();
    }

    function test_refusesATokenOtherThanCirclesUsdcOnSepolia() public {
        vm.chainId(11155111);
        vm.setEnv("ZKROSS_TOKEN", vm.toString(makeAddr("notUsdc")));
        vm.expectRevert(bytes("Sepolia must use Circle's USDC"));
        deploy.run();
    }
}
