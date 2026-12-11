# ZK bridge rules

Read when your task touches circuits, contracts on either chain, the prover, the services, encodings or deployments. The original design is in [`docs/history/hackathon/plan.md`](../history/hackathon/plan.md); exact formats and test vectors are in [`docs/spec.md`](../spec.md), the source of truth.

## What is reused and what is ours

| Part | Reused from SPP | Ours |
| --- | --- | --- |
| Pool circuit | `policy_tx_2_2_gvk_T` (2-in-2-out, hidden amounts, traceable Global View Key) | — |
| Bridge circuits | Transaction core, Merkle proof, Global View Key encryption, Poseidon2 | `spp/circuits/src/bridge_out.circom`, `bridge_in.circom`, `zkross/` |
| Stellar contracts | `pool-gvk`, `pool-core`, `circom-groth16-verifier` | `spp/contracts/pool-gvk/src/pool_gvk/bridge.rs`: bridge functions, outbox tree, refunds, liquidity |
| Ethereum contracts | — | `contracts/ethereum`: `ShieldedPool.sol`, port of `pool-gvk` plus the bridge, Poseidon2, Merkle tree, snarkjs verifiers |
| Prover | SPP's Rust SDK and prover | `prover/` (`zkross-prover`, compiled to WebAssembly for the browser) |
| Services | — | `services/bridge`: relayer, root poster, refund attester |

**Noir is not used.** Any mention of Noir, UltraHonk, `nargo` or `bb` comes from an abandoned plan.

## Decisions that do not change without the user

- SPP is pinned to the commit in `docs/versions.md`, vendored under `spp/` (git subtree). Never update it mid-project; list every change to it in `docs/versions.md`. Keep SPP's LICENSE and NOTICE.
- Circom + Groth16 on BN254, the same circuits and keys on both chains. Keys come from a single-party setup on testnet.
- Open pool policy (no ASP lists) with a **traceable** Global View Key.
- SPP's Poseidon2 everywhere, in SPP's style: domain tag last, longer inputs by chaining 3-input Poseidon2, new tags from `0x07`. The Solidity Poseidon2 matches SPP's test vectors.
- The circuit's `nonce` input is the external-data hash, with no used-nonce set.
- Bridge message `C`, claim nullifier, refund note, deadline bucket, encodings and decimal conversion: exactly as in `docs/spec.md`. The claim nullifier is never a hash of `C`.
- Liquidity is an unowned balance inside each pool, seeded and rebalanced by the operator.
- Accepted testnet trust: operator-run root poster and refund attester (both trusted with funds: a fake root or a false "not claimed" attestation loses funds), a single relayer, a single admin key, a single Global View Key, a single-party trusted setup. The full list of trust assumptions and accepted risks is in [`docs/security/threat-model.md`](../security/threat-model.md).

## Gotchas

- **Every contract function checks that the Global View Key public input equals the pool's stored admin key.** The contract supplies it from storage, never from the caller.
- **Reject public inputs ≥ the BN254 scalar field size r** on both chains: accepting them allows double spends.
- **Verification keys are set once at construction** and are never replaceable.
- **Stellar storage expires**: call SPP's `extend_persistent` on every new persistent entry.
- **Stellar RPC keeps events for about 7 days**: anything that needs history (recovery, admin view) needs the indexer or a backfill path.
- **Simulate every Soroban call** and check CPU, memory and size limits; Groth16 verification uses one `g1_msm` to fit the instruction budget.
- **Field encodings** (addresses, chain IDs, deadline buckets, external-data hash, decimals) are identical on both chains and written in `docs/spec.md`. A mismatch is the most likely cross-chain bug: add a shared test vector for every new encoding.
- **Contract tests** use the strict mock verifier: it accepts only a (proof, public inputs) pair the test registered.

## Token: Circle's testnet USDC

| Chain | Asset | Decimals |
| --- | --- | --- |
| Ethereum Sepolia | ERC-20 `0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238` | 6 |
| Stellar testnet | `USDC` issued by `GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5`, through its Stellar Asset Contract (`deployments.json`) | 7 |

- Bridge messages carry 6-decimal amounts; a leftover seventh digit stays in the change note, never rounded away.
- Every Stellar account that receives USDC needs a trustline; scripts create them.
- Circle's faucet gives 20 USDC every 2 hours per address and chain: keep liquidity and demo amounts in single digits.
- **Testnet only.** Never mainnet configuration or real-fund keys. `MockUSDC` is for local tests and is never deployed.

## Tooling

Toolchain versions are pinned in `docs/versions.md`. Builds run on macOS or Linux (WSL2 on Windows). Commands that need `sudo` go to the user. Contract addresses live in `deployments.json`; SPP encoding notes in `docs/spp-encoding-notes.md`.
