// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

/// @title Stand-in for USDC in local tests and anvil deployments.
/// @notice A minimal ERC-20 with USDC's 6 decimals, minted only by its owner.
/// Never deployed on a public chain: on Sepolia the pool uses Circle's USDC
/// (`script/Deploy.s.sol` refuses anything else).
contract MockUSDC {
    string public constant name = "Test USDC";
    string public constant symbol = "tUSDC";
    uint8 public constant decimals = 6;

    address public immutable owner;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    /// `mint` was called by someone other than the deployer.
    error NotOwner();
    /// The sender's balance is below the amount.
    error InsufficientBalance();
    /// The spender's allowance is below the amount.
    error InsufficientAllowance();

    constructor() {
        owner = msg.sender;
    }

    /// Creates `amount` for `to`. Owner only.
    function mint(address to, uint256 amount) external {
        if (msg.sender != owner) revert NotOwner();
        totalSupply += amount;
        balanceOf[to] += amount;
        emit Transfer(address(0), to, amount);
    }

    /// ERC-20 `approve`.
    function approve(address spender, uint256 amount) external returns (bool) {
        allowance[msg.sender][spender] = amount;
        emit Approval(msg.sender, spender, amount);
        return true;
    }

    /// ERC-20 `transfer`.
    function transfer(address to, uint256 amount) external returns (bool) {
        _transfer(msg.sender, to, amount);
        return true;
    }

    /// ERC-20 `transferFrom`; an allowance of `type(uint256).max` is never
    /// decreased.
    function transferFrom(address from, address to, uint256 amount) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < amount) revert InsufficientAllowance();
            allowance[from][msg.sender] = allowed - amount;
        }
        _transfer(from, to, amount);
        return true;
    }

    function _transfer(address from, address to, uint256 amount) private {
        uint256 bal = balanceOf[from];
        if (bal < amount) revert InsufficientBalance();
        unchecked {
            balanceOf[from] = bal - amount;
        }
        balanceOf[to] += amount;
        emit Transfer(from, to, amount);
    }
}
