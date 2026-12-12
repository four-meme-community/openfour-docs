// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

// Community example. MIT licensed. UNAUDITED: not reviewed, registered or endorsed by OpenFour.

import {BaseTaxVault} from "./upstream/taxvault/BaseTaxVault.sol";
import {ModuleEncodeSchema, ParamDescriptor} from "./upstream/libraries/OpenFourTypes.sol";
import {IERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/IERC20Upgradeable.sol";
import {SafeERC20Upgradeable} from "@openzeppelin/contracts-upgradeable/token/ERC20/utils/SafeERC20Upgradeable.sol";
import {ReentrancyGuardUpgradeable} from "@openzeppelin/contracts-upgradeable/security/ReentrancyGuardUpgradeable.sol";
import {SignatureCheckerUpgradeable} from "@openzeppelin/contracts-upgradeable/utils/cryptography/SignatureCheckerUpgradeable.sol";

/// @notice ERC-5564 Announcer (singleton 0x55649E01B5Df198D18D95b5cc5051630cfD45564 on BSC mainnet).
interface IERC5564Announcer {
    function announce(uint256 schemeId, address stealthAddress, bytes memory ephemeralPubKey, bytes memory metadata) external;
}

/// @title StealthPayoutVault
/// @notice Receipt-based Unverified Royalty template. Holds the tax share it receives (native or the quote
///         ERC-20) and pays it out to fresh ERC-5564 stealth addresses, authorized by an EIP-712 signature
///         from the per-clone authority (EOA via ECDSA, or a Safe / any ERC-1271 contract).
///         Anyone can submit a signed payout, so payouts can be relayed gaslessly; the optional relayer tip
///         is paid in the same asset and is capped by the signed maxRelayerTip.
/// @dev    Hides where payouts land. Does NOT hide who created the token or which authority was configured.
///         authorWallet() returns address(0): the template author waives the ForwardVault royalty, so 100%
///         of the tax reaches the clone.
contract StealthPayoutVault is BaseTaxVault, ReentrancyGuardUpgradeable {
    using SafeERC20Upgradeable for IERC20Upgradeable;

    struct Params {
        address authority;
    }

    struct PayoutRequest {
        address asset; // address(0) = native, otherwise must equal taxVaultQuote()
        uint256 amount; // sent to stealthAddress
        address stealthAddress;
        uint256 schemeId; // ERC-5564 scheme id, 1 = secp256k1
        bytes ephemeralPubKey;
        bytes metadata; // first byte is the view tag
        uint256 nonce; // unordered, single use
        uint256 deadline; // unix seconds
        uint256 maxRelayerTip; // cap for the tip paid to msg.sender, same asset
    }

    bytes32 public constant TYPE_ID = keccak256("Ephemeral.StealthPayoutVault.v1");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    bytes32 private constant NAME_HASH = keccak256("StealthPayoutVault");
    bytes32 private constant VERSION_HASH = keccak256("1");
    bytes32 public constant PAYOUT_TYPEHASH = keccak256(
        "Payout(address asset,uint256 amount,address stealthAddress,uint256 schemeId,bytes ephemeralPubKey,bytes metadata,uint256 nonce,uint256 deadline,uint256 maxRelayerTip)"
    );

    /// @notice ERC-5564 Announcer, fixed in the implementation bytecode (shared by every clone).
    IERC5564Announcer public immutable announcer;

    address public authority;
    mapping(uint256 => bool) public nonceUsed;

    event TaxReceived(address indexed asset, uint256 amount);
    event StealthPayout(address indexed asset, address indexed stealthAddress, uint256 amount, uint256 nonce, address relayer, uint256 tip);
    event NonceInvalidated(uint256 indexed nonce);

    error ZeroAddress();
    error NoAnnouncerCode();
    error UnsupportedAsset(address asset);
    error ZeroAmount();
    error Expired();
    error NonceAlreadyUsed(uint256 nonce);
    error TipTooHigh(uint256 tip, uint256 maxTip);
    error InvalidSignature();
    error NotAuthority();
    error NativeTransferFailed();

    constructor(address announcer_) {
        if (announcer_.code.length == 0) revert NoAnnouncerCode();
        announcer = IERC5564Announcer(announcer_);
        _disableInitializers();
    }

    /// @notice Template author royalty is waived (ForwardVault then forwards 100% to this clone).
    function authorWallet() public pure override returns (address) {
        return address(0);
    }

    receive() external payable override {
        emit TaxReceived(address(0), msg.value);
    }

    function onERC20TaxReceived(address asset, uint256 amount) public override {
        super.onERC20TaxReceived(asset, amount);
        emit TaxReceived(asset, amount);
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)));
    }

    function hashPayout(PayoutRequest calldata r) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                PAYOUT_TYPEHASH, r.asset, r.amount, r.stealthAddress, r.schemeId, keccak256(r.ephemeralPubKey),
                keccak256(r.metadata), r.nonce, r.deadline, r.maxRelayerTip
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", domainSeparator(), structHash));
    }

    /// @notice Pays r.amount to r.stealthAddress and relayerTip to msg.sender, then announces on ERC-5564.
    function payout(PayoutRequest calldata r, uint256 relayerTip, bytes calldata signature) external nonReentrant {
        if (r.asset != address(0) && r.asset != _taxVaultQuote) revert UnsupportedAsset(r.asset);
        if (r.stealthAddress == address(0)) revert ZeroAddress();
        if (r.amount == 0) revert ZeroAmount();
        if (block.timestamp > r.deadline) revert Expired();
        if (nonceUsed[r.nonce]) revert NonceAlreadyUsed(r.nonce);
        if (relayerTip > r.maxRelayerTip) revert TipTooHigh(relayerTip, r.maxRelayerTip);
        if (!SignatureCheckerUpgradeable.isValidSignatureNow(authority, hashPayout(r), signature)) {
            revert InvalidSignature();
        }
        nonceUsed[r.nonce] = true;

        _send(r.asset, r.stealthAddress, r.amount);
        if (relayerTip != 0) _send(r.asset, msg.sender, relayerTip);
        announcer.announce(r.schemeId, r.stealthAddress, r.ephemeralPubKey, r.metadata);
        emit StealthPayout(r.asset, r.stealthAddress, r.amount, r.nonce, msg.sender, relayerTip);
    }

    /// @notice Lets the authority (EOA or Safe) burn a nonce to cancel a signed but unsubmitted payout.
    function invalidateNonce(uint256 nonce) external {
        if (msg.sender != authority) revert NotAuthority();
        if (nonceUsed[nonce]) revert NonceAlreadyUsed(nonce);
        nonceUsed[nonce] = true;
        emit NonceInvalidated(nonce);
    }

    function _send(address asset, address to, uint256 amount) private {
        if (asset == address(0)) {
            (bool ok,) = payable(to).call{value: amount}("");
            if (!ok) revert NativeTransferFailed();
        } else {
            IERC20Upgradeable(asset).safeTransfer(to, amount);
        }
    }

    function _customInit(address[] calldata, bytes calldata initParams) internal override {
        _setTypeId(TYPE_ID);
        __ReentrancyGuard_init();
        Params memory p = abi.decode(initParams, (Params));
        if (p.authority == address(0)) revert ZeroAddress();
        authority = p.authority;
    }

    function moduleEncodeSchema() external pure override returns (ModuleEncodeSchema memory) {
        ParamDescriptor[] memory p = new ParamDescriptor[](1);
        p[0] = ParamDescriptor({
            name: "authority",
            abiType: "address",
            decimals: 0,
            optional: false,
            title: "Payout Authority",
            defaultValue: "",
            hint: "EOA or Safe (ERC-1271) that signs EIP-712 stealth payouts. Cannot be changed later.",
            minValue: "",
            maxValue: ""
        });
        return ModuleEncodeSchema("taxvault", 1, p);
    }
}
