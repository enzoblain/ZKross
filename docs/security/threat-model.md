# ZKross threat model

Task 2.1 of [`docs/roadmap.md`](../roadmap.md). It lists every actor, asset and
trust assumption of the bridge, and maps each threat to a test that checks the
control or to an accepted risk. Tasks 2.2 to 2.4 write the adversarial and
mutation tests named here; task 2.6 fixes the findings; task 2.7 reports on
all of it.

- **Scope:** the circuits (`spp/circuits/src/zkross/bridge.circom` and the SPP
  templates it uses), both pools (`spp/contracts/pool-gvk`,
  `contracts/ethereum/src/ShieldedPool.sol`), the bridge services
  (`services/bridge`: relayer, root poster, refund attester), the indexer
  (`services/indexer`), the web app (`apps/frontend`), the auditor key and the
  user flows (deposit, private transfer, withdraw, bridge out, claim, refund,
  recovery).
- **Baseline:** `main` at `9b33d14` (2026-12-10), the deployment in
  `deployments.json`. Formats are those of [`docs/spec.md`](../spec.md).
- **Deployment:** Stellar testnet and Sepolia only, Circle's test USDC, single
  operator. Nothing here is a mainnet security claim.
- **Out of scope:** bugs in Soroban, the EVM, BN254 precompiles, Circom or
  snarkjs themselves; wallet software; denial of service on the chains.

## Contents

1. [System and trust boundaries](#1-system-and-trust-boundaries)
2. [Assets](#2-assets)
3. [Actors](#3-actors)
4. [Trust assumptions](#4-trust-assumptions)
5. [Threats](#5-threats)
6. [Accepted risks](#6-accepted-risks)
7. [Findings for task 2.6](#7-findings-for-task-26)
8. [Test plan by task](#8-test-plan-by-task)

## 1. System and trust boundaries

```mermaid
flowchart LR
    subgraph Browser["User's browser (trusted by its user)"]
        W[Wallet: MetaMask or Freighter]
        A[Web app: note key, notes, prover]
    end
    subgraph Operator["Operator machine or VM (trusted, single operator)"]
        RL[Relayer]
        RP[Root poster]
        RA[Refund attester + GVK private key]
        IX[Indexer]
    end
    subgraph Stellar["Stellar testnet (trusted chain)"]
        SP[pool-gvk + bridge]
        SV[Groth16 verifiers]
    end
    subgraph Sepolia["Sepolia (trusted chain)"]
        EP[ShieldedPool.sol]
        EV[Groth16 verifiers]
    end
    AU[Auditor: Admin view + GVK private key]
    W -- signature derives note key --> A
    A -- proofs, ext data --> RL
    A -- deposits --> SP & EP
    RL -- transact, bridge_out, bridge_in --> SP & EP
    SP -- outbox root --> RP -- post_remote_root --> EP
    EP -- finalized outbox root --> RP -- post_remote_root --> SP
    RA -- reads claims, signs finalize / refund --> SP & EP
    IX -- reads events --> SP & EP
    A -- reads history --> IX
    AU -- decrypts every note --> IX
    SP --- SV
    EP --- EV
```

Trust boundaries, from the contracts' point of view:

- **Proof boundary.** A pool accepts state changes only with a Groth16 proof
  over public inputs it assembles itself; the Global View Key, the scale, the
  asset ID, the chain IDs and the nonce come from contract state, never from
  the caller (docs/spec.md B9).
- **Root boundary.** `bridge_in` trusts any root the root poster posted. The
  root poster is the only bridge between the two chains' states.
- **Settlement boundary.** `finalize` and `refund` trust the attester's
  signature on "claimed" or "not claimed".
- **Client boundary.** The relayer, the indexer and RPC providers are not
  trusted with correctness by the app: every transaction is checked by the
  pool, and indexer data is checked against the chain (see
  [`docs/indexer.md`](../indexer.md#trust-and-privacy)). They are trusted with
  liveness and see metadata.

## 2. Assets

| ID | Asset | Where it lives | Harm if lost |
| --- | --- | --- | --- |
| AS-1 | Users' shielded USDC (note value) | Token balance of each pool, owned through notes | Theft or freezing of user funds |
| AS-2 | Pool liquidity | The same token balance (no separate ledger, docs/spec.md B14) | Claims cannot be withdrawn; user deposits back other users' claims |
| AS-3 | Bridged value in flight | A pending `C` on the source pool, its refund note, its claim on the destination | Value created twice (claim and refund) or lost (neither) |
| AS-4 | Note spending key and X25519 delivery key | Derived in the browser from one wallet signature, kept in memory | Theft of every note of the user, on both chains |
| AS-5 | Note secrets (amount, blinding) and bridge secrets (`claim_secret`) | Browser local storage (`zkross:v1`), encrypted delivery payloads on chain | Loss of privacy; a lost blinding makes a note unspendable unless recovered from chain |
| AS-6 | Unlinkability (who paid whom, amounts inside the pools, deposit ↔ claim ↔ withdrawal links) | Hidden by the circuits and the relayer | Privacy loss, the product's purpose |
| AS-7 | Global View Key private scalar | Auditor (Admin view, pasted, memory only) and refund attester (`ZKROSS_GVK_PRIV`) | Full, retroactive privacy loss for every transaction on both pools |
| AS-8 | Auditability (every note encrypted to the GVK) | Enforced in-circuit, `D` from contract state | Funds move that the auditor cannot see |
| AS-9 | Attester secp256k1 key | Refund attester service (`ZKROSS_ATTESTER_KEY`) | Forged settlements: double value or lost refunds |
| AS-10 | Root poster keys | Stellar CLI identity `zkross-poster`, `SEPOLIA_POSTER_KEY` | Forged remote roots: unlimited claims |
| AS-11 | Relayer keys and their gas balance | `STELLAR_RELAYER_SECRET`, `SEPOLIA_RELAYER_KEY` | Relayer stops; its testnet gas is spent |
| AS-12 | Pool admin keys | Stellar CLI identity `zkross-deployer` (pool admin and admin of both ASP trees, `scripts/testnet/deploy-stellar.sh`); the Sepolia deployer key | Deposits paused; liquidity added; admin transferred; ASP trees swapped (inert under the open policy, TA-12). The services also load `zkross-deployer` for every Stellar read (`services/bridge/src/lib/stellar.ts`, `view`), so the admin key sits on the service host (F-11) |
| AS-17 | Attester's Stellar submission key | Stellar CLI identity `zkross-attester` | Settlements on Stellar stop until another account submits them; settlement is permissionless (P-10), so no other power |
| AS-13 | Groth16 proving keys and the setup's toxic waste | Single-party setup (`spp/deployments/testnet/circuit_keys`) | Whoever kept the toxic waste can forge any proof |
| AS-14 | Verification keys and verifier contracts | Built into the verifier contracts, immutable | A wrong key accepts forged proofs or rejects all proofs |
| AS-15 | Service availability | Relayer, root poster, refund attester, indexer | Bridges stall; refunds wait; without the indexer, no Stellar proof can be built and recovery falls back to RPC |
| AS-16 | Indexer history | SQLite on the operator's machine or the beta's VM | Stellar deposits, withdrawals and bridge outs, and claims of transfers from Stellar, stop until it is back; recovery and the Admin view fall back to RPC (7-day window on Stellar) |

## 3. Actors

| ID | Actor | Capabilities | Trust |
| --- | --- | --- | --- |
| AC-1 | User (sender) | Holds a note key; deposits, transfers, withdraws, bridges out; picks `recipient_pk`, `claim_secret`, the refund key and the deadline | Trusted with their own funds only |
| AC-2 | Recipient | Holds the note key `C` was sent to; claims on the destination | Trusted with their own funds only |
| AC-3 | Malicious user | Any transaction to either pool with any arguments, any proof they can compute, front-running, spam; colludes with other users | Untrusted |
| AC-4 | Public observer | Reads both chains, all events and ciphertexts | Untrusted (sees what is public) |
| AC-5 | Relayer operator | Sees every relayed request and its client IP; chooses whether and when to submit; pays gas | Trusted for liveness and metadata only |
| AC-6 | Root poster | Posts any root to either pool's remote-root set | **Fully trusted** for solvency (TA-3) |
| AC-7 | Refund attester | Signs "claimed" or "not claimed" for any `C`; holds the GVK private key | **Fully trusted** for settlement (TA-4) |
| AC-8 | Auditor | Holds the GVK private key; decrypts every note, input and bridge message | Trusted with privacy (TA-5) |
| AC-9 | Pool admin | Pauses deposits, adds liquidity, transfers admin, calls `init_bridge` once (Stellar), and on Stellar points the pool at another ASP membership or non-membership tree (`update_asp_membership`, `update_asp_non_membership`, only trees running the Wasm hash fixed at construction) | Trusted for liveness; cannot move pool funds out |
| AC-16 | ASP tree admin (Stellar) | Adds or removes leaves of the ASP membership and non-membership trees the pool points at; today the same identity as the pool admin (`zkross-deployer`) | No power while the pool's `policy_flags` are 0 (TA-12) |
| AC-10 | Setup runner | Ran the single-party Groth16 setup | **Fully trusted** for soundness (TA-1) |
| AC-11 | Indexer operator | Serves history and Merkle paths; sees client IPs and requested ranges | Untrusted for correctness, trusted with metadata |
| AC-12 | RPC providers (Stellar RPC, Tenderly gateway) | Answer the services' and the app's reads; can censor submissions | Trusted by the root poster and the attester for the values they read (TA-6) |
| AC-13 | Frontend host and supply chain (Cloudflare Pages, npm dependencies, CI) | Serve the JavaScript that derives the note key | Trusted by every user of the site (TA-8) |
| AC-14 | Chain validators (Stellar validators, Ethereum proposers) | Order transactions, set timestamps within protocol limits, reorg Sepolia before finality | Trusted to follow their protocol (TA-2) |
| AC-15 | Wallets (MetaMask, Freighter) | Show and sign the note-key message | Trusted by their user |

## 4. Trust assumptions

Each assumption names what breaks when it fails. Those marked **testnet** are
accepted for the sprint and listed again in [Accepted risks](#6-accepted-risks).

| ID | Assumption | If it fails |
| --- | --- | --- |
| TA-1 | **testnet** The single-party Groth16 setup's toxic waste was destroyed. | Anyone holding it forges proofs for every circuit: unlimited theft from both pools, notes not encrypted to the GVK. |
| TA-2 | Both chains are live and final: Stellar ledgers are final when closed; Sepolia blocks are final at the `finalized` tag; timestamps drift by much less than the one-hour grace (docs/spec.md B5). | A reorg past `finalized` or a clock off by an hour can let a message be claimed and refunded. |
| TA-3 | **testnet** The root poster posts only outbox roots that the paired pool actually had, read at a final block. | A fabricated root lets anyone claim any amount on the destination pool: every user's funds and all liquidity there can be drained. |
| TA-4 | **testnet** The attester signs "not claimed" only for messages whose claim nullifier is unspent on the destination at a final block after the deadline, and "claimed" only for spent ones. | "Not claimed" on a claimed message pays it twice (claim and refund). "Claimed" on an unclaimed one destroys the sender's value. |
| TA-5 | **testnet** The GVK private key is known only to the auditor and the attester, and stays secret. | Every past and future transaction on both pools is deanonymised. Funds are not at risk. |
| TA-6 | **testnet** The RPC endpoints the root poster and attester read return the chains' real state. | Same as TA-3 or TA-4: a lying RPC makes an honest service post a fake root or sign a false attestation. |
| TA-7 | The verifier contracts embed the verification keys of the committed circuits. | A mismatched key accepts proofs of another statement, or rejects all proofs. |
| TA-8 | **testnet** The site's JavaScript is the repository's code, built by CI, served unmodified. | A modified site steals note keys at the next signature. |
| TA-9 | Users keep their wallet, the signature of the note-key message and their browser free of malware. | The user's notes are stolen. |
| TA-10 | **testnet** One relayer, one root poster, one attester, one admin per chain, all run by the operator. | Each is a single point of failure for liveness; see TA-3 and TA-4 for safety. |
| TA-12 | The Stellar pool runs SPP's open policy: `policy_flags = 0`, set at construction with no setter (`deploy-stellar.sh` passes `--policy_flags 0`). Under it `transact` neither reads the ASP trees nor passes their roots to the verifier, and the bridge functions never use them; the ASP trees exist only because SPP's constructor requires them. The Ethereum pool has no ASP code at all ("open policy only" decision, `ShieldedPool.sol` header). SPP's other admin functions stay exported on Stellar and are reviewed in P-11: the two-step admin transfer (`update_admin`, `accept_admin`, `cancel_admin_transfer`) and `pause_deposits` / `unpause_deposits`, which block deposits only. | If the flags were not 0, the ASP tree admin could block any user's transfers and withdrawals by changing tree contents, and an ASP tree swap (`update_asp_*`) would change who may spend. |
| TA-11 | USDC behaves as a standard token: no transfer hooks, no fee on transfer, no rebasing (Circle's SAC on Stellar, Circle's ERC-20 on Sepolia). | Accounting by token balance (docs/spec.md B14) breaks. |

**Correction to earlier docs.** The README used to say the root poster and the
refund attester "can stall the system but cannot steal funds". TA-3 and TA-4
show that is wrong: both can cause loss of funds. The README now says so.

## 5. Threats

Each threat has a severity for this testnet deployment (**Critical**: funds of
many users; **High**: one user's funds or all privacy; **Medium**: a stall or a
partial privacy loss; **Low**: nuisance), its existing control, and how it is
verified.

How tests are named:

- **Existing** tests are named as they are in the repository today.
- **New contract tests (2.2, 2.3)** are written once for both pools with the
  same words: on Stellar `adv_<name>` in a new
  `spp/contracts/pool-gvk/src/test_adversarial.rs`, on Ethereum
  `test_adv<Name>` (camel case) in a new
  `contracts/ethereum/test/ShieldedPoolAdversarial.t.sol`. A tag says where
  each one runs: **[S+E]** both, **[S]** Stellar only, **[E]** Ethereum only.
  Example: `adv_second_claim_with_new_outputs_is_refused` is
  `test_advSecondClaimWithNewOutputsIsRefused` on Ethereum.
- **New mutations (2.4)** continue the IDs of `scripts/circuits/mutations.json`
  (`O28`…, `I20`…, `G1`… for SPP's GVK template and `M1` for SPP's
  `MerkleProof` template, which the bridge circuits use), each with the test
  in `spp/circuits/src/test/prove_bridge.rs` that must kill it.
- **Service and app tests (2.6)** go next to the code they test, named as given.

### 5.1 Circuits

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| C-1 | A proof spends a note that is not in the tree, not owned by the prover, or under a forged nullifier, or spends one note twice under two nullifiers through an aliased path index. | Critical | SPP's transaction core inside `BridgeOut`; SPP's `MerkleProof` decomposes each path index into 20 bits, so a note has one path index and one nullifier | Existing mutations O21, O22, O23, O26. New **M1** (in `merkleProof.circom`, `indexBits.in <== pathIndices;` → `indexBits.in <-- pathIndices % 2**20;`), test `bridge_out_rejects_a_path_index_of_two_to_the_20` (the exploit witness spends a real note with path index `i + 2^20`, which gives a second nullifier for the same note) |
| C-2 | `bridge_out` moves more value into `C` or the refund note than it spends (inflation), or a change note overflows. | Critical | Value balance with `publicAmount = -(amount × scale)`, 64-bit `amount`, 248-bit outputs | Existing mutations O1, O3, O5, O7, O8, O25, O27 |
| C-3 | `bridge_in` creates notes worth more than `C`. | Critical | `sumOuts === amount × scale`, 248-bit outputs | Existing mutations I1, I4, I10, I11 |
| C-4 | The scale used for the value is not the public `scale`. Two directions mint ×10: a Stellar `bridge_out` that uses scale 1 burns `amount` stroops for a `C` worth `amount` micro-USDC, and an Ethereum `bridge_in` that uses scale 10 creates notes worth ten times `C`. The other two directions only hurt the prover. | Critical | `bridged.scale <== scale` in both circuits | New mutations **O28** (`bridged.scale <== scale;` → `bridged.scale <-- 1;` in `BridgeOut`), test `bridge_out_value_uses_the_public_scale` with the exploit witness (public scale 10, value computed with 1); **I20** (`bridged.scale <== scale;` → `bridged.scale <-- 10;` in `BridgeIn`), test `bridge_in_value_uses_the_public_scale` with the exploit witness (public scale 1, notes worth `amount × 10`) |
| C-5 | `C` is not bound to its source chain, asset or deadline, so a message is claimed on a pool it was not sent from, for another asset, or after its real deadline. | Critical | `C`'s fields wired from public inputs (docs/spec.md B3) | Existing O6, I5, I6. New **O29** (`msg.srcChain <== srcChain;` → `<-- srcChain + 1`), test `bridge_out_rejects_a_wrong_source_chain`; **O30** (`msg.assetId`), test `bridge_out_rejects_a_wrong_asset_id`; **O31** (`msg.deadlineBucket`), test `bridge_out_rejects_a_different_deadline`; **I21** (`msg.srcChain` in `BridgeIn`), test `bridge_in_rejects_a_message_from_another_source_chain`; **I22** (`msg.assetId` in `BridgeIn`), test `bridge_in_rejects_a_wrong_asset_id` |
| C-6 | `bridge_in` proves membership of a leaf that is not the `C` it rebuilds (another user's `C`, a `0` padding leaf). | Critical | `tree.leaf <== msg.out` | Existing I3. New **I23** (`tree.leaf <== msg.out;` → `tree.leaf <-- msg.out + 1;`), test `bridge_in_rejects_a_leaf_that_is_not_c`. The path index of `bridge_in` is a private input used only by `MerkleProof`, so a mutation of its wiring changes no constraint and is not listed; aliasing there cannot create a second claim nullifier, which depends on `claim_secret` only |
| C-7 | The claim nullifier is not derived from the `claim_secret` inside `C`, so one `C` can be claimed twice under two nullifiers. | Critical | Same `claimSecret` signal in `msg` and `claim`, second input fixed to 0 | Existing I7. New **I24** (`claim.inputs[0] <== claimSecret;` → `<-- claimSecret + 1`), test `bridge_in_claim_nullifier_uses_the_secret_inside_c`; **I25** (`claim.inputs[1] <== 0;` → `<-- 1`), test `bridge_in_claim_nullifier_matches_spec_vector` |
| C-8 | `C` names a recipient other than the one encrypted to the GVK, or the refund note belongs to a key the GVK does not see: the auditor's view and the attester's rebuild of `C` diverge from the chain. | High | `msg.recipientPk`, `refund.inputs[1..2]` and the GVK inputs share signals | Existing O17, O18, O19. New **O32** (`msg.recipientPk <== recipientPk;` → `<-- recipientPk + 1`), test `bridge_out_c_carries_the_encrypted_recipient`; **O33** (`msg.claimSecret <== claimSecret;` → `<-- claimSecret + 1`), test `bridge_out_c_carries_the_encrypted_claim_secret`; **O34** (`refund.inputs[1] <== refundPk;` → `<-- refundPk + 1`), test `bridge_out_refund_note_belongs_to_the_encrypted_key`; **O35** (`gvk.outPubkey[nOuts] <== refundPk;` → `<-- refundPk + 1`), same test |
| C-9 | Notes are encrypted to a key other than the public `D` (GVK evasion), or `D` is a low-order point that makes every ciphertext decryptable by anyone. | High | `gvk.D <== D` in both circuits; SPP's low-order and degenerate-secret guards in `globalViewKey.circom`; pools validate `D` at construction | Existing O9–O20, I12–I19, `transact_never_accepts_caller_supplied_admin_view_key`. New **O36** (`gvk.D[0] <== D[0];` → `<-- D[0] + 1` in `BridgeOut`), test `bridge_out_encrypts_to_the_public_view_key`; **I26** (same in `BridgeIn`), test `bridge_in_encrypts_to_the_public_view_key`; **G1** (`lowOrderCheck.out === 0;` deleted in `globalViewKey.circom`), test `gvk_rejects_a_low_order_view_key`; **G2** (`sCheck.out === 0;` deleted), test `gvk_rejects_a_degenerate_shared_secret` |
| C-10 | `extDataHash` or `nonce` is a public input no constraint uses, so a relayer swaps the delivery payloads under a valid proof (the recipient never finds the notes). | Medium | SPP's `extDataHash` square in the transaction core; `extDataSquare` in `BridgeIn`; `nonce` feeds the GVK encryption | Existing O20, I19. New **O37** (`core.extDataHash <== extDataHash;` → `<-- 0`), test `bridge_out_binds_the_ext_data_hash`; **I27** (`signal extDataSquare <== extDataHash * extDataHash;` deleted), test `bridge_in_binds_the_ext_data_hash` (checks the R1CS has a constraint on the signal) |
| C-11 | The verification keys in the verifier contracts are not those of the committed circuits. | Critical | Keys generated once and committed | New **[S]** `adv_bridge_verifiers_embed_the_committed_keys`; **[E]** `test_advVerifierConstantsMatchTheCommittedKeys` (each Solidity verifier's constants against the committed `*_vk.json`: `spp/deployments/zkross/circuit_keys/` for `bridge_out` and `bridge_in`, `spp/deployments/testnet/circuit_keys/` for SPP's `policy_tx_2_2_gvk_T`) |
| C-12 | Toxic waste of the single-party setup kept. | Critical | None on testnet | Accepted risk AR-1 |

### 5.2 Pools (both chains)

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| P-1 | Double spend: a nullifier spent by `transact` is spent again by `bridge_out`, or the other way round, or a `bridge_out` is replayed. | Critical | One nullifier set for both functions; nullifiers checked before and marked after verification | Existing `bridge_out_rejects_a_spent_nullifier`, `bridge_out_rejects_a_replay` (and `test_bridgeOutRejects…` on Ethereum). New **[S+E]** `adv_nullifier_spent_by_transact_blocks_bridge_out`, `adv_nullifier_spent_by_bridge_out_blocks_transact`, `adv_bridge_out_leaves_equal_nullifiers_to_the_circuit` (Stellar: forwarded to the circuit, which refuses them). From R.1 the Ethereum pool refuses equal nullifiers itself, before the verifier: **[E]** `test_advBridgeOutRefusesEqualNullifiers` (AR-21) |
| P-2 | Double claim: the same `C` claimed twice, with the same or with new output commitments, on the same pool. | Critical | Claim-nullifier set checked before and set after verification | Existing `bridge_in_rejects_a_second_claim`, `test_bridgeInRejectsASecondClaim`. New **[S+E]** `adv_second_claim_with_new_outputs_is_refused` |
| P-3 | Wrong root: an unknown, evicted or local root is used; a note-tree root is passed as a remote root or the reverse. | Critical | Note roots: 90-root history; remote roots: separate set written only by the poster | Existing `bridge_out_rejects_an_unknown_root`, `test_bridgeOutRejectsAStaleRoot`, `bridge_in_rejects_an_unknown_remote_root`. New **[S]** `adv_bridge_out_rejects_an_evicted_root`; **[S+E]** `adv_bridge_in_refuses_a_local_outbox_root`, `adv_bridge_in_refuses_a_local_note_root`, `adv_bridge_out_refuses_a_posted_remote_root` |
| P-4 | Timing: a claim at or after the deadline, a settlement before the grace, or a deadline outside 2–48 h. | High | B5 checks in `bridge_out`, `bridge_in`, `settle` | Existing `bridge_out_enforces_the_deadline_window`, `bridge_in_rejects_a_claim_after_the_deadline`, `settling_before_the_grace_period_is_refused`. New **[S+E]** boundary tests `adv_claim_one_second_before_the_deadline_succeeds`, `adv_claim_at_the_deadline_is_refused`, `adv_settle_one_second_before_the_grace_is_refused`, `adv_settle_at_the_grace_succeeds`, `adv_refund_weeks_after_the_deadline_still_works` |
| P-5 | Double settlement: a message refunded and finalized, refunded twice, or settled with the other status's signature. | Critical | Status `Pending` required; status byte in the digest | Existing `settling_twice_or_an_unknown_message_is_refused`, `refund_refuses_a_claimed_attestation_and_vice_versa`. New **[S+E]** `adv_refund_then_finalize_is_refused`, `adv_finalize_then_refund_is_refused` |
| P-6 | Attestation forgery or replay: another key, another pool, another chain, a malleated `s`, a bad `v`, a truncated signature, the zero address from `ecrecover`. | Critical | B12 digest binds chain, pool, `C`, status; low-s and `v ∈ {27, 28}`; `signer != 0` | Existing `attestations_must_come_from_the_attester_for_this_message_pool_and_chain`, `attestations_must_be_canonical`, `attestation_digest_layout` (and their Ethereum twins). New **[S+E]** `adv_attestation_replayed_on_a_second_pool_is_refused`; **[E]** `test_advAttestationOfWrongLengthIsRefused`, `test_advSignatureRecoveringToZeroIsRefused` (pins that zero recoveries are refused; since the attester can never be zero, `signer != 0` is defence in depth and no test isolates it) |
| P-7 | Field-size inputs: a caller value ≥ r aliases another value in the verifier (double spend through `n + r`), or a `u64` deadline overflows. | Critical | Every caller-supplied field checked `< r`; checked multiplication on Stellar | Existing `bridge_out_rejects_non_canonical_values_and_wrong_counts`, `bridge_in_rejects_changed_ext_data_and_bad_values`, `test_bridgeOutRejectsNonCanonicalValues`. New **[S+E]** `adv_bridge_out_refuses_r_in_every_field`, `adv_bridge_in_refuses_r_in_every_field`, `adv_bridge_out_accepts_r_minus_one_in_every_field` (reaches the verifier), `adv_max_deadline_bucket_does_not_overflow` |
| P-8 | GVK mismatch: a proof whose notes are encrypted to another key is accepted because the caller supplied `D`. | High | `D` from storage in every function | Existing `bridge_out_supplies_d_scale_asset_and_chain_ids`, `bridge_in_supplies_d_scale_asset_and_chain_ids`, `transact_never_accepts_caller_supplied_admin_view_key`. New **[S+E]** with the real verifier and a real proof made for another `D`: `adv_bridge_out_refuses_a_proof_for_another_view_key`, `adv_bridge_in_refuses_a_proof_for_another_view_key` |
| P-9 | Malformed proofs: points off the curve or not in the subgroup, zero points, a proof of another circuit, a real proof with one public signal changed. | Critical | SPP's Groth16 verifier, snarkjs verifier | Existing `transact_refuses_a_proof_with_empty_points_before_the_pool_runs`, `test_transactRefusesAProofWithZeroedPoints`, `bridge_calls_fit_soroban_limits_with_a_real_pairing_check`. New **[S+E]**, real verifier: `adv_bridge_out_refuses_points_off_the_curve`, `adv_bridge_in_refuses_a_transact_proof`, `adv_bridge_out_refuses_a_bridge_in_proof`, `adv_bridge_in_refuses_a_real_proof_with_one_signal_changed` |
| P-10 | Missing authorisation: someone other than the poster posts roots, other than the admin adds liquidity, calls `init_bridge` or swaps an ASP tree, or a new privileged function appears unreviewed. | Critical | `require_auth` / `onlyRootPoster` / `onlyAdmin` | Existing `post_remote_root_requires_the_root_poster`, `add_liquidity_requires_the_admin`, `init_bridge_requires_the_admin`, `init_bridge_runs_only_once`, `pool_gvk_update_asp_membership_requires_admin`, `pool_gvk_update_asp_non_membership_requires_admin`, `update_asp_membership_refuses_a_tree_of_another_code` (and Ethereum twins where they apply). New **[S]** `adv_bridge_out_requires_the_sender_auth`, `adv_bridge_in_requires_the_sender_auth`; **[S+E]** `adv_settlement_needs_only_a_valid_attestation` (any caller); `adv_interface_is_the_reviewed_list` (the exported functions, or selectors, equal a list in the test, so a new function fails the test until reviewed; on Stellar the list includes `update_asp_membership` and `update_asp_non_membership`, each marked as reviewed under TA-12) |
| P-11 | Admin abuse: the admin moves pool funds out, replaces a verifier, the root poster, the attester, `D` or the policy flags, upgrades the code, or uses an ASP tree swap (`update_asp_*`) or the ASP trees' contents to block or admit spenders. | Critical | No such function: configuration immutable (Ethereum constructor, Stellar `init_bridge` once), no setter for `policy_flags`, no upgrade entry point. `update_asp_*` exist on Stellar but only swap trees running the Wasm fixed at construction, and with `policy_flags = 0` no tree is read (TA-12). From the next Ethereum deployment (task R.1), the Ethereum admin can rotate the two operator keys, `rootPoster` and `attester` (`updateRootPoster`, `updateAttester`, each emitting an event the indexer stores), so a leaked operator key no longer needs a redeploy; an admin that installs a key of its own gains the root poster's and the attester's powers (P-1, P-5), so their detection (AR-25) and the indexed rotation events are the control. The other admin functions both pools have move no funds and change no verifier, key or role: the two-step admin transfer (`update_admin` / `accept_admin` / `cancel_admin_transfer` on Stellar, `updateAdmin` / `acceptAdmin` on Ethereum), `pause_deposits` / `unpause_deposits` (deposits only; withdrawals, bridge calls and settlements go on) and `add_liquidity` | `adv_interface_is_the_reviewed_list` (P-10); existing `init_bridge_runs_only_once`, `assert_policy_transact_skips_ignored_asp_root_validation`, `transact_skips_asp_root_canonical_validation_when_flags_ignore_field`. New **[S]** `adv_asp_tree_swap_changes_nothing_under_the_open_policy` (after `update_asp_membership` and `update_asp_non_membership`, the same `transact`, `bridge_out` and `bridge_in` still succeed with the same public inputs), `adv_policy_flags_cannot_change_after_construction`. The deployed `get_policy_flags` value (0) is recorded as evidence in the hardening report (2.7) |
| P-12 | Liquidity exhaustion: claims exceed liquidity, so withdrawals fail; a failed withdrawal half-applies (nullifiers marked, tokens not sent). | High | Token transfer reverts the whole call; solvency by token balance (docs/spec.md B14) | Existing `test_claimedNotesCannotWithdrawMoreThanTheLiquidity`, `test_transactRefusesAWithdrawalLargerThanThePoolBalance`. New **[S]** `adv_withdrawal_above_the_pool_balance_fails_atomically`, `adv_claim_beyond_liquidity_is_withdrawable_after_add_liquidity`. Remaining risk AR-6 |
| P-13 | Cross-pool or cross-function replay: a proof or its ext data replayed on another pool, chain or function. | Critical | Ext-data hashes bind pool, token, chain and a function tag (B11) | Existing `transact_rejects_pool_a_proof_replayed_on_pool_b`, `bridge_ext_hashes_differ_from_each_other_and_from_transact`, `test_bridgeOutExtHashDiffersFromTransactAndBridgeIn`. New **[S+E]** `adv_bridge_in_proof_replayed_on_another_pool_is_refused`, `adv_bridge_out_proof_replayed_on_another_pool_is_refused` |
| P-14 | Front-running: an observer copies a pending relayed proof and submits it first. | Low | Every output is bound by the proof; the copy has the same effect | Existing `bridge_in_rejects_a_second_claim` (the relayer's copy then fails). Accepted risk AR-7 |
| P-15 | Reentrancy through the token during `transact`, `addLiquidity` or a withdrawal. | High | State written before the token call; USDC has no hooks (TA-11) | New **[E]** `test_advReentrantTokenCannotWithdrawTwice` (a mock token that calls back into the pool) |
| P-16 | Storage expiry on Stellar: an archived nullifier, claim flag, pending message or remote root reads as absent and allows a replay, or blocks a refund. | Critical | `extend_persistent` on every write; archived entries must be restored before use, never read as absent | Existing `bridge_storage_is_renewed_on_write`, `transact_renews_the_pool_the_tree_and_the_verifier_by_a_day`. New **[S]** `adv_expired_claim_nullifier_never_reads_as_unclaimed`, `adv_expired_spent_nullifier_never_reads_as_unspent`, `adv_pending_message_is_renewed_until_settlement` |
| P-17 | Tree exhaustion: zero-value `bridge_out` or `transact` calls fill the note tree or the outbox (2^20 leaves) and stop the pool. | Medium | Each insertion costs a proof and fees | Existing `transact_refuses_an_insertion_into_a_full_tree`, `test_transactRefusesAnInsertionIntoAFullTree`. New **[S+E]** `adv_bridge_out_refuses_an_insertion_into_a_full_outbox`. Accepted risk AR-8 |
| P-18 | Bridge used before configuration (Stellar): a call between deploy and `init_bridge`. | Low | Every bridge function answers `NotInitialized` | Existing `bridge_functions_refuse_before_init_bridge` |

### 5.3 Cross-chain protocol

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| X-1 | Encoding mismatch between chains (chain IDs, scale, ext-data hash, Poseidon2, attestation digest) makes valid messages unclaimable or claimable on the wrong pool. | High | docs/spec.md formats and shared vectors | Existing `SpecVectors.t.sol`, `init_bridge_stores_the_config_and_the_chain_id_matches_spec`, `attestation_digest_layout`, `test_attestationDigestLayout` |
| X-2 | Decimal conversion loses or creates stroops. | High | In-circuit scale; leftover digit stays in change | Existing `ethereum_to_stellar_amounts_withdraw_exactly_in_stroops`, `stellar_to_ethereum_bridge_out_binds_scale_ten`, `testFuzz_roundTripKeepsEveryStroop`, frontend `amounts.test.ts` |
| X-3 | Claim and refund of the same message (double value) through clock skew or a claim landing near the deadline. | Critical | Claims stop at the deadline on the destination clock; settlement opens one hour later on the source clock; the attester checks after that | P-4 boundary tests; attester test `attester checks claims at a finalized block` (2.6, F-4). Relies on TA-2 and TA-4 |
| X-4 | Pool redeployment: `C` binds chain IDs and asset, not pool addresses, so a message from a retired pool is claimable on a new pool if its roots are posted, and pending messages of a retired pool are never settled. | High | The root poster reads pool addresses from `deployments.json` only | Accepted risk AR-9, with the runbook rule in [Accepted risks](#6-accepted-risks) |
| X-5 | A message whose recipient never claims (lost key, wrong `recipient_pk`) locks value until settlement. | Medium | Refund after the deadline | Existing `refund_inserts_the_refund_note`; depends on the attester's liveness (F-2) |

### 5.4 Root poster

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| RP-1 | The poster, or anyone with its key, posts a fabricated root and drains the destination pool. | Critical | Trusted operator (TA-3) | Accepted risk AR-2. Detection (2.6, F-8): indexer test `flags a posted remote root that is not an outbox root of the paired pool` in `services/indexer/src/verify.test.ts` |
| RP-2 | The poster posts a Sepolia root from a block later reorged away: the claim on Stellar spends liquidity for a `bridge_out` that no longer exists, and its nullifiers are unspent again on Sepolia. | Critical | `ZKROSS_ETH_ROOT_BLOCK=finalized` by default; `safe` or a block count only by explicit setting | New (2.6) `services/bridge/src/root-poster.test.ts`: `reads the Sepolia root at the finalized block by default`, `reads root and leaf count at the same block`, `refuses an unknown ZKROSS_ETH_ROOT_BLOCK`. Non-default settings: AR-3 |
| RP-3 | A lying or compromised RPC returns a fake root that the honest poster posts. | Critical | One RPC per chain | Accepted risk AR-4; finding F-9 (cross-check against a second source) |
| RP-4 | The poster stops: bridges stall until deadlines pass, then everything is refunded. | Medium | Restart; refunds | Monitoring in task 3.2 |

### 5.5 Refund attester

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| RA-1 | The attester, or anyone with its key, signs "not claimed" for a claimed message: the value is paid twice. | Critical | Trusted operator (TA-4) | Accepted risk AR-2. Detection (2.6, F-8): indexer test `flags a refund whose claim nullifier is spent on the other chain` |
| RA-2 | The attester signs "claimed" for an unclaimed message: the sender's value stays in the pool. | High | Trusted operator | Accepted risk AR-2; the Admin view links each `C` to its claim |
| RA-3 | The attester reads the destination at the latest block, not a final one, and finalizes a message whose claim is later reorged out. | Medium | Settlement runs at least an hour after the deadline, far past Sepolia finality | Finding F-4; new (2.6) `services/bridge/src/refund-attester.test.ts`: `attester checks claims at a finalized block` |
| RA-4 | The attester cannot list Stellar messages: it reads events from the pool's deploy ledger, which the public RPC no longer serves, so the whole round fails on both chains and nothing is ever settled. | High | None today | Finding F-2; new (2.6) `lists pending messages from the indexer past the RPC window` |
| RA-5 | One message that fails (decryption, a rebuilt `C` that does not match, a reverted call) stops every settlement in the round. | Medium | None today | Finding F-3; new (2.6) `one failing message does not stop the others` |
| RA-6 | The attester holds the GVK private key on a server: its compromise is RA-1 plus GK-1. | High | Environment variable only | Accepted risk AR-5 |
| RA-7 | The attester submits Sepolia settlements with the root poster's key (`SEPOLIA_POSTER_KEY`), so one leaked key gives both roles' submission rights. | Low | Submission is permissionless anyway (P-10) | Finding F-7 |

### 5.6 Relayer

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| RL-1 | The relayer changes the recipient, amount, outputs or delivery payloads of a request. | Critical | Ext-data hash and public inputs bound by the proof | Existing `test_transactRefusesAChangedRecipient`, `bridge_out_rejects_changed_ext_data`, `test_bridgeInRejectsChangedExtData`, `test_transactRefusesTamperingWithAnyVerifiedValue` |
| RL-2 | The relayer is used to call other contracts or functions, to make deposits from its own balance, or with extra arguments. | Medium | Allowlist of pools and functions; deposits refused; argument keys checked | Existing `relays withdrawals, transfers and bridge calls to our pools only`, `refuses deposits, other functions, other contracts and extra arguments` (`services/bridge/src/relayer.test.ts`) |
| RL-3 | A request smuggles CLI options: `proof` or an `ext_data` value sent as a string starting with `--` is passed to `stellar contract invoke` as an argument. | Medium | `execFile` (no shell); string values passed through | Finding F-5; new (2.6) `refuses a proof or ext data that is not an object` |
| RL-4 | Gas draining: valid zero-value proofs, which anyone can make, are relayed until the relayer's testnet balance is gone. | Medium | Simulation first, gas and fee caps, 12 requests per minute per IP | Accepted risk AR-10. Finding F-6 below makes the per-IP limit bypassable behind a proxy |
| RL-5 | Behind a proxy (`ZKROSS_RELAYER_TRUST_PROXY=1`) the rate limit keys on the **first** `X-Forwarded-For` address, which the client writes, so any client gets unlimited requests. | Medium | None (the indexer uses the last address) | Finding F-6; new (2.6) `rate-limits by the last X-Forwarded-For address behind a proxy` |
| RL-6 | The relayer censors or delays a user. | Medium | User can submit from their own wallet (linking it); refunds after deadlines | Accepted risk AR-11 |
| RL-7 | The relayer links IP addresses and timing to transactions. | Medium | Logs never pair an IP with a hash | Accepted risk AR-12 (README "Still public") |
| RL-8 | A browser on another origin uses the relayer. | Low | CORS allowlist; scripts are not browsers and are only rate-limited | Existing `CORS allows the site only, and the rate limit applies per IP` |

### 5.7 Indexer

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| IX-1 | The indexer serves a truncated, reordered or forged history, so recovery misses notes, the Admin view is wrong, or a proof is built on a wrong tree and the pool rejects it (no loss). | Medium | Root check on both chains (`verified`), count checks, hole checks, RPC fallback, trial decryption | Existing `services/indexer/src/verify.test.ts`; frontend `indexer.test.ts`: `is unavailable when the chain is not verified`, `refuses a list shorter than the status counts…`, `refuses a list with a hole in it` |
| IX-2 | A forged note shows a balance that does not exist. | Low | A note outside the chain's tree cannot be spent: its proof fails against the pool's root | Existing `recovery.test.ts`: `ignores notes for someone else, tampered payloads…`. Accepted risk AR-13 for the display |
| IX-3 | The indexer learns who asks for what. | Low | No per-user route; whole lists only | Accepted (see `docs/indexer.md`) |

### 5.8 Auditor key (Global View Key)

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| GK-1 | The GVK private key leaks (auditor, attester host, a backup): every transaction ever made on both pools is deanonymised, including links across chains. | High | Kept in memory in the Admin view; environment variable on the attester | Accepted risk AR-5 (threshold key and rotation: roadmap "Later") |
| GK-2 | The GVK private key is lost: the audit trail and the attester stop. | High | Operator backup | Accepted risk AR-5 |
| GK-3 | The Admin view writes the pasted key to storage or sends it. | High | Component state only | New (2.6) frontend test `admin view never stores or sends the view key` |
| GK-4 | Notes escape the GVK (C-9, P-8). | High | In-circuit encryption, `D` from storage | See C-9, P-8 |

### 5.9 User flows and the web app

| ID | Threat | Sev. | Control | Verified by |
| --- | --- | --- | --- | --- |
| UF-1 | Phishing for the note key: the key message (`ZKross note key v1`) does not bind the site's origin, so any site that gets the same signature derives the user's note key and spends every note. | High | Wallets show the message text | Accepted risk AR-14; existing `signs the v1 message, so the wallet keeps its existing notes` pins the message |
| UF-2 | A modified site or dependency steals note keys or notes. | Critical | CI builds the site; lockfile | Accepted risk AR-15 (TA-8) |
| UF-3 | Local storage reveals the user's notes, transfers and claim secrets to another script on the origin or to someone with the device. | Medium | Spending key never stored; notes without it cannot be spent | Existing `is none until chosen, then the wallet and public key only` (`keys.test.ts`). Accepted risk AR-16 |
| UF-4 | Lost browser data loses notes. | Medium | Recover from chain (indexer, then RPC) | Existing `finds the notes the site deposited after the browser is wiped` (`recovery.test.ts`) |
| UF-5 | Weak randomness for blindings, salts or `claim_secret` makes notes or messages guessable or colliding. | High | `crypto.getRandomValues` with rejection sampling | Existing `rejects out-of-range and zero draws rather than reducing modulo the field` (`zk/random-field.test.ts`) |
| UF-6 | Deposits and withdrawals link users by amount and timing. | Medium | Privacy tips in the app | Accepted risk AR-12 |
| UF-7 | A recipient claims too late and loses the race against the deadline. | Low | Refund to the sender; the app resumes claims | Existing `turns a bridge out still waiting for its claim into a transfer to resume, once` |

## 6. Accepted risks

Accepted for the testnet sprint. The owner's list of accepted testnet trust is
in [`docs/agents/zk-bridge.md`](../agents/zk-bridge.md) (*Decisions that do
not change without the user*), which points here for the full list, and in
the README's *Trust assumptions*. The rows that go beyond those lists (AR-3,
AR-4, AR-6 to AR-25; AR-17 to AR-25 added by task 2.6) are proposed by this model for the owner's review of this
document. None is acceptable on mainnet.

| ID | Risk | Why accepted | What would remove it |
| --- | --- | --- | --- |
| AR-1 | Single-party Groth16 setup (C-12, TA-1). | Testnet, no real value | Multi-party setup (roadmap "Later", idea 4) |
| AR-2 | Root poster and attester can cause loss of funds (RP-1, RA-1, RA-2). | Testnet trust model chosen at design time | Threshold posters or a light client (idea 6); a non-membership proof for refunds (docs/history/hackathon/plan.md "Refund proof" alternative); in the meantime the detection checks of F-8 |
| AR-3 | `ZKROSS_ETH_ROOT_BLOCK=safe` or a block count trades reorg safety for speed (RP-2). | Off by default, for demos only | Keep `finalized` on the public beta |
| AR-4 | One RPC per chain is trusted by the poster and the attester (RP-3, TA-6). | Operator-run testnet. Since task 2.6 the poster posts a root only when the indexer's outbox, rebuilt from events it reads from another source, gives the same root (F-9): on Stellar that source is the ledger data lake while the indexer reads it, but recent ledgers come from its RPC (`/v1/status` `source: "rpc"`), by default the same Stellar RPC the services use, and then the check compares that RPC with itself; on Sepolia it is the indexer's own `SEPOLIA_RPC_URL`, which is a second source only if the indexer's host sets another provider than the services'. The attester still trusts one RPC per chain for the pending status and the claim | A second RPC per chain for the attester's reads; a light client (idea 6) |
| AR-5 | One GVK private key, shared by the auditor and the attester (GK-1, GK-2, RA-6). | Testnet, single operator | Threshold auditor key and rotation (idea 7); an attester that does not need the GVK |
| AR-6 | One token balance backs both user notes and liquidity: one-way bridge flow can leave a pool unable to pay withdrawals until the operator adds liquidity (P-12). | Nothing is lost; withdrawals wait | Per-direction accounting or rebalancing (ideas 5 and 8) |
| AR-7 | Front-running a relayed transaction (P-14). | Same effect, griefing only | — |
| AR-8 | Tree exhaustion by spam (P-17): about 524,000 insertions per tree. | Fees and proofs make it slow; a testnet reset recovers | A deposit floor or fees on zero-value calls |
| AR-9 | Redeployment (X-4). | Rare, operator-controlled | Runbook rule: before retiring a pool pair, stop `bridge_out` (pause the site), settle every pending message, and never post roots of a retired pool. Task 2.6 follows it if it redeploys |
| AR-10 | Relayer gas draining (RL-4). | Testnet gas is free from faucets | A fee, a proof-of-work or per-user quotas on the public beta |
| AR-11 | Relayer censorship (RL-6). | Single relayer | Several relayers |
| AR-12 | Metadata leaks: amounts and addresses at deposit and withdrawal, timing, IPs at the relayer, the small anonymity set (RL-7, UF-6). | Inherent to the design; documented in the README | Timing and amount mitigations (idea 9) |
| AR-13 | A forged indexer note can show a balance that cannot be spent (IX-2). | No loss of funds | Check each recovered note's leaf against a root the pool knows |
| AR-14 | The note-key message is not bound to an origin (UF-1). | Changing it changes every user's key | A v2 message naming the site's domain, with a migration that moves notes to the new key |
| AR-15 | The site's code and dependencies are trusted (UF-2, TA-8). | Standard for a web app | Subresource integrity, a strict Content-Security-Policy, reproducible builds |
| AR-16 | Notes and claim secrets in plain local storage (UF-3). | They cannot be spent without the key | Encrypt the store with a key derived from the same signature |
| AR-17 | SPP's `mark_spent` (used by `transact` and `bridge_out`) writes the spent nullifier without `extend_persistent`, so it archives after the network's minimum TTL (PR #16 finding 1). | Not exploitable: an archived entry is restored before use, never read as absent (`adv_expired_spent_nullifier_never_reads_as_unspent`); only the restore fee moves to the next spender. The fix is in SPP's code and needs a redeploy (AR-9) | Extend the entry in `mark_spent` at the next redeploy, as for every bridge entry |
| AR-18 | `bridge_out` extends `Pending(C)` by at most a day: a 48-hour message stays live until settlement only because the network's minimum persistent TTL (120 days on mainnet; not queried on testnet) is far longer (PR #16 finding 2). | A message past its TTL is restored and settled, never lost (`adv_pending_message_is_renewed_until_settlement`) | Extend `Pending(C)` to the deadline plus the grace at the next redeploy |
| AR-19 | `bridge_in` puts no upper bound on the claimed deadline: any `deadline_bucket` up to `u64::MAX / 3600` is accepted (PR #16 finding 4). | The circuit binds the deadline into `C`, and only the source pool, which enforces the 2 to 48 hour window, can put `C` in an outbox; the arithmetic does not overflow (`adv_max_deadline_bucket_does_not_overflow`) | A destination-side cap at the next redeploy |
| AR-20 | A withdrawal larger than the Stellar pool's balance fails in the token contract with its error 10 (`BalanceError`), which a client decodes as the pool's own error 10, `WrongExtHash` (PR #16 finding 5). | Diagnostic only: the call is atomic, nothing is half-applied (`adv_withdrawal_above_the_pool_balance_fails_atomically`). SPP code | Check the pool balance in the app and the relayer before submitting, and report the right cause |
| AR-21 | `bridgeOut` on the deployed Ethereum pool does not compare its two input nullifiers itself; it relies on the circuit, as SPP does (PR #15 finding 1). | The circuit refuses equal nullifiers (`bridge_out_rejects_two_identical_input_nullifiers`) | Done in the source (task R.1): `bridgeOut` refuses them with `DuplicateNullifier` (`test_advBridgeOutRefusesEqualNullifiers`); live from the next Ethereum deployment |
| AR-22 | A proof with a point off the curve makes the BN254 precompile fail and burns all the gas forwarded to the verifier (PR #15 finding 2). | The submitter pays and the pool does not change (`InvalidProof`); the relayer simulates first, so it does not pay for such proofs | — |
| AR-23 | Mutants G1 and G2 (each of SPP's two GVK guards removed alone) survive the mutation run (PR #17). | Equivalent mutants: each guard covers the other, so no witness can tell either mutant from the real circuit; both removed together (G1+G2, G1+G2b) are killed. Recorded as `equivalent` in `scripts/circuits/mutations.json` | — |
| AR-24 | The root poster and the refund attester depend on the indexer (`ZKROSS_INDEXER_URL`) since task 2.6 (F-2, F-9): a stopped, stale or lying indexer stops root posting and settlements, or hides a message from the attester. | Liveness only: the attester confirms each message pending on its pool and rebuilds `C` from the decrypted fields before signing, and the poster posts only roots read from the pool; a hidden message is refunded once the indexer lists it | Several indexers; an RPC fallback for the attester within the RPC window |
| AR-25 | The detection checks of F-8 report after the fact: `/v1/status` `remoteRoots.unmatched` for a fabricated root (TA-3) and the settlement audit for a refund of a claimed message (TA-4). Nobody is alerted automatically, and the audit needs the GVK key (AR-5). | Testnet; the operator runs both | Alerting on both checks in the monitoring of task 3.2 |

## 7. Findings for task 2.6

Found while building this model, by reading the code at the baseline. Task
2.6 fixes each one or moves it to [Accepted risks](#6-accepted-risks) with a
reason.

| ID | Finding | Where | Severity | Expected test |
| --- | --- | --- | --- | --- |
| F-1 | The README said the root poster and the refund attester "cannot steal funds". | `README.md`, *Privacy model* | Docs | Fixed in this pull request |
| F-2 | The refund attester reads Stellar events from `deployLedger` through RPC, which no longer serves it (see `docs/indexer.md`), so every round throws and no message is ever finalized or refunded, on either chain. | `services/bridge/src/refund-attester.ts` (`pending`) | High (refunds stuck, not lost) | `lists pending messages from the indexer past the RPC window` |
| F-3 | One failing message aborts the attester's whole round. | `refund-attester.ts` (`round`) | Medium | `one failing message does not stop the others` |
| F-4 | The attester reads claim status at the latest block, not a finalized one. | `refund-attester.ts` (`claimed`) | Medium | `attester checks claims at a finalized block` |
| F-5 | The relayer passes string values of `proof` and `ext_data` to the Stellar CLI as they are. | `services/bridge/src/relayer.ts` (`validate`), `lib/stellar.ts` (`buildInvoke`) | Medium | `refuses a proof or ext data that is not an object` |
| F-6 | With `ZKROSS_RELAYER_TRUST_PROXY=1`, the relayer rate-limits by the client-written first `X-Forwarded-For` address. | `relayer.ts` (`startRelayer`) | Medium | `rate-limits by the last X-Forwarded-For address behind a proxy` |
| F-7 | The attester signs Sepolia transactions with `SEPOLIA_POSTER_KEY`. | `refund-attester.ts` (`round`) | Low | `attester submits with its own Sepolia key` |
| F-8 | Nothing detects a posted root that was never an outbox root of the paired pool, or a refund of a claimed message. These are the only signals that TA-3 or TA-4 failed. | `services/indexer` | High (detection) | `flags a posted remote root that is not an outbox root of the paired pool`, `flags a refund whose claim nullifier is spent on the other chain` (`services/indexer/src/verify.test.ts`), reported in `/v1/status` |
| F-9 | The root poster trusts one RPC per chain for the root it posts. | `services/bridge/src/root-poster.ts` | Medium | `refuses to post a root the indexer has not verified` (or a second RPC) |
| F-11 | The services use the pool admin identity `zkross-deployer` for every Stellar read, so the admin key must sit on the service host; a compromise of that host gives the admin's powers (AC-9, AC-16). | `services/bridge/src/lib/stellar.ts` (`view`) | Medium | `reads go through a read-only identity, not the admin` |
| F-10 | The services' variables (`STELLAR_RELAYER_SECRET`, `SEPOLIA_RELAYER_KEY`, `SEPOLIA_POSTER_KEY`, `ZKROSS_ATTESTER_KEY`, `ZKROSS_GVK_PRIV`, `ZKROSS_RELAYER_*`, `ZKROSS_ETH_ROOT_BLOCK`, `ZKROSS_POST_INTERVAL`, `ZKROSS_ATTEST_INTERVAL`) are not listed in `.env.example`. | `.env.example` | Docs | — (rule in `docs/agents/secrets.md`) |

### Outcomes (task 2.6)

Every finding of this section and of tasks 2.2 to 2.5 is either fixed, with
the test that now checks it, or accepted above. No contract changed, so
nothing was redeployed and `deployments.json` is unchanged.

| Finding | Outcome | Checked by |
| --- | --- | --- |
| F-1 | Fixed in task 2.1; the README glossary's "cannot move funds" for the root poster also corrected | — |
| F-2 | Fixed: the attester lists unsettled bridge outs of both pools from the indexer (`/v1/:chain/bridge-outs`, new `settlement` field), then confirms each is pending on its pool | `lists pending messages from the indexer past the RPC window` (`services/bridge/src/services.test.ts`) |
| F-3 | Fixed: each message is settled in its own `try`; failures are reported and retried next round | `one failing message does not stop the others` |
| F-4 | Fixed: Sepolia claims are read at the `finalized` block, and only once that block is past the deadline (else the message waits) | `attester checks claims at a finalized block` |
| F-5 | Fixed: the relayer refuses a `proof` or ext data that is not a JSON object | `refuses a proof or ext data that is not an object` (`relayer.test.ts`) |
| F-6 | Fixed: behind a proxy the relayer keys its rate limit on the last `X-Forwarded-For` entry, as the indexer does | `rate-limits by the last X-Forwarded-For address behind a proxy` |
| F-7 | Fixed: Sepolia settlements are paid from `SEPOLIA_ATTESTER_KEY` (created by `create-accounts.sh`) | `attester submits with its own Sepolia key` |
| F-8 | Fixed (detection; AR-25): `/v1/status` lists `remoteRoots.unmatched`; `npm run audit-settlements` (GVK holder) flags refunds of claimed messages, and refunds whose ciphertext cannot give a claim nullifier. The second check needs the GVK key, so it lives in `services/bridge`, not in the indexer | `flags a posted remote root that is not an outbox root of the paired pool` (`services/indexer/src/verify.test.ts`), `flags a refund whose claim nullifier is spent on the other chain` (`services.test.ts`) |
| F-9 | Fixed: a root is posted only if the indexer's rebuilt outbox has the same root at the same leaf count and the indexer reports no mismatch for that chain (residual: AR-4) | `refuses to post a root the indexer has not verified` |
| F-10 | Fixed: every service variable is in `.env.example` | — |
| F-11 | Fixed: reads simulate as `zkross-reader` (`ZKROSS_STELLAR_READER_IDENTITY`), an account with no pool role (on a server without `STELLAR_READER_SECRET`, `server-setup.sh` falls back to the root poster's key: simulations only, never the admin); the admin identity is refused | `reads go through a read-only identity, not the admin` |
| 2.2 (PR #16) findings 1, 2, 4, 5 | Accepted: AR-17, AR-18, AR-19, AR-20 | the `adv_*` tests named there |
| 2.2 (PR #16) finding 3, SPP admin functions | Fixed in this document: TA-12 and P-11 name them | `adv_interface_is_the_reviewed_list` |
| 2.3 (PR #15) findings 1, 2 | Accepted: AR-21 (fixed in the source by R.1, live at the next deployment), AR-22 | `test_advBridgeOutRefusesEqualNullifiers`, the P-9 tests |
| 2.4 (PR #17) G1, G2 | Accepted as equivalent mutants: AR-23 | G1+G2 and G1+G2b killed |
| 2.5 (PR #14) | Nothing near a Soroban limit (heaviest call `bridge_out` at about 16.5% of the CPU limit). The wrong script name in the report test (`resource-costs.sh`) is corrected | `docs/security/resource-costs.md` |

## 8. Test plan by task

The tests named in section 5, grouped by the task that writes them. A task is
done when every name below runs in CI and passes, or the threat model records
why one was dropped.

### 2.2 Adversarial Soroban tests (`spp/contracts/pool-gvk/src/test_adversarial.rs`)

| Test | Threat |
| --- | --- |
| `adv_nullifier_spent_by_transact_blocks_bridge_out` | P-1 |
| `adv_nullifier_spent_by_bridge_out_blocks_transact` | P-1 |
| `adv_bridge_out_leaves_equal_nullifiers_to_the_circuit` | P-1 |
| `adv_second_claim_with_new_outputs_is_refused` | P-2 |
| `adv_bridge_out_rejects_an_evicted_root` | P-3 |
| `adv_bridge_in_refuses_a_local_outbox_root` | P-3 |
| `adv_bridge_in_refuses_a_local_note_root` | P-3 |
| `adv_bridge_out_refuses_a_posted_remote_root` | P-3 |
| `adv_claim_one_second_before_the_deadline_succeeds` | P-4, X-3 |
| `adv_claim_at_the_deadline_is_refused` | P-4, X-3 |
| `adv_settle_one_second_before_the_grace_is_refused` | P-4, X-3 |
| `adv_settle_at_the_grace_succeeds` | P-4 |
| `adv_refund_weeks_after_the_deadline_still_works` | P-4, P-16 |
| `adv_refund_then_finalize_is_refused` | P-5 |
| `adv_finalize_then_refund_is_refused` | P-5 |
| `adv_attestation_replayed_on_a_second_pool_is_refused` | P-6 |
| `adv_bridge_out_refuses_r_in_every_field` | P-7 |
| `adv_bridge_in_refuses_r_in_every_field` | P-7 |
| `adv_bridge_out_accepts_r_minus_one_in_every_field` | P-7 |
| `adv_max_deadline_bucket_does_not_overflow` | P-7 |
| `adv_bridge_out_refuses_a_proof_for_another_view_key` | P-8 |
| `adv_bridge_in_refuses_a_proof_for_another_view_key` | P-8 |
| `adv_bridge_out_refuses_points_off_the_curve` | P-9 |
| `adv_bridge_in_refuses_a_transact_proof` | P-9 |
| `adv_bridge_out_refuses_a_bridge_in_proof` | P-9 |
| `adv_bridge_in_refuses_a_real_proof_with_one_signal_changed` | P-9 |
| `adv_bridge_out_requires_the_sender_auth` | P-10 |
| `adv_bridge_in_requires_the_sender_auth` | P-10 |
| `adv_settlement_needs_only_a_valid_attestation` | P-10 |
| `adv_interface_is_the_reviewed_list` | P-10, P-11 |
| `adv_asp_tree_swap_changes_nothing_under_the_open_policy` | P-11, TA-12 |
| `adv_policy_flags_cannot_change_after_construction` | P-11, TA-12 |
| `adv_withdrawal_above_the_pool_balance_fails_atomically` | P-12 |
| `adv_claim_beyond_liquidity_is_withdrawable_after_add_liquidity` | P-12 |
| `adv_bridge_in_proof_replayed_on_another_pool_is_refused` | P-13 |
| `adv_bridge_out_proof_replayed_on_another_pool_is_refused` | P-13 |
| `adv_expired_claim_nullifier_never_reads_as_unclaimed` | P-16 |
| `adv_expired_spent_nullifier_never_reads_as_unspent` | P-16 |
| `adv_pending_message_is_renewed_until_settlement` | P-16 |
| `adv_bridge_out_refuses_an_insertion_into_a_full_outbox` | P-17 |
| `adv_bridge_verifiers_embed_the_committed_keys` | C-11 |

The tests that need a real proof (P-8, P-9, C-11) use proofs of the committed
circuits made with the committed proving keys
(`spp/contracts/pool-gvk/src/test_adversarial_fixtures.rs`, regenerated by
`scripts/security/soroban-proof-fixtures.mjs`) and SPP's pairing check with
the committed verification keys, as
`bridge_calls_fit_soroban_limits_with_a_real_pairing_check` does for a toy
circuit; the others keep the strict mock verifier
(`docs/agents/zk-bridge.md`).

### 2.3 Adversarial Solidity tests (`contracts/ethereum/test/ShieldedPoolAdversarial.t.sol`)

The camel-case twins of every **[S+E]** test above:
`test_advNullifierSpentByTransactBlocksBridgeOut`,
`test_advNullifierSpentByBridgeOutBlocksTransact`,
`test_advSecondClaimWithNewOutputsIsRefused`,
`test_advBridgeInRefusesALocalOutboxRoot`,
`test_advBridgeInRefusesALocalNoteRoot`,
`test_advBridgeOutRefusesAPostedRemoteRoot`,
`test_advClaimOneSecondBeforeTheDeadlineSucceeds`,
`test_advClaimAtTheDeadlineIsRefused`,
`test_advSettleOneSecondBeforeTheGraceIsRefused`,
`test_advSettleAtTheGraceSucceeds`,
`test_advRefundWeeksAfterTheDeadlineStillWorks`,
`test_advRefundThenFinalizeIsRefused`,
`test_advFinalizeThenRefundIsRefused`,
`test_advAttestationReplayedOnASecondPoolIsRefused`,
`test_advBridgeOutRefusesRInEveryField`,
`test_advBridgeInRefusesRInEveryField`,
`test_advBridgeOutAcceptsRMinusOneInEveryField`,
`test_advMaxDeadlineBucketDoesNotOverflow`,
`test_advBridgeOutRefusesAProofForAnotherViewKey`,
`test_advBridgeInRefusesAProofForAnotherViewKey`,
`test_advBridgeOutRefusesPointsOffTheCurve`,
`test_advBridgeInRefusesATransactProof`,
`test_advBridgeOutRefusesABridgeInProof`,
`test_advBridgeInRefusesARealProofWithOneSignalChanged`,
`test_advSettlementNeedsOnlyAValidAttestation`,
`test_advInterfaceIsTheReviewedList`,
`test_advBridgeInProofReplayedOnAnotherPoolIsRefused`,
`test_advBridgeOutProofReplayedOnAnotherPoolIsRefused`,
`test_advBridgeOutRefusesAnInsertionIntoAFullOutbox`.

Apart from the twins: `test_advBridgeOutRefusesEqualNullifiers` stands for
`adv_bridge_out_leaves_equal_nullifiers_to_the_circuit` but no longer behaves
the same. Since R.1 the Ethereum pool refuses two equal input nullifiers
itself with `DuplicateNullifier`, even when the verifier would accept, while
the Stellar pool still leaves them to the circuit (P-1, AR-21).

Ethereum only: `test_advAttestationOfWrongLengthIsRefused`,
`test_advSignatureRecoveringToZeroIsRefused`,
`test_advReentrantTokenCannotWithdrawTwice`,
`test_advVerifierConstantsMatchTheCommittedKeys`.

The P-8 and P-9 tests run the real snarkjs verifiers (behind
`SnarkjsVerifierAdapter`) on real proofs from the committed keys, made for a
pool the test deploys at a fixed address and time:
`contracts/ethereum/test/fixtures/adversarial/`, regenerated by
`node scripts/security/eth-adversarial-fixtures.mjs` (needs `zkross-prover`
and the collected circuits). The others keep the strict mock verifiers.

### 2.4 Circuit mutations (`scripts/circuits/mutations.json`, `spp/circuits/src/test/prove_bridge.rs`)

| ID | Constraint removed | Killing test | Threat |
| --- | --- | --- | --- |
| O28 | `bridged.scale <== scale` in `BridgeOut` (mutant uses scale 1; exploit witness on Stellar) | `bridge_out_value_uses_the_public_scale` | C-4 |
| O29 | `msg.srcChain <== srcChain` in `BridgeOut` | `bridge_out_rejects_a_wrong_source_chain` | C-5 |
| O30 | `msg.assetId <== assetId` in `BridgeOut` | `bridge_out_rejects_a_wrong_asset_id` | C-5 |
| O31 | `msg.deadlineBucket <== deadlineBucket` in `BridgeOut` | `bridge_out_rejects_a_different_deadline` | C-5 |
| O32 | `msg.recipientPk <== recipientPk` in `BridgeOut` | `bridge_out_c_carries_the_encrypted_recipient` | C-8 |
| O33 | `msg.claimSecret <== claimSecret` in `BridgeOut` | `bridge_out_c_carries_the_encrypted_claim_secret` | C-8 |
| O34 | `refund.inputs[1] <== refundPk` | `bridge_out_refund_note_belongs_to_the_encrypted_key` | C-8 |
| O35 | `gvk.outPubkey[nOuts] <== refundPk` | `bridge_out_refund_note_belongs_to_the_encrypted_key` | C-8 |
| O36 | `gvk.D[0] <== D[0]` in `BridgeOut` | `bridge_out_encrypts_to_the_public_view_key` | C-9 |
| O37 | `core.extDataHash <== extDataHash` | `bridge_out_binds_the_ext_data_hash` | C-10 |
| I20 | `bridged.scale <== scale` in `BridgeIn` (mutant uses scale 10; exploit witness on Ethereum) | `bridge_in_value_uses_the_public_scale` | C-4 |
| I21 | `msg.srcChain <== srcChain` in `BridgeIn` | `bridge_in_rejects_a_message_from_another_source_chain` | C-5 |
| I22 | `msg.assetId <== assetId` in `BridgeIn` | `bridge_in_rejects_a_wrong_asset_id` | C-5 |
| I23 | `tree.leaf <== msg.out` | `bridge_in_rejects_a_leaf_that_is_not_c` | C-6 |
| I24 | `claim.inputs[0] <== claimSecret` | `bridge_in_claim_nullifier_uses_the_secret_inside_c` | C-7 |
| I25 | `claim.inputs[1] <== 0` | `bridge_in_claim_nullifier_matches_spec_vector` | C-7 |
| I26 | `gvk.D[0] <== D[0]` in `BridgeIn` | `bridge_in_encrypts_to_the_public_view_key` | C-9 |
| I27 | `signal extDataSquare <== extDataHash * extDataHash` | `bridge_in_binds_the_ext_data_hash` | C-10 |
| G1 | `lowOrderCheck.out === 0` in `globalViewKey.circom` (low-order `D`) | `gvk_rejects_a_low_order_view_key` | C-9 |
| G2 | `sCheck.out === 0` in `globalViewKey.circom` (shared secret at the identity) | `gvk_rejects_a_degenerate_shared_secret` | C-9 |
| G1+G2 | Both GVK guards above | `gvk_rejects_a_low_order_view_key` | C-9 |
| G1+G2b | Both GVK guards above | `gvk_rejects_a_degenerate_shared_secret` | C-9 |
| M1 | `indexBits.in <== pathIndices` in `merkleProof.circom` (path index aliasing) | `bridge_out_rejects_a_path_index_of_two_to_the_20` | C-1 |

Each `<==` mutant becomes `<--` with a wrong value, as the existing entries do,
so the mutant stands for a malicious prover. A mutation is listed only if it
changes the constraint system: rewiring a private input that feeds a single
template (such as the path index of `bridge_in`) cannot be killed. The killing
test builds the exploit witness the mutant allows and must see it refused.
G1 and G2 are equivalent mutants (task 2.4): the two GVK guards cover each
other. A low-order `D` makes `8·D` the identity, which circomlib's
`EscalarMulAny` maps to `S = (0, 1)`, so G2's check still refuses it without
G1's; without G2's, `S = (0, 1)` needs a low-order `D` (refused by G1's) or
`r = 0 mod l`, a Poseidon2 output no prover can choose. `mutate.mjs` reports
them as surviving with this reason and kills G1+G2 and G1+G2b, which remove
both (one run per test). Task 2.4 also runs
`node scripts/circuits/mutate.mjs` in CI and regenerates
`scripts/circuits/mutation-report.md`.

### 2.6 Fixes, with their service and app tests

F-2 to F-11 of [section 7](#7-findings-for-task-26), plus:

- `services/bridge/src/root-poster.test.ts`: `reads the Sepolia root at the
  finalized block by default`, `reads root and leaf count at the same block`,
  `refuses an unknown ZKROSS_ETH_ROOT_BLOCK` (RP-2).
- `apps/frontend/src/pages/admin-page.test.tsx`: `admin view never stores or
  sends the view key` (GK-3).
- Every finding of 2.2 to 2.5 lands as a new row in section 7 with its fix
  commit, or in section 6 with the reason it is accepted.
