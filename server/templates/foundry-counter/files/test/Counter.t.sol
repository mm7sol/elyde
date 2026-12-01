// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Counter} from "../src/Counter.sol";

/// Plain Solidity tests: forge runs every function whose name starts with "test".
/// A failed require() fails the test. Add forge-std later if you want cheatcodes.
contract CounterTest {
    Counter counter;

    function setUp() public {
        counter = new Counter();
        counter.setNumber(0);
    }

    function test_Increment() public {
        counter.increment();
        require(counter.number() == 1, "increment should add one");
    }

    function testFuzz_SetNumber(uint256 x) public {
        counter.setNumber(x);
        require(counter.number() == x, "setNumber should store the value");
    }
}
