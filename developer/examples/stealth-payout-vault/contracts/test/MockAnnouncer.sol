// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

/// @dev Test / testnet copy of the ERC-5564 reference Announcer (same event and function).
contract MockAnnouncer {
    event Announcement(
        uint256 indexed schemeId, address indexed stealthAddress, address indexed caller, bytes ephemeralPubKey, bytes metadata
    );

    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata) external {
        emit Announcement(schemeId, stealthAddress, msg.sender, ephemeralPubKey, metadata);
    }
}
