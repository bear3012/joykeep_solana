// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Minimal escrow for hackathon / MVP demos.
// - Buyer locks USDC
// - Oracle releases slices or refunds remaining
// Notes:
// - For demo simplicity, intentId is a string key.
// - Production should consider bytes32 keys + stronger order lifecycle rules.

import "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import "@openzeppelin/contracts/access/Ownable.sol";
import "@openzeppelin/contracts/security/ReentrancyGuard.sol";

contract JoyKeepEscrow is Ownable, ReentrancyGuard {
    using SafeERC20 for IERC20;

    address public oracle; // guarded operator / oracle (NOT the AI brain directly)
    IERC20 public immutable usdc; // USDC token address

    struct Order {
        address buyer;
        address seller;
        uint256 balance;
        bool active;
    }

    // intentId -> Order
    mapping(string => Order) public orders;

    event OracleUpdated(address indexed oldOracle, address indexed newOracle);
    event Locked(string indexed intentId, address indexed buyer, address indexed seller, uint256 amount);
    event SliceReleased(string indexed intentId, address indexed seller, uint256 amount, uint256 remaining);
    event Refunded(string indexed intentId, address indexed buyer, uint256 amount);

    modifier onlyOracle() {
        require(msg.sender == oracle, "Only Oracle");
        _;
    }

    constructor(address _usdc, address _oracle) Ownable(msg.sender) {
        require(_usdc != address(0), "USDC=0");
        require(_oracle != address(0), "ORACLE=0");
        usdc = IERC20(_usdc);
        oracle = _oracle;
        emit OracleUpdated(address(0), _oracle);
    }

    // Owner can rotate oracle (e.g., multisig upgrade) in production.
    function setOracle(address _oracle) external onlyOwner {
        require(_oracle != address(0), "ORACLE=0");
        address old = oracle;
        oracle = _oracle;
        emit OracleUpdated(old, _oracle);
    }

    // 1) Buyer locks funds for an intent.
    // Buyer must approve this contract to spend USDC beforehand.
    function lock(string memory intentId, address seller, uint256 amount) external nonReentrant {
        require(seller != address(0), "SELLER=0");
        require(amount > 0, "AMOUNT=0");

        // Prevent accidental overwrite of an active order (simple MVP rule).
        require(!orders[intentId].active && orders[intentId].balance == 0, "ORDER_EXISTS");

        usdc.safeTransferFrom(msg.sender, address(this), amount);

        orders[intentId] = Order({
            buyer: msg.sender,
            seller: seller,
            balance: amount,
            active: true
        });

        emit Locked(intentId, msg.sender, seller, amount);
    }

    // 2) Oracle releases a slice payout to seller.
    function releaseSlice(string memory intentId, uint256 amount) external onlyOracle nonReentrant {
        Order storage order = orders[intentId];

        require(order.active, "ORDER_INACTIVE");
        require(amount > 0, "AMOUNT=0");
        require(order.balance >= amount, "INSUFFICIENT_BALANCE");

        order.balance -= amount;
        usdc.safeTransfer(order.seller, amount);

        emit SliceReleased(intentId, order.seller, amount, order.balance);

        // Optional: if fully paid out, mark inactive.
        if (order.balance == 0) {
            order.active = false;
        }
    }

    // 3) Oracle refunds remaining balance to buyer and closes the order.
    function refundRemaining(string memory intentId) external onlyOracle nonReentrant {
        Order storage order = orders[intentId];

        require(order.active || order.balance > 0, "ORDER_EMPTY");

        uint256 remaining = order.balance;
        order.balance = 0;
        order.active = false;

        if (remaining > 0) {
            usdc.safeTransfer(order.buyer, remaining);
        }

        emit Refunded(intentId, order.buyer, remaining);
    }
}
