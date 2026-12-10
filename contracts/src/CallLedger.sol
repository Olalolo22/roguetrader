// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @title CallLedger
/// @notice RogueTrader's money and timestamp layer on Arc.
///
/// One "call" is one paid risk check. Its life:
///   1. pay      The user sends the check fee in native USDC (one transaction,
///               no approve step) under a random requestId they picked.
///   2. anchor   The server locks the verdict on Walrus through Morse, then
///               records the Morse entry ID and the verdict's sha256 here.
///               The block time proves the verdict existed before the window
///               closed.
///   3. grade    After the window ends (enforced here), the server records the
///               grade's sha256 and the outcome.
///
/// If the server never anchors a verdict, the payer can take the fee back
/// themselves after REFUND_DELAY. The server can also refund straight away
/// when a Morse write fails.
///
/// Arc note: native USDC uses 18 decimals for msg.value and balances. The
/// ERC-20 view at 0x3600...0000 uses 6. This contract only ever touches the
/// native side, so every amount here is 18-decimal.
contract CallLedger {
    // ---------------------------------------------------------------- types

    enum Status {
        None,
        Paid,
        Anchored,
        Graded,
        Refunded
    }

    enum Outcome {
        None,
        Survived,
        BlewUp,
        Ungraded
    }

    struct Call {
        address payer;
        uint64 paidAt;
        uint64 anchoredAt;
        uint64 windowEndsAt;
        uint64 gradedAt;
        uint64 morseEntryId;
        uint128 amount;
        Status status;
        Outcome outcome;
        bytes32 verdictSha256;
        bytes32 gradeSha256;
    }

    // ---------------------------------------------------------------- state

    /// @notice How long a payer waits before they can self-refund an unanchored call.
    uint64 public constant REFUND_DELAY = 15 minutes;

    address public owner;
    address public server;
    uint256 public fee; // 18-decimal native USDC. 0.05 USDC = 5e16.
    uint256 public withdrawable; // fees earned from anchored calls

    mapping(bytes32 requestId => Call) private _calls;

    // ---------------------------------------------------------------- events

    event CheckPaid(bytes32 indexed requestId, address indexed payer, uint256 amount);
    event VerdictAnchored(
        bytes32 indexed requestId, uint64 indexed morseEntryId, bytes32 verdictSha256, uint64 windowEndsAt
    );
    event CallGraded(bytes32 indexed requestId, uint64 indexed morseEntryId, Outcome outcome, bytes32 gradeSha256);
    event CallRefunded(bytes32 indexed requestId, address indexed payer, uint256 amount, bool byServer);
    event FeeChanged(uint256 fee);
    event ServerChanged(address server);
    event OwnerChanged(address owner);
    event Withdrawn(address to, uint256 amount);

    // ---------------------------------------------------------------- errors

    error NotOwner();
    error NotServer();
    error NotPayer();
    error ZeroAddress();
    error AlreadyUsed(bytes32 requestId);
    error WrongFee(uint256 sent, uint256 required);
    error WrongStatus(bytes32 requestId, Status status);
    error WindowNotInFuture(uint64 windowEndsAt);
    error WindowStillOpen(uint64 windowEndsAt);
    error RefundTooEarly(uint64 availableAt);
    error EmptyDigest();
    error BadOutcome();
    error TransferFailed();

    // ---------------------------------------------------------------- setup

    constructor(address server_, uint256 fee_) {
        if (server_ == address(0)) revert ZeroAddress();
        owner = msg.sender;
        server = server_;
        fee = fee_;
        emit OwnerChanged(msg.sender);
        emit ServerChanged(server_);
        emit FeeChanged(fee_);
    }

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyServer() {
        if (msg.sender != server) revert NotServer();
        _;
    }

    // ---------------------------------------------------------------- 1. pay

    /// @notice Pay for one risk check. `requestId` must be fresh (pick 32 random bytes).
    function pay(bytes32 requestId) external payable {
        if (_calls[requestId].status != Status.None) revert AlreadyUsed(requestId);
        if (msg.value != fee) revert WrongFee(msg.value, fee);

        Call storage c = _calls[requestId];
        c.payer = msg.sender;
        c.paidAt = uint64(block.timestamp);
        c.amount = uint128(msg.value);
        c.status = Status.Paid;

        emit CheckPaid(requestId, msg.sender, msg.value);
    }

    // ---------------------------------------------------------------- 2. anchor

    /// @notice Record that the verdict for `requestId` is locked on Morse.
    function anchor(bytes32 requestId, uint64 morseEntryId, bytes32 verdictSha256, uint64 windowEndsAt)
        external
        onlyServer
    {
        Call storage c = _calls[requestId];
        if (c.status != Status.Paid) revert WrongStatus(requestId, c.status);
        if (verdictSha256 == bytes32(0)) revert EmptyDigest();
        if (windowEndsAt <= block.timestamp) revert WindowNotInFuture(windowEndsAt);

        c.status = Status.Anchored;
        c.anchoredAt = uint64(block.timestamp);
        c.windowEndsAt = windowEndsAt;
        c.morseEntryId = morseEntryId;
        c.verdictSha256 = verdictSha256;
        withdrawable += c.amount;

        emit VerdictAnchored(requestId, morseEntryId, verdictSha256, windowEndsAt);
    }

    // ---------------------------------------------------------------- 3. grade

    /// @notice Record the grade once the window has closed.
    function grade(bytes32 requestId, Outcome outcome, bytes32 gradeSha256) external onlyServer {
        Call storage c = _calls[requestId];
        if (c.status != Status.Anchored) revert WrongStatus(requestId, c.status);
        if (block.timestamp < c.windowEndsAt) revert WindowStillOpen(c.windowEndsAt);
        if (outcome == Outcome.None) revert BadOutcome();
        if (gradeSha256 == bytes32(0)) revert EmptyDigest();

        c.status = Status.Graded;
        c.gradedAt = uint64(block.timestamp);
        c.outcome = outcome;
        c.gradeSha256 = gradeSha256;

        emit CallGraded(requestId, c.morseEntryId, outcome, gradeSha256);
    }

    // ---------------------------------------------------------------- refunds

    /// @notice Server refunds at once, e.g. when the Morse write failed.
    function refundByServer(bytes32 requestId) external onlyServer {
        _refund(requestId, true);
    }

    /// @notice Payer takes the fee back if no verdict was anchored in time.
    function refundSelf(bytes32 requestId) external {
        Call storage c = _calls[requestId];
        if (msg.sender != c.payer) revert NotPayer();
        uint64 availableAt = c.paidAt + REFUND_DELAY;
        if (block.timestamp < availableAt) revert RefundTooEarly(availableAt);
        _refund(requestId, false);
    }

    function _refund(bytes32 requestId, bool byServer) private {
        Call storage c = _calls[requestId];
        if (c.status != Status.Paid) revert WrongStatus(requestId, c.status);
        uint256 amount = c.amount;
        address payer = c.payer;

        c.status = Status.Refunded; // state before transfer
        emit CallRefunded(requestId, payer, amount, byServer);

        (bool ok,) = payer.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }

    // ---------------------------------------------------------------- reads

    function getCall(bytes32 requestId) external view returns (Call memory) {
        return _calls[requestId];
    }

    // ---------------------------------------------------------------- admin

    function setFee(uint256 fee_) external onlyOwner {
        fee = fee_;
        emit FeeChanged(fee_);
    }

    function setServer(address server_) external onlyOwner {
        if (server_ == address(0)) revert ZeroAddress();
        server = server_;
        emit ServerChanged(server_);
    }

    function transferOwnership(address owner_) external onlyOwner {
        if (owner_ == address(0)) revert ZeroAddress();
        owner = owner_;
        emit OwnerChanged(owner_);
    }

    /// @notice Withdraw only fees from anchored calls. Unanchored payments stay refundable.
    function withdraw(address to) external onlyOwner {
        if (to == address(0)) revert ZeroAddress();
        uint256 amount = withdrawable;
        withdrawable = 0;
        emit Withdrawn(to, amount);
        (bool ok,) = to.call{value: amount}("");
        if (!ok) revert TransferFailed();
    }
}
