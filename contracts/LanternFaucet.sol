// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {IERC20} from "@openzeppelin/contracts/interfaces/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";

/// @dev The mock USDC behind Zama's Sepolia cUSDC has an open `mint`.
interface IMintableERC20 is IERC20 {
    function mint(address to, uint256 amount) external;
}

/// @dev The wrap entry point of an ERC-7984 / ERC-20 wrapper (OpenZeppelin `ERC7984ERC20Wrapper`).
interface IConfidentialWrapper {
    function wrap(address to, uint256 amount) external returns (bytes32);
}

/// @title LanternFaucet
/// @notice One click testnet cUSDC: mints mock USDC and wraps it into Zama's confidential cUSDC
/// (ERC-7984) straight to the caller, so the amount lands as an encrypted balance only they can read.
contract LanternFaucet {
    using SafeERC20 for IMintableERC20;

    /// @notice 100 cUSDC (6 decimals) per claim.
    uint256 public constant AMOUNT = 100_000_000;
    uint256 public constant COOLDOWN = 12 hours;

    IMintableERC20 public immutable usdc;
    IConfidentialWrapper public immutable cusdc;

    mapping(address => uint256) public lastClaim;

    event Dripped(address indexed to, uint256 amount);

    error CoolingDown(uint256 availableAt);

    constructor(IMintableERC20 usdc_, IConfidentialWrapper cusdc_) {
        usdc = usdc_;
        cusdc = cusdc_;
    }

    /// @notice Timestamp from which `who` can claim again (0 = now).
    function nextClaimAt(address who) public view returns (uint256) {
        uint256 last = lastClaim[who];
        return last == 0 ? 0 : last + COOLDOWN;
    }

    /// @notice Mint `AMOUNT` USDC, wrap it, and send the confidential cUSDC to the caller.
    function claim() external {
        uint256 at = nextClaimAt(msg.sender);
        if (block.timestamp < at) revert CoolingDown(at);
        lastClaim[msg.sender] = block.timestamp;

        usdc.mint(address(this), AMOUNT);
        usdc.forceApprove(address(cusdc), AMOUNT);
        cusdc.wrap(msg.sender, AMOUNT);
        emit Dripped(msg.sender, AMOUNT);
    }
}
