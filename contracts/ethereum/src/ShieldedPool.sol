// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.24;

import {IGroth16Verifier} from "./interfaces/IGroth16Verifier.sol";
import {MerkleTreeWithHistory} from "./MerkleTreeWithHistory.sol";
import {MerkleTreeLib} from "./MerkleTreeLib.sol";

/// The two ERC-20 calls the pool makes. Return values are checked by
/// `_safeCall`, which also accepts tokens that return nothing.
interface IERC20Minimal {
    function transfer(address to, uint256 amount) external returns (bool);
    function transferFrom(address from, address to, uint256 amount) external returns (bool);
}

/// @title Shielded pool with a Global View Key, on Ethereum.
/// @notice Function-for-function port of SPP's `pool-gvk` contract and the
/// parts of `pool-core` it uses (pinned SPP commit in docs/versions.md). Proofs come
/// from the same circuits and keys as on Stellar (`policy_tx_2_2_gvk_T` for
/// a traceable pool), so the public inputs are assembled in exactly the same
/// order; see docs/spp-encoding-notes.md.
///
/// Not ported, by team decision (open policy only): the ASP membership and
/// non-membership trees, `policy_flags`, `update_asp_*`, `get_asp_*` and the
/// ASP root public inputs. Storage time-to-live renewals have no EVM
/// equivalent. Everything else keeps SPP's names (in camelCase), checks, check
/// order, error names and events.
///
/// The private bridge (`bridgeOut`, `bridgeIn`, `postRemoteRoot`, `finalize`,
/// `refund`, `addLiquidity`) follows docs/spec.md Part B.
contract ShieldedPool is MerkleTreeWithHistory {
    using MerkleTreeLib for MerkleTreeLib.Tree;

    // ========== Types ==========

    /// GVK mode: only output notes are encrypted under the admin view key.
    uint32 public constant VIEW_ONLY = 1;
    /// GVK mode: input and output notes are encrypted under the admin view key.
    uint32 public constant TRACEABLE = 2;

    /// BN254 scalar field modulus.
    uint256 internal constant FIELD_SIZE =
        21888242871839275222246405745257275088548364400416034343698204186575808495617;
    /// Largest `|extAmount|`: SPP's token amounts are `i128`, so an amount
    /// valid on one chain is valid on the other. Stricter than the circuit's
    /// own bound of 2^248.
    int256 internal constant MAX_EXT_AMOUNT = int256(type(int128).max);

    /// A Baby JubJub point, stored as raw coordinates (SPP's `BabyJubJubPoint`).
    struct BabyJubJubPoint {
        uint256 x;
        uint256 y;
    }

    /// One note's Global View Key ciphertext (SPP's `GvkCiphertext`).
    struct GvkCiphertext {
        BabyJubJubPoint r;
        uint256 c1;
        uint256 c2;
        uint256 c3;
    }

    /// Public external data a proof is bound to (SPP's `ExtData`).
    struct ExtData {
        /// Recipient for withdrawals.
        address recipient;
        /// Positive for deposits, negative for withdrawals.
        int256 extAmount;
        /// Note data for output 0, encrypted to its recipient.
        bytes encryptedOutput0;
        /// Note data for output 1, encrypted to its recipient.
        bytes encryptedOutput1;
    }

    /// Proof and its public values (SPP's `pool_gvk::Proof`, without the ASP
    /// roots). `proof` holds SPP's 256-byte `Groth16Proof` as eight words.
    struct Proof {
        uint256[8] proof;
        uint256 root;
        uint256[] inputNullifiers;
        uint256 outputCommitment0;
        uint256 outputCommitment1;
        uint256 publicAmount;
        /// Also fed into the circuit's `nonce` public input.
        bytes32 extDataHash;
        /// Ciphertexts of the two output notes, always present.
        GvkCiphertext[] outputGvkCiphertexts;
        /// Ciphertexts of the input notes: present iff the mode is TRACEABLE.
        GvkCiphertext[] inputGvkCiphertexts;
    }

    // ========== Bridge types (docs/spec.md Part B) ==========

    /// Bridge configuration, set at construction. Only `rootPoster` and
    /// `attester` can change afterwards, by the admin.
    struct BridgeConfig {
        /// Posts the paired chain's outbox roots.
        address rootPoster;
        /// Ethereum address of the secp256k1 refund attester key (B12).
        address attester;
        /// `chain_id` of the paired chain (B2).
        uint256 remoteChainId;
        /// `asset_id` of this pool's token (B2; USDC = 1).
        uint256 assetId;
        /// Verifier for the `bridge_out` circuit (46 public inputs).
        IGroth16Verifier bridgeOutVerifier;
        /// Verifier for the `bridge_in` circuit (23 public inputs).
        IGroth16Verifier bridgeInVerifier;
    }

    /// `bridge_out` public values (B8). `ciphertexts` are in circuit order:
    /// in0, in1, out0, out1, refund note, `C`.
    struct BridgeOutProof {
        uint256[8] proof;
        uint256 root;
        uint256[2] inputNullifiers;
        uint256 changeCommitment0;
        uint256 changeCommitment1;
        uint256 bridgeMessage;
        uint256 refundCommitment;
        uint64 deadlineBucket;
        bytes32 extDataHash;
        GvkCiphertext[] ciphertexts;
    }

    /// `bridgeOut` external data, bound to the proof by `hashBridgeOutExtData`.
    struct BridgeOutExtData {
        /// Change notes 0 and 1, encrypted to their owner.
        bytes encryptedOutput0;
        bytes encryptedOutput1;
        /// Refund note, encrypted to the sender.
        bytes encryptedRefund;
        /// B10 payload for the recipient.
        bytes encryptedBridgeMessage;
    }

    /// `bridge_in` public values (B8). `ciphertexts`: out0, out1.
    struct BridgeInProof {
        uint256[8] proof;
        uint256 remoteRoot;
        uint256 claimNullifier;
        uint256 outputCommitment0;
        uint256 outputCommitment1;
        uint64 deadlineBucket;
        bytes32 extDataHash;
        GvkCiphertext[] ciphertexts;
    }

    /// `bridgeIn` external data, bound to the proof by `hashBridgeInExtData`:
    /// the two new notes, encrypted to the recipient.
    struct BridgeInExtData {
        bytes encryptedOutput0;
        bytes encryptedOutput1;
    }

    /// Life cycle of a message sent from this pool: `Pending` from `bridgeOut`,
    /// then exactly one of `Finalized` or `Refunded` after the deadline.
    enum BridgeStatus {
        None,
        Pending,
        Finalized,
        Refunded
    }

    /// A bridge message sent from this pool (B6, B7).
    struct PendingMessage {
        BridgeStatus status;
        uint64 deadlineBucket;
        uint32 outboxIndex;
        uint256 refundCommitment;
    }

    // ========== Errors (SPP's `pool_gvk::Error`) ==========

    /// The caller is not the admin (or not the pending admin in `acceptAdmin`).
    error NotAuthorized();
    /// `|extAmount|` is above the `i128` range, a deposit is over the cap, or
    /// `extAmount` does not match `publicAmount`.
    error WrongExtAmount();
    /// The verifier refused the proof, or reverted.
    error InvalidProof();
    /// The proof's root is not in the note tree's root history.
    error UnknownRoot();
    /// An input nullifier was already spent.
    error AlreadySpentNullifier();
    /// `extDataHash` does not match the hash of the external data sent.
    error WrongExtHash();
    /// A public input is not below the BN254 scalar field size.
    error NonCanonicalPublicInput();
    /// The constructor's GVK mode is neither VIEW_ONLY nor TRACEABLE.
    error InvalidGvkMode();
    /// The number of GVK ciphertexts does not fit the operation and mode.
    error WrongGvkCiphertextCount();
    /// The constructor's admin view key is non-canonical or has `x == 0`.
    error InvalidAdminViewKey();
    /// A deposit was attempted while deposits are paused.
    error DepositsPaused();
    /// No admin transfer is pending.
    error NoPendingAdmin();
    /// An admin, root poster or attester address is zero.
    error ZeroAddress();
    /// A token call failed, returned false, or the token has no code.
    error TokenTransferFailed();

    // Bridge errors

    /// The constructor's bridge configuration has a zero or out-of-range field.
    error InvalidBridgeConfig();
    /// The caller is not the root poster.
    error NotRootPoster();
    /// The remote root was never posted.
    error UnknownRemoteRoot();
    /// `postRemoteRoot` was called with a zero root, which no outbox has.
    error ZeroRoot();
    /// `bridgeOut`'s two input nullifiers are equal.
    error DuplicateNullifier();
    /// The claim nullifier was already used by a `bridgeIn`.
    error AlreadyClaimed();
    /// A message with this `C` was already sent from this pool.
    error BridgeMessageExists();
    /// The deadline bucket is not 2 to 48 hours ahead.
    error InvalidDeadline();
    /// The message's deadline has passed: it can only be refunded at the source.
    error DeadlinePassed();
    /// The message is unknown, or already finalized or refunded.
    error NotPending();
    /// The deadline plus `REFUND_GRACE` has not passed yet.
    error TooEarly();
    /// The attestation is malformed, high-s, or not signed by the attester.
    error InvalidAttestation();

    // ========== Events ==========

    /// SPP's `NewCommitmentEvent`.
    event NewCommitment(uint256 indexed commitment, uint32 index, bytes encryptedOutput, GvkCiphertext gvkCiphertext);
    /// SPP's `NewNullifierEvent`. SPP's `Option<GvkCiphertext>` becomes
    /// `hasGvkCiphertext` plus a zeroed ciphertext when absent (VIEW_ONLY).
    event NewNullifier(uint256 indexed nullifier, bool hasGvkCiphertext, GvkCiphertext gvkCiphertext);
    /// The deposit pause flag changed.
    event DepositPauseChanged(bool paused);
    /// A pause or unpause call left the flag as it was (SPP emits it too).
    event DepositPauseRepeated(bool paused);
    /// `updateAdmin` proposed `pendingAdmin`.
    event AdminTransferProposed(address admin, address pendingAdmin);
    /// `cancelAdminTransfer` withdrew the proposal.
    event AdminTransferCancelled(address admin, address pendingAdmin);
    /// `acceptAdmin` installed `newAdmin`.
    event AdminTransferAccepted(address oldAdmin, address newAdmin);
    /// A bridge message appended to the outbox. The refund note's and `C`'s
    /// GVK ciphertexts are for the admin; the encrypted payloads are for the
    /// sender (refund) and the recipient (B10).
    event BridgeOut(
        uint256 indexed bridgeMessage,
        uint32 outboxIndex,
        uint64 deadlineBucket,
        uint256 refundCommitment,
        GvkCiphertext refundCiphertext,
        GvkCiphertext bridgeCiphertext,
        bytes encryptedRefund,
        bytes encryptedBridgeMessage
    );
    /// A bridge message from the paired chain was claimed; its notes are in
    /// the two `NewCommitment` events emitted just before.
    event BridgeIn(uint256 indexed claimNullifier, uint256 remoteRoot);
    /// The root poster recorded a root of the paired chain's outbox.
    event RemoteRootPosted(uint256 indexed root);
    /// A message sent from this pool was claimed on the paired chain.
    event BridgeFinalized(uint256 indexed bridgeMessage);
    /// A message sent from this pool expired unclaimed; its refund note is at
    /// leaf `index` of the note tree.
    event BridgeRefunded(uint256 indexed bridgeMessage, uint256 refundCommitment, uint32 index);
    /// The admin added `amount` of liquidity.
    event LiquidityAdded(address indexed from, uint256 amount);
    /// The admin replaced the root poster.
    event RootPosterUpdated(address oldRootPoster, address newRootPoster);
    /// The admin replaced the refund attester.
    event AttesterUpdated(address oldAttester, address newAttester);

    // ========== State ==========

    /// The pool's ERC-20 (Circle's USDC on Sepolia).
    IERC20Minimal public immutable token;
    /// Verifier for the pool circuit (`policy_tx_2_2_gvk_T` when TRACEABLE).
    IGroth16Verifier public immutable verifier;
    /// Largest deposit one `transact` may make, in token units.
    uint256 public immutable maximumDepositAmount;
    /// VIEW_ONLY or TRACEABLE; read it with `getGvkMode`.
    uint32 internal immutable gvkMode;
    /// Admin view key `D`, fixed at construction with no setter: an admin
    /// transfer moves only the admin address.
    uint256 internal immutable adminViewKeyX;
    uint256 internal immutable adminViewKeyY;
    /// Privacy key derivation domain. Immutable.
    string internal kdfDomain;

    /// Pauses deposits, adds liquidity and proposes the next admin.
    address internal admin;
    /// Proposed next admin, or address(0).
    address internal pendingAdmin;
    /// True while deposits are paused.
    bool internal paused;
    /// Spent nullifiers.
    mapping(uint256 => bool) internal nullifierSpent;

    // Bridge configuration and state (docs/spec.md Part B)

    /// Notes on Ethereum are in 10^-6 USDC, the bridge unit (B1).
    uint256 public constant SCALE = 1;
    /// Outbox tree depth (B6).
    uint32 public constant OUTBOX_LEVELS = 20;
    /// `bridgeOut` deadlines must be 2 to 48 hours ahead (B5).
    uint64 public constant MIN_DEADLINE_HOURS = 2;
    uint64 public constant MAX_DEADLINE_HOURS = 48;
    /// Seconds after the deadline before `finalize`/`refund` (B5).
    uint256 public constant REFUND_GRACE = 3600;
    /// Upper bound of a low-s secp256k1 signature (B12).
    uint256 internal constant SECP256K1_HALF_N = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // The bridge configuration, field for field as in `BridgeConfig`. The
    // root poster and the attester are operator keys: the admin can rotate
    // them (`updateRootPoster`, `updateAttester`) without a redeploy.
    /// Posts the paired chain's outbox roots.
    address public rootPoster;
    /// Signs refund and finalize attestations (B12).
    address public attester;
    uint256 public immutable remoteChainId;
    uint256 public immutable assetId;
    IGroth16Verifier public immutable bridgeOutVerifier;
    IGroth16Verifier public immutable bridgeInVerifier;

    /// Messages sent from this pool, as leaf pairs (C, 0) (B6).
    MerkleTreeLib.Tree internal outboxTree;
    /// Messages sent from this pool, by `C`.
    mapping(uint256 => PendingMessage) internal pendingMessages;
    /// Claim nullifiers of messages received from the paired chain.
    mapping(uint256 => bool) internal claimNullifierSpent;
    /// Outbox roots of the paired chain posted by the root poster.
    mapping(uint256 => bool) internal knownRemoteRoot;

    // ========== Constructor and getters ==========

    /// SPP's `__constructor`, minus the ASP arguments, plus the bridge
    /// configuration.
    constructor(
        address admin_,
        address token_,
        address verifier_,
        uint256 maximumDepositAmount_,
        uint32 levels_,
        string memory kdfDomain_,
        BabyJubJubPoint memory adminViewKey_,
        uint32 gvkMode_,
        BridgeConfig memory bridge_
    ) MerkleTreeWithHistory(levels_) {
        if (admin_ == address(0)) revert ZeroAddress();
        if (gvkMode_ != VIEW_ONLY && gvkMode_ != TRACEABLE) revert InvalidGvkMode();
        _validateAdminViewKey(adminViewKey_);
        if (
            bridge_.rootPoster == address(0) || bridge_.attester == address(0) || bridge_.remoteChainId == 0
                || bridge_.remoteChainId == block.chainid || bridge_.remoteChainId >= FIELD_SIZE || bridge_.assetId == 0
                || bridge_.assetId >= FIELD_SIZE || address(bridge_.bridgeOutVerifier) == address(0)
                || address(bridge_.bridgeInVerifier) == address(0)
        ) revert InvalidBridgeConfig();
        admin = admin_;
        token = IERC20Minimal(token_);
        verifier = IGroth16Verifier(verifier_);
        maximumDepositAmount = maximumDepositAmount_;
        kdfDomain = kdfDomain_;
        adminViewKeyX = adminViewKey_.x;
        adminViewKeyY = adminViewKey_.y;
        gvkMode = gvkMode_;
        rootPoster = bridge_.rootPoster;
        attester = bridge_.attester;
        remoteChainId = bridge_.remoteChainId;
        assetId = bridge_.assetId;
        bridgeOutVerifier = bridge_.bridgeOutVerifier;
        bridgeInVerifier = bridge_.bridgeInVerifier;
        outboxTree.init(OUTBOX_LEVELS);
    }

    /// SPP's `validate_admin_view_key`: canonical coordinates and `x != 0`.
    /// Curve and subgroup checks run in the circuit on every proof.
    function _validateAdminViewKey(BabyJubJubPoint memory key) private pure {
        if (key.x >= FIELD_SIZE || key.y >= FIELD_SIZE) revert InvalidAdminViewKey();
        if (key.x == 0) revert InvalidAdminViewKey();
    }

    /// The admin view key `D` every proof is checked against.
    function getAdminViewKey() external view returns (BabyJubJubPoint memory) {
        return BabyJubJubPoint(adminViewKeyX, adminViewKeyY);
    }

    /// SPP's `get_gvk_mode`: VIEW_ONLY or TRACEABLE.
    function getGvkMode() external view returns (uint32) {
        return gvkMode;
    }

    /// The privacy key derivation domain wallets use for this pool.
    function getKdfDomain() external view returns (string memory) {
        return kdfDomain;
    }

    /// True while deposits are paused.
    function depositsPaused() public view returns (bool) {
        return paused;
    }

    /// The note tree's latest root.
    function getRoot() external view returns (uint256) {
        return _getLastRoot();
    }

    /// True if `root` is in the note tree's root history.
    function isKnownRoot(uint256 root) external view returns (bool) {
        return _isKnownRoot(root);
    }

    /// True if `nullifier` was spent by `transact` or `bridgeOut`.
    function isSpent(uint256 nullifier) public view returns (bool) {
        return nullifierSpent[nullifier];
    }

    // ========== Admin ==========

    /// Reverts with NotAuthorized unless the caller is the admin.
    modifier onlyAdmin() {
        if (msg.sender != admin) revert NotAuthorized();
        _;
    }

    /// Proposes a new admin. The current admin keeps every power until
    /// `newAdmin` calls `acceptAdmin`. The admin view key does not move.
    /// Use `cancelAdminTransfer`, not the zero address, to withdraw a proposal.
    function updateAdmin(address newAdmin) external onlyAdmin {
        if (newAdmin == address(0)) revert ZeroAddress();
        pendingAdmin = newAdmin;
        emit AdminTransferProposed(admin, newAdmin);
    }

    /// Withdraws the pending admin transfer.
    function cancelAdminTransfer() external onlyAdmin {
        address pending = pendingAdmin;
        if (pending == address(0)) revert NoPendingAdmin();
        delete pendingAdmin;
        emit AdminTransferCancelled(admin, pending);
    }

    /// Installs the pending admin; the previous admin loses every power.
    function acceptAdmin() external {
        address pending = pendingAdmin;
        if (pending == address(0)) revert NoPendingAdmin();
        if (msg.sender != pending) revert NotAuthorized();
        address old = admin;
        admin = pending;
        delete pendingAdmin;
        emit AdminTransferAccepted(old, pending);
    }

    /// The current admin.
    function getAdmin() external view returns (address) {
        return admin;
    }

    /// The proposed next admin, or address(0) when none is pending.
    function getPendingAdmin() external view returns (address) {
        return pendingAdmin;
    }

    /// Pauses deposits; transfers and withdrawals still go through. A no-op
    /// call succeeds and emits `DepositPauseRepeated`, as in SPP.
    function pauseDeposits() external onlyAdmin {
        _setDepositsPaused(true);
    }

    /// Resumes deposits. A no-op call emits `DepositPauseRepeated`.
    function unpauseDeposits() external onlyAdmin {
        _setDepositsPaused(false);
    }

    function _setDepositsPaused(bool p) private {
        bool changed = paused != p;
        paused = p;
        if (changed) emit DepositPauseChanged(p);
        else emit DepositPauseRepeated(p);
    }

    // ========== External data and amounts ==========

    /// Hash of the external data, bound to this pool and its token, reduced
    /// into the BN254 scalar field. SPP hashes the Soroban XDR of the same
    /// fields with Keccak256 and reduces it the same way; the circuit treats
    /// the value as opaque, so each chain may use its own encoding. docs/spec.md
    /// B11 fixes this one, including `block.chainid` because the same pool
    /// address can exist on several EVM chains.
    function hashExtData(ExtData calldata ext) public view returns (bytes32) {
        bytes32 digest = keccak256(
            abi.encode(
                block.chainid,
                address(this),
                address(token),
                ext.recipient,
                ext.extAmount,
                ext.encryptedOutput0,
                ext.encryptedOutput1
            )
        );
        return bytes32(uint256(digest) % FIELD_SIZE);
    }

    /// docs/spec.md B11, `bridgeOut`.
    function hashBridgeOutExtData(BridgeOutExtData calldata ext) public view returns (bytes32) {
        bytes32 digest = keccak256(
            abi.encode(
                "zkross.bridge_out.v1",
                block.chainid,
                address(this),
                address(token),
                ext.encryptedOutput0,
                ext.encryptedOutput1,
                ext.encryptedRefund,
                ext.encryptedBridgeMessage
            )
        );
        return bytes32(uint256(digest) % FIELD_SIZE);
    }

    /// docs/spec.md B11, `bridgeIn`.
    function hashBridgeInExtData(BridgeInExtData calldata ext) public view returns (bytes32) {
        bytes32 digest = keccak256(
            abi.encode(
                "zkross.bridge_in.v1",
                block.chainid,
                address(this),
                address(token),
                ext.encryptedOutput0,
                ext.encryptedOutput1
            )
        );
        return bytes32(uint256(digest) % FIELD_SIZE);
    }

    /// SPP's `calculate_public_amount` and `i256_to_i128_nonneg` in one range
    /// check: refuses `|ext_amount| > i128::MAX`, then returns `ext_amount` in
    /// the field, negative values wrapped to `r - |ext_amount|`.
    function _calculatePublicAmount(int256 extAmount) internal pure returns (uint256) {
        if (extAmount > MAX_EXT_AMOUNT || extAmount < -MAX_EXT_AMOUNT) revert WrongExtAmount();
        // Lint: the range check above bounds |extAmount| by i128::MAX.
        // forge-lint: disable-next-line(unsafe-typecast)
        if (extAmount >= 0) return uint256(extAmount);
        // forge-lint: disable-next-line(unsafe-typecast)
        return FIELD_SIZE - uint256(-extAmount);
    }

    // ========== Proof verification ==========

    /// SPP's `validate_gvk_ciphertext_counts`.
    function _validateGvkCiphertextCounts(Proof calldata proof) internal view {
        if (proof.outputGvkCiphertexts.length != 2) revert WrongGvkCiphertextCount();
        uint256 expectedInputs = gvkMode == TRACEABLE ? proof.inputNullifiers.length : 0;
        if (proof.inputGvkCiphertexts.length != expectedInputs) revert WrongGvkCiphertextCount();
    }

    /// Reverts with NonCanonicalPublicInput unless `v < r`.
    function _checkCanonical(uint256 v) private pure {
        // Lint: one bad input refuses the whole call, as in SPP.
        // forge-lint: disable-next-line(require-revert-in-loop)
        if (v >= FIELD_SIZE) revert NonCanonicalPublicInput();
    }

    /// `_checkCanonical` on every coordinate of a ciphertext.
    function _checkCanonical(GvkCiphertext calldata ct) private pure {
        _checkCanonical(ct.r.x);
        _checkCanonical(ct.r.y);
        _checkCanonical(ct.c1);
        _checkCanonical(ct.c2);
        _checkCanonical(ct.c3);
    }

    /// SPP's `validate_bn256_public_inputs`. `extDataHash` was already checked
    /// equal to `hashExtData`, which is reduced, and `D` was checked at
    /// construction.
    function _validatePublicInputs(Proof calldata proof) internal pure {
        _checkCanonical(proof.root);
        _checkCanonical(proof.publicAmount);
        for (uint256 i = 0; i < proof.inputNullifiers.length; i++) {
            _checkCanonical(proof.inputNullifiers[i]);
        }
        _checkCanonical(proof.outputCommitment0);
        _checkCanonical(proof.outputCommitment1);
        for (uint256 i = 0; i < proof.inputGvkCiphertexts.length; i++) {
            _checkCanonical(proof.inputGvkCiphertexts[i]);
        }
        for (uint256 i = 0; i < proof.outputGvkCiphertexts.length; i++) {
            _checkCanonical(proof.outputGvkCiphertexts[i]);
        }
    }

    /// SPP's `verify_proof`. Public inputs, in circuit order: the GVK
    /// ciphertexts (input notes, then output notes) field-major — every `R`
    /// pair, then every `c1`, `c2`, `c3` — then `D, nonce, root,
    /// publicAmount, extDataHash, inputNullifier[], outputCommitment[]`.
    /// `D` always comes from this contract's immutable storage; `nonce` reuses
    /// `extDataHash` with no uniqueness check, exactly as in SPP (docs/spec.md A).
    function _verifyProof(Proof calldata proof) internal view returns (bool) {
        _validateGvkCiphertextCounts(proof);
        _validatePublicInputs(proof);

        uint256 nIn = proof.inputGvkCiphertexts.length;
        uint256 nCt = nIn + proof.outputGvkCiphertexts.length;
        uint256 nNull = proof.inputNullifiers.length;
        uint256[] memory inputs = new uint256[](5 * nCt + 6 + nNull + 2);

        uint256 k = 0;
        for (uint256 i = 0; i < nCt; i++) {
            GvkCiphertext calldata ct = _ciphertext(proof, i, nIn);
            inputs[k++] = ct.r.x;
            inputs[k++] = ct.r.y;
        }
        for (uint256 i = 0; i < nCt; i++) {
            inputs[k++] = _ciphertext(proof, i, nIn).c1;
        }
        for (uint256 i = 0; i < nCt; i++) {
            inputs[k++] = _ciphertext(proof, i, nIn).c2;
        }
        for (uint256 i = 0; i < nCt; i++) {
            inputs[k++] = _ciphertext(proof, i, nIn).c3;
        }
        inputs[k++] = adminViewKeyX;
        inputs[k++] = adminViewKeyY;
        inputs[k++] = uint256(proof.extDataHash);
        inputs[k++] = proof.root;
        inputs[k++] = proof.publicAmount;
        inputs[k++] = uint256(proof.extDataHash);
        for (uint256 i = 0; i < nNull; i++) {
            inputs[k++] = proof.inputNullifiers[i];
        }
        inputs[k++] = proof.outputCommitment0;
        inputs[k++] = proof.outputCommitment1;

        return _callVerifier(verifier, proof.proof, inputs);
    }

    /// Any verifier failure, revert or false, is reported as InvalidProof.
    function _callVerifier(IGroth16Verifier v, uint256[8] calldata proof, uint256[] memory inputs)
        private
        view
        returns (bool)
    {
        try v.verify(proof, inputs) returns (bool ok) {
            return ok;
        } catch {
            revert InvalidProof();
        }
    }

    /// The `i`-th ciphertext in circuit order: input notes, then output notes.
    function _ciphertext(Proof calldata proof, uint256 i, uint256 nIn) private pure returns (GvkCiphertext calldata) {
        return i < nIn ? proof.inputGvkCiphertexts[i] : proof.outputGvkCiphertexts[i - nIn];
    }

    // ========== Transact ==========

    /// SPP's `transact`, with `sender = msg.sender`. Tokens move only after
    /// every check and the proof pass and the pool's state is updated: a
    /// deposit pulls `extAmount` from the caller, a withdrawal pays
    /// `extData.recipient`.
    function transact(Proof calldata proof, ExtData calldata extData) external {
        // 1. Deposit pause and cap
        int256 extAmount = extData.extAmount;
        if (extAmount > 0) {
            if (paused) revert DepositsPaused();
            // Lint: extAmount > 0 here.
            // forge-lint: disable-next-line(unsafe-typecast)
            if (uint256(extAmount) > maximumDepositAmount) revert WrongExtAmount();
        }

        // 2. Merkle root check
        if (!_isKnownRoot(proof.root)) revert UnknownRoot();

        // 3. Nullifier checks. Duplicate nullifiers within one proof are
        // refused by the circuit, as in SPP.
        for (uint256 i = 0; i < proof.inputNullifiers.length; i++) {
            // forge-lint: disable-next-line(require-revert-in-loop)
            if (nullifierSpent[proof.inputNullifiers[i]]) revert AlreadySpentNullifier();
        }

        // 4. External data hash check (also the circuit's nonce)
        if (hashExtData(extData) != proof.extDataHash) revert WrongExtHash();

        // 5. i128 range check (both signs) and public amount
        if (proof.publicAmount != _calculatePublicAmount(extAmount)) revert WrongExtAmount();

        // 6. ASP root validation: open policy, nothing to check.

        // 7. ZK proof verification (includes the GVK ciphertext-count and
        // canonical-range checks)
        if (!_verifyProof(proof)) revert InvalidProof();

        // 8. Mark nullifiers as spent
        for (uint256 i = 0; i < proof.inputNullifiers.length; i++) {
            nullifierSpent[proof.inputNullifiers[i]] = true;
        }

        // 9. Insert new commitments into the Merkle tree
        (uint32 idx0, uint32 idx1) = _insertTwoLeaves(proof.outputCommitment0, proof.outputCommitment1);

        // 10. Events, before any external call
        bool hasInputCiphertexts = proof.inputGvkCiphertexts.length != 0;
        GvkCiphertext memory none;
        for (uint256 i = 0; i < proof.inputNullifiers.length; i++) {
            emit NewNullifier(
                proof.inputNullifiers[i], hasInputCiphertexts, hasInputCiphertexts ? proof.inputGvkCiphertexts[i] : none
            );
        }
        emit NewCommitment(proof.outputCommitment0, idx0, extData.encryptedOutput0, proof.outputGvkCiphertexts[0]);
        emit NewCommitment(proof.outputCommitment1, idx1, extData.encryptedOutput1, proof.outputGvkCiphertexts[1]);

        // 11. Token transfers. Lint: |extAmount| <= i128::MAX, checked in step 5.
        if (extAmount > 0) {
            // forge-lint: disable-next-line(unsafe-typecast)
            _safeCall(abi.encodeCall(IERC20Minimal.transferFrom, (msg.sender, address(this), uint256(extAmount))));
        } else if (extAmount < 0) {
            // forge-lint: disable-next-line(unsafe-typecast)
            _safeCall(abi.encodeCall(IERC20Minimal.transfer, (extData.recipient, uint256(-extAmount))));
        }
    }

    // ========== Bridge (docs/spec.md Part B) ==========

    /// Reverts with NotRootPoster unless the caller is the root poster.
    modifier onlyRootPoster() {
        if (msg.sender != rootPoster) revert NotRootPoster();
        _;
    }

    /// Records a root of the paired chain's outbox (B6). Roots are kept
    /// forever, so a message stays claimable until its deadline.
    function postRemoteRoot(uint256 root) external onlyRootPoster {
        if (root == 0) revert ZeroRoot();
        _checkCanonical(root);
        knownRemoteRoot[root] = true;
        emit RemoteRootPosted(root);
    }

    /// Adds unowned balance that backs incoming bridge notes (B13).
    function addLiquidity(uint256 amount) external onlyAdmin {
        emit LiquidityAdded(msg.sender, amount);
        _safeCall(abi.encodeCall(IERC20Minimal.transferFrom, (msg.sender, address(this), amount)));
    }

    /// Replaces the root poster, for example after its key leaked. Roots it
    /// already posted stay known.
    function updateRootPoster(address newRootPoster) external onlyAdmin {
        if (newRootPoster == address(0)) revert ZeroAddress();
        emit RootPosterUpdated(rootPoster, newRootPoster);
        rootPoster = newRootPoster;
    }

    /// Replaces the refund attester. Only signatures by the new key settle
    /// messages from then on.
    function updateAttester(address newAttester) external onlyAdmin {
        if (newAttester == address(0)) revert ZeroAddress();
        emit AttesterUpdated(attester, newAttester);
        attester = newAttester;
    }

    /// Spends two notes into two change notes plus a bridge message `C`, which
    /// is appended to the outbox as the pair (C, 0) (B6, B8). The bridged
    /// value stays in this pool as liquidity.
    function bridgeOut(BridgeOutProof calldata p, BridgeOutExtData calldata ext) external {
        // Same order as transact: root, nullifiers, ext hash, then the bridge
        // checks, then the proof.
        if (!_isKnownRoot(p.root)) revert UnknownRoot();
        if (nullifierSpent[p.inputNullifiers[0]] || nullifierSpent[p.inputNullifiers[1]]) {
            revert AlreadySpentNullifier();
        }
        // The circuit refuses equal nullifiers too; this is defence in depth.
        if (p.inputNullifiers[0] == p.inputNullifiers[1]) revert DuplicateNullifier();
        if (hashBridgeOutExtData(ext) != p.extDataHash) revert WrongExtHash();
        // Lint: hours since 1970 fit in 64 bits.
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 nowHour = uint64(block.timestamp / 3600);
        if (p.deadlineBucket < nowHour + MIN_DEADLINE_HOURS || p.deadlineBucket > nowHour + MAX_DEADLINE_HOURS) {
            revert InvalidDeadline();
        }
        if (pendingMessages[p.bridgeMessage].status != BridgeStatus.None) revert BridgeMessageExists();
        if (p.ciphertexts.length != 6) revert WrongGvkCiphertextCount();
        _checkCanonical(p.root);
        _checkCanonical(p.inputNullifiers[0]);
        _checkCanonical(p.inputNullifiers[1]);
        _checkCanonical(p.changeCommitment0);
        _checkCanonical(p.changeCommitment1);
        _checkCanonical(p.bridgeMessage);
        _checkCanonical(p.refundCommitment);
        for (uint256 i = 0; i < 6; i++) {
            _checkCanonical(p.ciphertexts[i]);
        }

        if (!_callVerifier(bridgeOutVerifier, p.proof, _bridgeOutInputs(p))) revert InvalidProof();

        nullifierSpent[p.inputNullifiers[0]] = true;
        nullifierSpent[p.inputNullifiers[1]] = true;
        (uint32 idx0, uint32 idx1) = _insertTwoLeaves(p.changeCommitment0, p.changeCommitment1);
        (uint32 outboxIndex,) = outboxTree.insertTwoLeaves(p.bridgeMessage, 0);
        pendingMessages[p.bridgeMessage] = PendingMessage({
            status: BridgeStatus.Pending,
            deadlineBucket: p.deadlineBucket,
            outboxIndex: outboxIndex,
            refundCommitment: p.refundCommitment
        });

        emit NewNullifier(p.inputNullifiers[0], true, p.ciphertexts[0]);
        emit NewNullifier(p.inputNullifiers[1], true, p.ciphertexts[1]);
        emit NewCommitment(p.changeCommitment0, idx0, ext.encryptedOutput0, p.ciphertexts[2]);
        emit NewCommitment(p.changeCommitment1, idx1, ext.encryptedOutput1, p.ciphertexts[3]);
        emit BridgeOut(
            p.bridgeMessage,
            outboxIndex,
            p.deadlineBucket,
            p.refundCommitment,
            p.ciphertexts[4],
            p.ciphertexts[5],
            ext.encryptedRefund,
            ext.encryptedBridgeMessage
        );
    }

    /// B8 `bridge_out` public signals: 6 ciphertexts field-major, then D,
    /// nonce, root, extDataHash, nullifiers, change commitments, C, refund
    /// commitment, scale, assetId, srcChain (this chain), dstChain, deadline.
    function _bridgeOutInputs(BridgeOutProof calldata p) internal view returns (uint256[] memory inputs) {
        inputs = new uint256[](46);
        uint256 k = _fieldMajor(inputs, p.ciphertexts);
        inputs[k++] = adminViewKeyX;
        inputs[k++] = adminViewKeyY;
        inputs[k++] = uint256(p.extDataHash); // nonce
        inputs[k++] = p.root;
        inputs[k++] = uint256(p.extDataHash);
        inputs[k++] = p.inputNullifiers[0];
        inputs[k++] = p.inputNullifiers[1];
        inputs[k++] = p.changeCommitment0;
        inputs[k++] = p.changeCommitment1;
        inputs[k++] = p.bridgeMessage;
        inputs[k++] = p.refundCommitment;
        inputs[k++] = SCALE;
        inputs[k++] = assetId;
        inputs[k++] = block.chainid;
        inputs[k++] = remoteChainId;
        inputs[k++] = p.deadlineBucket;
    }

    /// Claims a bridge message from the paired chain and creates two notes for
    /// its recipient, backed by this pool's liquidity (B8).
    function bridgeIn(BridgeInProof calldata p, BridgeInExtData calldata ext) external {
        if (!knownRemoteRoot[p.remoteRoot]) revert UnknownRemoteRoot();
        if (claimNullifierSpent[p.claimNullifier]) revert AlreadyClaimed();
        if (hashBridgeInExtData(ext) != p.extDataHash) revert WrongExtHash();
        // Lint: deadlines are whole hours; validator drift is seconds.
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp >= uint256(p.deadlineBucket) * 3600) revert DeadlinePassed();
        if (p.ciphertexts.length != 2) revert WrongGvkCiphertextCount();
        _checkCanonical(p.claimNullifier);
        _checkCanonical(p.outputCommitment0);
        _checkCanonical(p.outputCommitment1);
        _checkCanonical(p.ciphertexts[0]);
        _checkCanonical(p.ciphertexts[1]);

        if (!_callVerifier(bridgeInVerifier, p.proof, _bridgeInInputs(p))) revert InvalidProof();

        claimNullifierSpent[p.claimNullifier] = true;
        (uint32 idx0, uint32 idx1) = _insertTwoLeaves(p.outputCommitment0, p.outputCommitment1);

        emit NewCommitment(p.outputCommitment0, idx0, ext.encryptedOutput0, p.ciphertexts[0]);
        emit NewCommitment(p.outputCommitment1, idx1, ext.encryptedOutput1, p.ciphertexts[1]);
        emit BridgeIn(p.claimNullifier, p.remoteRoot);
    }

    /// B8 `bridge_in` public signals: 2 ciphertexts field-major, then D,
    /// nonce, remoteRoot, extDataHash, claimNullifier, output commitments,
    /// scale, assetId, srcChain (the paired chain), dstChain (this chain),
    /// deadline.
    function _bridgeInInputs(BridgeInProof calldata p) internal view returns (uint256[] memory inputs) {
        inputs = new uint256[](23);
        uint256 k = _fieldMajor(inputs, p.ciphertexts);
        inputs[k++] = adminViewKeyX;
        inputs[k++] = adminViewKeyY;
        inputs[k++] = uint256(p.extDataHash); // nonce
        inputs[k++] = p.remoteRoot;
        inputs[k++] = uint256(p.extDataHash);
        inputs[k++] = p.claimNullifier;
        inputs[k++] = p.outputCommitment0;
        inputs[k++] = p.outputCommitment1;
        inputs[k++] = SCALE;
        inputs[k++] = assetId;
        inputs[k++] = remoteChainId;
        inputs[k++] = block.chainid;
        inputs[k++] = p.deadlineBucket;
    }

    /// Writes ciphertexts field-major (every R pair, then every c1, c2, c3)
    /// from index 0 and returns the next index.
    function _fieldMajor(uint256[] memory inputs, GvkCiphertext[] calldata cts) private pure returns (uint256 k) {
        uint256 n = cts.length;
        for (uint256 i = 0; i < n; i++) {
            inputs[k++] = cts[i].r.x;
            inputs[k++] = cts[i].r.y;
        }
        for (uint256 i = 0; i < n; i++) {
            inputs[k++] = cts[i].c1;
        }
        for (uint256 i = 0; i < n; i++) {
            inputs[k++] = cts[i].c2;
        }
        for (uint256 i = 0; i < n; i++) {
            inputs[k++] = cts[i].c3;
        }
    }

    /// Settles a claimed message after its deadline (attestation status 0x02).
    /// Its value stays here as liquidity.
    function finalize(uint256 bridgeMessage, bytes calldata attestation) external {
        _settle(bridgeMessage, 0x02, attestation).status = BridgeStatus.Finalized;
        emit BridgeFinalized(bridgeMessage);
    }

    /// Refunds an unclaimed message after its deadline (attestation status
    /// 0x01): inserts the stored refund note as the pair (refund, 0).
    function refund(uint256 bridgeMessage, bytes calldata attestation) external {
        PendingMessage storage m = _settle(bridgeMessage, 0x01, attestation);
        m.status = BridgeStatus.Refunded;
        (uint32 idx0, uint32 idx1) = _insertTwoLeaves(m.refundCommitment, 0);
        GvkCiphertext memory none;
        // The refund note's GVK ciphertext and delivery payload were published
        // in BridgeOut; these events keep the note tree reconstructible.
        emit NewCommitment(m.refundCommitment, idx0, "", none);
        emit NewCommitment(0, idx1, "", none);
        emit BridgeRefunded(bridgeMessage, m.refundCommitment, idx0);
    }

    /// Checks shared by `finalize` and `refund`: the message is pending, its
    /// deadline plus `REFUND_GRACE` has passed, and the attester signed
    /// `status` for it. Returns the message for the caller to update.
    function _settle(uint256 bridgeMessage, uint8 status, bytes calldata attestation)
        private
        view
        returns (PendingMessage storage m)
    {
        m = pendingMessages[bridgeMessage];
        if (m.status != BridgeStatus.Pending) revert NotPending();
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < uint256(m.deadlineBucket) * 3600 + REFUND_GRACE) revert TooEarly();
        if (!_isValidAttestation(bridgeMessage, status, attestation)) revert InvalidAttestation();
    }

    /// B12: `attester` signed keccak256("ZKROSS-ATTEST-v1" ‖ src_chain ‖ pool ‖
    /// C ‖ status) as r ‖ s ‖ v with low s.
    function _isValidAttestation(uint256 bridgeMessage, uint8 status, bytes calldata sig) private view returns (bool) {
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1_HALF_N || (v != 27 && v != 28)) return false;
        bytes32 digest = attestationDigest(bridgeMessage, status);
        address signer = ecrecover(digest, v, r, s);
        return signer != address(0) && signer == attester;
    }

    /// The digest the attester signs for a message sent from this pool.
    function attestationDigest(uint256 bridgeMessage, uint8 status) public view returns (bytes32) {
        return keccak256(
            abi.encodePacked(
                "ZKROSS-ATTEST-v1",
                bytes32(block.chainid),
                bytes32(uint256(uint160(address(this)))),
                bytes32(bridgeMessage),
                status
            )
        );
    }

    // Bridge getters

    /// The outbox tree's latest root, which the root poster copies to the
    /// paired chain.
    function getOutboxRoot() external view returns (uint256) {
        return outboxTree.getLastRoot();
    }

    /// True if `root` is in the outbox tree's root history.
    function isKnownOutboxRoot(uint256 root) external view returns (bool) {
        return outboxTree.isKnownRoot(root);
    }

    /// Next free leaf of the outbox tree.
    function outboxNextIndex() external view returns (uint64) {
        return outboxTree.nextIndex;
    }

    /// True if the root poster posted `root`.
    function isKnownRemoteRoot(uint256 root) external view returns (bool) {
        return knownRemoteRoot[root];
    }

    /// True if a `bridgeIn` used `claimNullifier`.
    function isClaimed(uint256 claimNullifier) external view returns (bool) {
        return claimNullifierSpent[claimNullifier];
    }

    /// A message sent from this pool; all zero (status None) if unknown.
    function getPendingMessage(uint256 bridgeMessage) external view returns (PendingMessage memory) {
        return pendingMessages[bridgeMessage];
    }

    /// Calls the token and requires success plus a true (or empty) return.
    function _safeCall(bytes memory data) private {
        (bool ok, bytes memory ret) = address(token).call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool))) || address(token).code.length == 0) {
            revert TokenTransferFailed();
        }
    }
}
