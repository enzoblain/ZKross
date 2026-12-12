// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IGroth16Verifier} from "../interfaces/IGroth16Verifier.sol";

/// @notice Exposes a snarkjs-generated verifier, whose
/// `verifyProof(uint[2], uint[2][2], uint[2], uint[N])` takes a fixed number of
/// public inputs, through `IGroth16Verifier`. The target and its size are fixed
/// at construction, so the verification key can never be swapped.
contract SnarkjsVerifierAdapter is IGroth16Verifier {
    /// The snarkjs verifier.
    address public immutable target;
    /// Number of public inputs the target's key takes.
    uint256 public immutable nPublic;
    /// The target's `verifyProof` selector, which depends on `nPublic`.
    bytes4 public immutable selector;

    /// The target has no code.
    error NotAContract();
    /// `publicInputs` does not have `nPublic` elements.
    error WrongPublicInputCount();
    /// The target reverted or did not return one word.
    error VerifierCallFailed();

    /// @param target_ A deployed snarkjs verifier.
    /// @param nPublic_ Its number of public inputs (the `N` of `uint[N]`).
    // Lint: the code-length check below also refuses address(0).
    // forge-lint: disable-next-line(missing-zero-check)
    constructor(address target_, uint256 nPublic_) {
        if (target_.code.length == 0) revert NotAContract();
        target = target_;
        nPublic = nPublic_;
        // Lint: a selector is the first four bytes of the hash.
        // forge-lint: disable-next-item(unsafe-typecast)
        selector = bytes4(
            keccak256(
                abi.encodePacked("verifyProof(uint256[2],uint256[2][2],uint256[2],uint256[", _toString(nPublic_), "])")
            )
        );
    }

    /// The words of `proof` are already in snarkjs calldata order
    /// (`pA`, then `pB` with each Fq2 as [c1, c0], then `pC`), and fixed-size
    /// arrays are ABI-encoded inline, so the call data is just the selector
    /// followed by the proof and input words.
    function verify(uint256[8] calldata proof, uint256[] calldata publicInputs) external view returns (bool) {
        if (publicInputs.length != nPublic) revert WrongPublicInputCount();
        (bool ok, bytes memory ret) = target.staticcall(abi.encodePacked(selector, proof, publicInputs));
        if (!ok || ret.length != 32) revert VerifierCallFailed();
        return abi.decode(ret, (bool));
    }

    /// Decimal representation of `v`, for the selector's signature.
    function _toString(uint256 v) private pure returns (string memory) {
        if (v == 0) return "0";
        uint256 len;
        for (uint256 t = v; t != 0; t /= 10) {
            // Lint: `len` starts at zero on purpose.
            // forge-lint: disable-next-line(uninitialized-local)
            len++;
        }
        bytes memory b = new bytes(len);
        for (; v != 0; v /= 10) {
            // Lint: 48 + a digit fits in a byte.
            // forge-lint: disable-next-line(unsafe-typecast)
            b[--len] = bytes1(uint8(48 + v % 10));
        }
        return string(b);
    }
}
