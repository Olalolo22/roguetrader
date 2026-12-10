// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {CallLedger} from "../src/CallLedger.sol";

contract RejectsValue {
    receive() external payable {
        revert("no");
    }

    function payInto(CallLedger ledger, bytes32 id) external payable {
        ledger.pay{value: msg.value}(id);
    }
}

contract CallLedgerTest is Test {
    CallLedger ledger;

    address owner = address(this);
    address server = makeAddr("server");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    uint256 constant FEE = 5e16; // 0.05 USDC, 18-decimal native
    bytes32 constant ID = keccak256("call-1");
    bytes32 constant VERDICT = keccak256("verdict-json");
    bytes32 constant GRADE = keccak256("grade-json");

    function setUp() public {
        vm.warp(1_765_000_000);
        ledger = new CallLedger(server, FEE);
        vm.deal(alice, 10 ether);
        vm.deal(bob, 10 ether);
    }

    function _pay(address who, bytes32 id) internal {
        vm.prank(who);
        ledger.pay{value: FEE}(id);
    }

    function _anchor(bytes32 id, uint64 windowEndsAt) internal {
        vm.prank(server);
        ledger.anchor(id, 7, VERDICT, windowEndsAt);
    }

    // ------------------------------------------------------------ pay

    function test_pay_records_call() public {
        _pay(alice, ID);
        CallLedger.Call memory c = ledger.getCall(ID);
        assertEq(c.payer, alice);
        assertEq(c.amount, FEE);
        assertEq(uint8(c.status), uint8(CallLedger.Status.Paid));
        assertEq(c.paidAt, block.timestamp);
        assertEq(address(ledger).balance, FEE);
    }

    function test_pay_rejects_wrong_fee() public {
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WrongFee.selector, FEE - 1, FEE));
        ledger.pay{value: FEE - 1}(ID);
    }

    function test_pay_rejects_reused_request_id() public {
        _pay(alice, ID);
        vm.prank(bob);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.AlreadyUsed.selector, ID));
        ledger.pay{value: FEE}(ID);
    }

    // ------------------------------------------------------------ anchor

    function test_anchor_locks_verdict_and_time() public {
        _pay(alice, ID);
        uint64 windowEnds = uint64(block.timestamp + 6 hours);
        _anchor(ID, windowEnds);

        CallLedger.Call memory c = ledger.getCall(ID);
        assertEq(uint8(c.status), uint8(CallLedger.Status.Anchored));
        assertEq(c.anchoredAt, block.timestamp);
        assertEq(c.windowEndsAt, windowEnds);
        assertEq(c.morseEntryId, 7);
        assertEq(c.verdictSha256, VERDICT);
        assertEq(ledger.withdrawable(), FEE);
    }

    function test_anchor_only_server() public {
        _pay(alice, ID);
        vm.prank(alice);
        vm.expectRevert(CallLedger.NotServer.selector);
        ledger.anchor(ID, 7, VERDICT, uint64(block.timestamp + 1 hours));
    }

    function test_anchor_requires_payment() public {
        vm.prank(server);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WrongStatus.selector, ID, CallLedger.Status.None));
        ledger.anchor(ID, 7, VERDICT, uint64(block.timestamp + 1 hours));
    }

    function test_anchor_cannot_happen_twice() public {
        _pay(alice, ID);
        _anchor(ID, uint64(block.timestamp + 1 hours));
        vm.prank(server);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WrongStatus.selector, ID, CallLedger.Status.Anchored));
        ledger.anchor(ID, 8, VERDICT, uint64(block.timestamp + 2 hours));
    }

    function test_anchor_rejects_past_window_and_empty_digest() public {
        _pay(alice, ID);
        vm.startPrank(server);
        vm.expectRevert(
            abi.encodeWithSelector(CallLedger.WindowNotInFuture.selector, uint64(block.timestamp))
        );
        ledger.anchor(ID, 7, VERDICT, uint64(block.timestamp));
        vm.expectRevert(CallLedger.EmptyDigest.selector);
        ledger.anchor(ID, 7, bytes32(0), uint64(block.timestamp + 1 hours));
        vm.stopPrank();
    }

    // ------------------------------------------------------------ grade

    function test_grade_only_after_window() public {
        _pay(alice, ID);
        uint64 windowEnds = uint64(block.timestamp + 6 hours);
        _anchor(ID, windowEnds);

        vm.prank(server);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WindowStillOpen.selector, windowEnds));
        ledger.grade(ID, CallLedger.Outcome.Survived, GRADE);

        vm.warp(windowEnds);
        vm.prank(server);
        ledger.grade(ID, CallLedger.Outcome.BlewUp, GRADE);

        CallLedger.Call memory c = ledger.getCall(ID);
        assertEq(uint8(c.status), uint8(CallLedger.Status.Graded));
        assertEq(uint8(c.outcome), uint8(CallLedger.Outcome.BlewUp));
        assertEq(c.gradeSha256, GRADE);
        assertEq(c.gradedAt, windowEnds);
        // the verdict stays exactly as anchored
        assertEq(c.verdictSha256, VERDICT);
    }

    function test_grade_once_and_valid_outcome() public {
        _pay(alice, ID);
        uint64 windowEnds = uint64(block.timestamp + 1 hours);
        _anchor(ID, windowEnds);
        vm.warp(windowEnds + 1);

        vm.startPrank(server);
        vm.expectRevert(CallLedger.BadOutcome.selector);
        ledger.grade(ID, CallLedger.Outcome.None, GRADE);
        ledger.grade(ID, CallLedger.Outcome.Ungraded, GRADE);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WrongStatus.selector, ID, CallLedger.Status.Graded));
        ledger.grade(ID, CallLedger.Outcome.Survived, GRADE);
        vm.stopPrank();
    }

    // ------------------------------------------------------------ refunds

    function test_server_refund_returns_fee() public {
        _pay(alice, ID);
        uint256 before = alice.balance;
        vm.prank(server);
        ledger.refundByServer(ID);
        assertEq(alice.balance, before + FEE);
        assertEq(uint8(ledger.getCall(ID).status), uint8(CallLedger.Status.Refunded));
        assertEq(ledger.withdrawable(), 0);
    }

    function test_self_refund_waits_for_delay() public {
        _pay(alice, ID);
        uint64 availableAt = uint64(block.timestamp) + ledger.REFUND_DELAY();

        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.RefundTooEarly.selector, availableAt));
        ledger.refundSelf(ID);

        vm.prank(bob);
        vm.expectRevert(CallLedger.NotPayer.selector);
        ledger.refundSelf(ID);

        vm.warp(availableAt);
        uint256 before = alice.balance;
        vm.prank(alice);
        ledger.refundSelf(ID);
        assertEq(alice.balance, before + FEE);
    }

    function test_no_refund_after_anchor() public {
        _pay(alice, ID);
        _anchor(ID, uint64(block.timestamp + 1 hours));
        vm.warp(block.timestamp + 1 days);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.WrongStatus.selector, ID, CallLedger.Status.Anchored));
        ledger.refundSelf(ID);
    }

    function test_refunded_id_cannot_be_reused() public {
        _pay(alice, ID);
        vm.prank(server);
        ledger.refundByServer(ID);
        vm.prank(alice);
        vm.expectRevert(abi.encodeWithSelector(CallLedger.AlreadyUsed.selector, ID));
        ledger.pay{value: FEE}(ID);
    }

    function test_refund_to_contract_that_rejects_value_reverts_cleanly() public {
        RejectsValue r = new RejectsValue();
        vm.deal(address(this), 1 ether);
        r.payInto{value: FEE}(ledger, ID);
        vm.prank(server);
        vm.expectRevert(CallLedger.TransferFailed.selector);
        ledger.refundByServer(ID);
        // state rolled back, still refundable later
        assertEq(uint8(ledger.getCall(ID).status), uint8(CallLedger.Status.Paid));
    }

    // ------------------------------------------------------------ admin

    function test_withdraw_only_anchored_fees() public {
        _pay(alice, ID);
        _pay(bob, keccak256("call-2"));
        _anchor(ID, uint64(block.timestamp + 1 hours));

        address treasury = makeAddr("treasury");
        ledger.withdraw(treasury);
        assertEq(treasury.balance, FEE);
        // bob's unanchored fee is still in the contract and refundable
        assertEq(address(ledger).balance, FEE);
        vm.prank(server);
        ledger.refundByServer(keccak256("call-2"));
        assertEq(address(ledger).balance, 0);
    }

    function test_admin_only_owner() public {
        vm.startPrank(alice);
        vm.expectRevert(CallLedger.NotOwner.selector);
        ledger.setFee(1);
        vm.expectRevert(CallLedger.NotOwner.selector);
        ledger.setServer(alice);
        vm.expectRevert(CallLedger.NotOwner.selector);
        ledger.withdraw(alice);
        vm.stopPrank();
    }

    receive() external payable {}
}
