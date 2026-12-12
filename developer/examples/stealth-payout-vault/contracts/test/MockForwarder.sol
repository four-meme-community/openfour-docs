// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {Clones} from "@openzeppelin/contracts/proxy/Clones.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

interface ITemplate {
    function initialize(address token, address quote, address owner, address[] calldata roles, bytes calldata initParams) external;
    function onERC20TaxReceived(address asset, uint256 amount) external;
}

/// @dev Test stand-in for ForwardVault: EIP-1167 clones the template, initializes it with empty roles,
///      forwards native with call{value} and ERC-20 with transfer + onERC20TaxReceived.
contract MockForwarder {
    address public clonedVault;

    function cloneAndInit(address template, address token, address quote, address owner, bytes calldata initData)
        external
        returns (address clone)
    {
        clone = Clones.clone(template);
        clonedVault = clone;
        ITemplate(clone).initialize(token, quote, owner, new address[](0), initData);
    }

    function forwardNative() external payable {
        (bool ok,) = payable(clonedVault).call{value: msg.value}("");
        require(ok, "NativeForwardFailed");
    }

    function forwardERC20(address asset, uint256 amount) external {
        IERC20(asset).transferFrom(msg.sender, clonedVault, amount);
        ITemplate(clonedVault).onERC20TaxReceived(asset, amount);
    }
}
