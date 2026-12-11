// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {MockUSDC} from "../src/MockUSDC.sol";

/// The local stand-in for USDC behaves like the ERC-20 the pool expects.
contract MockUSDCTest is Test {
    MockUSDC token;
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        token = new MockUSDC();
        token.mint(alice, 100);
    }

    function test_hasUsdcDecimals() public view {
        assertEq(token.decimals(), 6);
        assertEq(token.owner(), address(this));
    }

    function test_mintIsOwnerOnly() public {
        vm.expectRevert(MockUSDC.NotOwner.selector);
        vm.prank(alice);
        token.mint(alice, 1);
        assertEq(token.totalSupply(), 100);
    }

    function test_transferMovesBalance() public {
        vm.expectEmit(address(token));
        emit MockUSDC.Transfer(alice, bob, 40);
        vm.prank(alice);
        assertTrue(token.transfer(bob, 40));
        assertEq(token.balanceOf(alice), 60);
        assertEq(token.balanceOf(bob), 40);
    }

    function test_transferRefusesMoreThanTheBalance() public {
        vm.expectRevert(MockUSDC.InsufficientBalance.selector);
        vm.prank(alice);
        token.transfer(bob, 101);
    }

    function test_transferFromSpendsTheAllowance() public {
        vm.prank(alice);
        token.approve(bob, 50);
        vm.prank(bob);
        assertTrue(token.transferFrom(alice, bob, 30));
        assertEq(token.allowance(alice, bob), 20);
        assertEq(token.balanceOf(bob), 30);
    }

    function test_transferFromRefusesMoreThanTheAllowance() public {
        vm.prank(alice);
        token.approve(bob, 10);
        vm.expectRevert(MockUSDC.InsufficientAllowance.selector);
        vm.prank(bob);
        token.transferFrom(alice, bob, 11);
    }

    function test_infiniteAllowanceIsNeverDecreased() public {
        vm.prank(alice);
        token.approve(bob, type(uint256).max);
        vm.prank(bob);
        token.transferFrom(alice, bob, 30);
        assertEq(token.allowance(alice, bob), type(uint256).max);
    }
}
