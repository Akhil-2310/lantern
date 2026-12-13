// SPDX-License-Identifier: MIT
pragma solidity ^0.8.27;

import {FHE, euint64} from "@fhevm/solidity/lib/FHE.sol";
import {ZamaEthereumConfig} from "@fhevm/solidity/config/ZamaConfig.sol";
import {ERC7984} from "@openzeppelin/confidential-contracts/token/ERC7984/ERC7984.sol";

/// @title LanternToken (OIL)
/// @notice Confidential ERC-7984 token used for stakes and in-game actions in Lantern.
/// Balances and transfer amounts are encrypted; only the holder can decrypt their own balance.
/// @dev Testnet only: anyone can claim a one-time faucet drip.
contract LanternToken is ERC7984, ZamaEthereumConfig {
    /// @notice Amount minted by the faucet to each address (whole tokens, decimals = 0).
    uint64 public constant FAUCET_AMOUNT = 200;

    /// @notice Whether an address has already used the faucet.
    mapping(address => bool) public claimed;

    error AlreadyClaimed();

    constructor() ERC7984("Lantern Oil", "OIL", "") {}

    /// @notice Whole-token units keep the game math readable.
    function decimals() public pure override returns (uint8) {
        return 0;
    }

    /// @notice Mint the one-time faucet amount to the caller.
    function faucet() external {
        if (claimed[msg.sender]) revert AlreadyClaimed();
        claimed[msg.sender] = true;
        _mint(msg.sender, FHE.asEuint64(FAUCET_AMOUNT));
    }
}
