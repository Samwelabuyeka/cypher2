// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title CypherCoin (CYPR)
 * @notice A complete, dependency-free ERC-20 with EIP-2612 permit, capped supply,
 *         and no post-deployment minting. Written to be independently auditable:
 *         single file, no inheritance, no assembly, no proxy, no owner powers
 *         that can move user funds or inflate supply.
 *
 * SECURITY NOTE — READ BEFORE DEPLOYING TO A CHAIN THAT HOLDS REAL VALUE
 * ---------------------------------------------------------------------
 * This contract is an ordinary EVM token. Its transfers and approvals are
 * authorised by secp256k1 ECDSA — NOT by a post-quantum signature scheme.
 * A cryptographically relevant quantum computer could forge ECDSA keys and take
 * any balance. The post-quantum design in the sibling `pqchain/` directory uses
 * ML-DSA-65 for exactly that reason, but no exchange will list a custom chain.
 * Choosing an exchange-listed token therefore means choosing to defer the
 * quantum-resistance property. This is a deliberate, documented trade, not an
 * oversight. See contracts/README.md.
 */
contract CypherCoin {
    // ─── ERC-20 metadata ─────────────────────────────────────────────────────
    string public constant name = "CypherCoin";
    string public constant symbol = "CYPR";
    uint8 public constant decimals = 18;

    /// @notice Fixed supply, set once at deployment. Never increases.
    uint256 public immutable totalSupply;

    // ─── ERC-20 state ────────────────────────────────────────────────────────
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;
    mapping(address => uint256) public nonces;

    // ─── EIP-2612 permit ─────────────────────────────────────────────────────
    /// @dev keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)")
    bytes32 private constant _DOMAIN_TYPEHASH =
        0x8b73c3c69bb8fe3d512ecc4cf759cc79239f7b179b0ffacaa9a75d522b39400f;
    /// @dev keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)")
    bytes32 private constant _PERMIT_TYPEHASH =
        0x6e71edae12b1b97f4d1f60370fef10105fa2faae0126114a169c64845d6126c9;

    bytes32 private immutable _INITIAL_DOMAIN_SEPARATOR;
    uint256 private immutable _INITIAL_CHAIN_ID;
    string private constant _VERSION = "1";

    // ─── Events ──────────────────────────────────────────────────────────────
    event Transfer(address indexed from, address indexed to, uint256 value);
    event Approval(address indexed owner, address indexed spender, uint256 value);

    // ─── Errors (cheaper and clearer than require strings) ───────────────────
    error InsufficientBalance(address owner, uint256 balance, uint256 needed);
    error InsufficientAllowance(address spender, uint256 allowance, uint256 needed);
    error ZeroAddress();
    error SelfTransfer();
    error SupplyOverflow();
    error PermitExpired();
    error InvalidSignature();
    error AllowanceInfinite();

    /**
     * @param initialHolder  Receives the entire supply at deployment.
     * @param supplyWhole    Whole tokens (not wei). Scaled by 10**18 internally.
     */
    constructor(address initialHolder, uint256 supplyWhole) {
        if (initialHolder == address(0)) revert ZeroAddress();
        if (supplyWhole == 0 || supplyWhole > type(uint256).max / 1e18) revert SupplyOverflow();

        uint256 supply = supplyWhole * 1e18;
        totalSupply = supply;
        balanceOf[initialHolder] = supply;

        _INITIAL_CHAIN_ID = block.chainid;
        _INITIAL_DOMAIN_SEPARATOR = _computeDomainSeparator();

        emit Transfer(address(0), initialHolder, supply);
    }

    // ─── ERC-20 core ─────────────────────────────────────────────────────────

    function transfer(address to, uint256 value) external returns (bool) {
        _transfer(msg.sender, to, value);
        return true;
    }

    function approve(address spender, uint256 value) external returns (bool) {
        // Guard against the well-known approve-race: a non-zero -> non-zero
        // change must go through zero first. Infinite allowance stays settable.
        if (value != 0 && value != type(uint256).max && allowance[msg.sender][spender] != 0) {
            revert AllowanceInfinite();
        }
        allowance[msg.sender][spender] = value;
        emit Approval(msg.sender, spender, value);
        return true;
    }

    function transferFrom(address from, address to, uint256 value) external returns (bool) {
        uint256 allowed = allowance[from][msg.sender];
        if (allowed != type(uint256).max) {
            if (allowed < value) revert InsufficientAllowance(msg.sender, allowed, value);
            unchecked {
                allowance[from][msg.sender] = allowed - value;
            }
            emit Approval(from, msg.sender, allowed - value);
        }
        _transfer(from, to, value);
        return true;
    }

    // ─── Extension: burn ─────────────────────────────────────────────────────

    /// @notice Destroy your own tokens. Supply only ever decreases.
    function burn(uint256 value) external returns (bool) {
        uint256 bal = balanceOf[msg.sender];
        if (bal < value) revert InsufficientBalance(msg.sender, bal, value);
        unchecked {
            balanceOf[msg.sender] = bal - value;
        }
        // totalSupply is immutable, so track burnable supply as a view instead:
        _burned += value;
        emit Transfer(msg.sender, address(0), value);
        return true;
    }

    /// @notice Cumulative amount ever burned, for supply accounting.
    uint256 private _burned;
    function totalBurned() external view returns (uint256) {
        return _burned;
    }
    /// @notice Circulating supply = fixed supply − burned.
    function circulatingSupply() external view returns (uint256) {
        return totalSupply - _burned;
    }

    // ─── EIP-2612 permit ─────────────────────────────────────────────────────

    function permit(
        address owner,
        address spender,
        uint256 value,
        uint256 deadline,
        uint8 v,
        bytes32 r,
        bytes32 s
    ) external {
        if (block.timestamp > deadline) revert PermitExpired();

        uint256 nonce = nonces[owner]++;
        bytes32 structHash = keccak256(
            abi.encode(_PERMIT_TYPEHASH, owner, spender, value, nonce, deadline)
        );
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));

        address recovered = ecrecover(digest, v, r, s);
        if (recovered == address(0) || recovered != owner) revert InvalidSignature();

        allowance[owner][spender] = value;
        emit Approval(owner, spender, value);
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _INITIAL_CHAIN_ID ? _INITIAL_DOMAIN_SEPARATOR : _computeDomainSeparator();
    }

    function _computeDomainSeparator() private view returns (bytes32) {
        return keccak256(
            abi.encode(
                _DOMAIN_TYPEHASH,
                keccak256(bytes(name)),
                keccak256(bytes(_VERSION)),
                block.chainid,
                address(this)
            )
        );
    }

    // ─── Internals ───────────────────────────────────────────────────────────

    function _transfer(address from, address to, uint256 value) private {
        if (to == address(0)) revert ZeroAddress();
        if (from == to) revert SelfTransfer();
        uint256 bal = balanceOf[from];
        if (bal < value) revert InsufficientBalance(from, bal, value);
        unchecked {
            balanceOf[from] = bal - value;
            balanceOf[to] += value;
        }
        emit Transfer(from, to, value);
    }
}
