// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Token} from "../src/Token.sol";

/// Plain Solidity tests: forge runs every function whose name starts with "test".
contract Spender {
    function pull(Token token, address from, address to, uint256 value) external {
        require(token.transferFrom(from, to, value), "transferFrom failed");
    }
}

contract TokenTest {
    Token token;
    address constant ALICE = address(0xA11CE);

    function setUp() public {
        token = new Token("Test Token", "TEST", 1000);
    }

    function test_SupplyGoesToDeployer() public view {
        require(token.totalSupply() == 1000e18, "supply");
        require(token.balanceOf(address(this)) == 1000e18, "deployer balance");
    }

    function test_Transfer() public {
        require(token.transfer(ALICE, 25e18), "transfer failed");
        require(token.balanceOf(ALICE) == 25e18, "alice balance");
        require(token.balanceOf(address(this)) == 975e18, "sender balance");
    }

    function test_TransferFromUsesAllowance() public {
        Spender spender = new Spender();
        token.approve(address(spender), 10e18);
        spender.pull(token, address(this), ALICE, 10e18);
        require(token.balanceOf(ALICE) == 10e18, "pulled");
        require(token.allowance(address(this), address(spender)) == 0, "allowance spent");
    }

    function test_CannotOverspend() public {
        (bool ok,) = address(token).call(abi.encodeCall(Token.transfer, (ALICE, 1001e18)));
        require(!ok, "should revert");
    }
}
