# Roadmap

The task breakdown of ZKross for the Stellar Instawards sprint (December 1 to 30, 2026). Every agent picks a task here, works only on it in a session of its own, and updates its status in its own pull request.

Last updated: 2026-12-27.

The sprint ends 2026-12-30. Deliverable 3 is optional in the statement of work: cut it before cutting M1 or M2.

States: ⬜ to do, 🔄 in progress, ✅ done, ✂️ cut.

## Milestones
| # | Milestone | Feature branch | Done when | Status |
|---|-----------|----------------|-----------|--------|
| M0 | Repository set up for agents | — | `chore/repo-setup` merged, `ci` required on `main` | ✅ |
| M1 | Persistent indexer and full-history recovery (Deliverable 1) | `feature/indexer` | The app recovers a private balance and the Admin view shows transfers older than 7 days, from the indexer; its public API URL, required by the statement of work, came with M3 | ✅ Demo video pending |
| M2 | Security hardening (Deliverable 2) | `feature/hardening` | Threat model, adversarial and mutation tests in CI, resource-cost table and fixes merged; hardening report in `docs/security/` | ✅ |
| M3 | Public testnet beta (Deliverable 3a) | `feature/public-beta` | Public beta URL live with monitoring; two-way transfers made on it, hashes recorded | 🔄 |
| M4 | "Groth16 on Soroban" reference (Deliverable 3b) | `feature/groth16-reference` | Standalone example and tutorial pass their own CI and are published | ✅ |
| M5 | Completion report | `feature/sprint-report` | `docs/reports/instawards-2026-12.md` links every piece of evidence of the statement of work | ✅ On `main`, refreshed 2026-12-27; final refresh when 3.5 and the recovery video land |

## M0 — Repository setup
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 0.1 | Agent rules, hooks, CI with secret scan, roadmap | repo | — | `chore/repo-setup` | `CLAUDE.md`, `docs/agents/`, `.githooks/`, `.github/workflows/ci.yml`, `.gitleaks.toml`, `.gitleaksignore`, `docs/roadmap.md` | PR merged with `ci` green (#1) | ✅ |
| 0.2 | Align the repository with the owner's project conventions: hackathon files moved to `docs/`, dead scaffolds removed, README, `CLAUDE.md`, `.editorconfig`, `scripts/ci.sh` | repo | 0.1 | `chore/repo-project-setup` | `README.md`, `CLAUDE.md`, `docs/`, `scripts/ci.sh`, `.editorconfig`, `package.json` | PR merged with `ci` green | ✅ |

## M1 — Persistent indexer (`feature/indexer`)

Feature branch: `feature/indexer`
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 1.1 | Indexer design: storage schema, API shape, hosting (hard) | docs | 0.1 | `docs/indexer-design` | `docs/indexer.md` | Doc lists every event kind of both pools, the tables, the HTTP routes and how the app falls back to RPC; it also says where the indexer runs (the user's machine for now, as a long-running local process started by a documented command), how it stays portable to the VM later, and how a public URL could be exposed if needed (a tunnel, set up only with the user's go-ahead) | ✅ |
| 1.2 | Stellar ingestion: pool events from the deploy ledger (public ledger data lake past the RPC window, then RPC), cursor pagination, retries, restart from the last cursor (the root check moved to 1.4) | services | 1.1 | `feat/indexer-stellar` | `services/indexer/` | Test on recorded RPC pages (short pages, retries) passes; a run against testnet stores every event since deployment | ✅ |
| 1.3 | Sepolia ingestion: pool logs from the deploy block, reorg handling above `finalized`, backfill (`docs/indexer.md`) | services | 1.1 | `feat/indexer-sepolia` | `services/indexer/` | Test on recorded logs passes; a run against Sepolia stores every event since deployment | ✅ |
| 1.4 | Outbox trees and HTTP API: events, Merkle paths, encrypted notes (hard) | services | 1.2, 1.3 | `feat/indexer-api` | `services/indexer/` | Merkle paths from the API match the on-chain roots in a test; the root check of `docs/indexer.md` (Ingestion rule 5) runs after each catch-up on both chains and fills `cursors.verified`, `verified_at` and `/v1/status`; `GET` routes documented in `docs/indexer.md` | ✅ |
| 1.5 | "Recover from chain" reads the indexer, RPC fallback | apps | 1.4 | `feat/indexer-recovery` | `apps/frontend/src/` | Vitest covers indexer and fallback paths; the indexer's history is checked against the chains on testnet | ✅ |
| 1.6 | Admin view reads the indexer for both chains | apps | 1.4 | `feat/indexer-admin` | `apps/frontend/src/` | Admin view lists transfers older than 7 days, with their bridge links |✅ |
| 1.7 | Indexer running on the user's machine with the app pointed at it | services | 1.4 | `feat/indexer-deploy` | `scripts/`, `services/indexer/`, `docs/indexer.md` | One documented command starts the indexer locally, it resumes after a restart, and the app's recovery and Admin view read from it; with the user: clear site data, Recover from chain with a wallet signature, full balance restored | ✅ |

## M2 — Security hardening (`feature/hardening`)

Feature branch: `feature/hardening`
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 2.1 | Threat model: relayer, root poster, refund attester, auditor key, user flows (hard) | docs | 0.1 | `docs/hardening-threat-model` | `docs/security/threat-model.md` | Every actor, asset and trust assumption listed, each threat mapped to a test or an accepted risk; section 8 names the tests of 2.2 to 2.4 and section 7 the findings for 2.6 | ✅ |
| 2.2 | Adversarial Soroban tests: double claim, replayed nullifier, wrong root, early and expired refund, liquidity exhaustion, malformed proofs, auth, field-size inputs, GVK mismatch (hard) | spp | 2.1 | `test/hardening-soroban` | `spp/contracts/pool-gvk/src/` | `npm run test:stellar` runs the new cases in CI | ✅ |
| 2.3 | Same adversarial cases on `ShieldedPool.sol` (hard) | contracts | 2.1 | `test/hardening-ethereum` | `contracts/ethereum/test/`, `scripts/security/` | `npm run test:ethereum` runs the new cases in CI | ✅ |
| 2.4 | Extended mutation tests for `bridge_out` and `bridge_in` (hard) | scripts | 2.1 | `test/hardening-circuits` | `scripts/circuits/`, `spp/circuits/` | `mutate.mjs` kills every listed mutation; report updated; runs in CI | ✅ |
| 2.5 | Soroban resource-cost report per entrypoint | spp | 0.1 | `docs/hardening-resource-costs` | `scripts/`, `docs/security/resource-costs.md` | Table of CPU, memory and size per entrypoint from simulation, with the script that produced it | ✅ |
| 2.6 | Fix every issue found by 2.2 to 2.5 (hard) | spp | 2.2, 2.3, 2.4, 2.5 | `fix/hardening-findings` | as found | Every finding fixed or accepted in the threat model; contracts redeployed if needed and `deployments.json` updated | ✅ |
| 2.7 | Hardening report | docs | 2.6 | `docs/hardening-report` | `docs/security/report.md` | Report links threat model, tests, CI run, cost table and fix commits | ✅ |

## M3 — Public testnet beta (`feature/public-beta`)

Feature branch: `feature/public-beta`
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 3.1 | Site on Cloudflare Pages and services on the VM from `main`, with the indexer's public API URL | repo | 1.7 | `ci/public-beta-deploy` | `.github/workflows/`, `scripts/deploy/`, `docs/deployment.md` | Push to `main` deploys both; beta URL in the README | ✅ Workflows skip without credentials, pass `VITE_INDEXER_URL`, restart the indexer once on the VM (`ZKROSS_SETUP_INDEXER=1`); site live at zkross.pages.dev; services and indexer live on a new VM since 2026-12-23, `VITE_INDEXER_URL` set to its public URL |
| 3.2 | Monitoring and uptime checks for relayer, root poster, refund attester, indexer | services | 3.1 | `feat/public-beta-monitoring` | `services/`, `docs/operations.md` | A health route per service and an uptime check alerting the operator | ✅ |
| 3.3 | User guide | docs | 3.1 | `docs/public-beta-guide` | `docs/user-guide.md` | Guide covers wallets, faucet, trustline, bridge, recovery, with screenshots | ✅ |
| 3.4 | Two-way transfers on the beta, hashes recorded | scripts | 3.2 | `test/public-beta-e2e` | `scripts/e2e/`, `docs/reports/` | Stellar → Sepolia and back done on the beta; transaction hashes listed (M3 merged without it at the owner's request (2026-12-11) while the VM was down; unblocked since the services came back on 2026-12-23) | ✅ Done 2026-12-27, 5 USDC out and 4 USDC back, hashes in the report |
| 3.5 | Demo video (recorded by the user) | docs | 3.4 | — | — | Video link in the README (M3 merged without it at the owner's request (2026-12-11) while the VM was down; unblocked since the services came back on 2026-12-23) | ⬜ |

## M4 — "Groth16 on Soroban" reference (`feature/groth16-reference`)

Feature branch: `feature/groth16-reference`
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 4.1 | Minimal example: Circom circuit → browser Groth16 proof → Soroban verifier (`g1_msm`) → Freighter signing → Stellar CLI deploy (hard) | examples | 2.5 | `feat/groth16-reference-example` | `examples/groth16-soroban/` | `examples/groth16-soroban` builds, proves and verifies on testnet from its README | ✅ |
| 4.2 | Tutorial: byte orders, public-input encoding, resource costs | examples | 4.1 | `docs/groth16-reference-tutorial` | `examples/groth16-soroban/README.md` | A reader can follow it from a clean machine | ✅ |
| 4.3 | Publish as its own repository (with the user's go-ahead) | examples | 4.2 | `docs/groth16-publish` | `README.md`, `examples/groth16-soroban/README.md`; [enzoblain/Groth16-Soroban](https://github.com/enzoblain/Groth16-Soroban) | Public repository linked from the README | ✅ |

## M5 — Completion report (`feature/sprint-report`)

Feature branch: `feature/sprint-report`
| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| 5.1 | Completion report with every evidence link of the statement of work | docs | M1, M2 | `docs/sprint-report` | `docs/reports/instawards-2026-12.md` | Each deliverable has its links (PRs, CI runs, URLs, hashes, video) | ✅ Hashes (3.4) added; demo video (3.5) and the recovery and Admin view video of Deliverable 1 pending, to add in the final refresh |

## Cleanup

The project outlived the hackathon: each part of the repository is brought to the standard of a long-lived codebase, one pull request per component, straight to `main`.

| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| C.2 | Code-quality pass on the bridge services and the indexer: comments, dead code, duplicated logic, tests, a typecheck for `services/bridge` | services | — | `refactor/cleanup-services` | `services/bridge/`, `services/indexer/` | Both services typecheck and pass their tests; no behavior change | ✅ |
| C.3 | Code-quality pass on the web app: comments, dead code, duplicated logic, stale copy, tests, README | apps | — | `refactor/cleanup-frontend` | `apps/frontend/` | Lint, typecheck, tests and build pass; no behavior change beyond the fixes listed in the PR | ✅ |
| C.4 | Code-quality pass on the prover: modules, docs, dead code (the unused non-GVK `build_private_transact`, an unused cargo patch), tests against docs/spec.md's vectors | prover | — | `refactor/cleanup-prover` | `prover/` | fmt, clippy and tests pass; the browser prover builds; CLI outputs and public signals unchanged | ✅ |
| C.5 | Code-quality pass on the Ethereum contracts: NatSpec, template leftovers, formatting and lint config, test gaps, README; contract changes listed for the next redeploy, not made | contracts | — | `refactor/cleanup-ethereum` | `contracts/ethereum/` | `forge fmt --check` and `forge test` pass; deployed bytecode unchanged apart from the metadata hash | ✅ |
| C.6 | Code-quality pass on ZKross's parts of the SPP subtree (bridge circuits, `pool-gvk` bridge module and its tests): comments, rustdoc, formatting, clippy in tests, event tests; deployed logic untouched | spp | — | `refactor/cleanup-spp` | `spp/circuits/src/zkross/`, `spp/circuits/src/test/prove_bridge.rs`, `spp/contracts/pool-gvk/src/` | `npm run test:stellar` and the circuit mutations pass; the `pool_gvk` Wasm is byte-identical and the circuits unchanged | ✅ |
| C.7 | Code-quality pass on the scripts: usage lines and comments, WSL-mirror and one-off leftovers removed, quoting and a bash 3.2 fix in the Stellar deploy | scripts | — | `refactor/cleanup-scripts` | `scripts/` | Every shell script passes `bash -n` (bash 3.2 and 5); the mutation check, the local Ethereum flow and the verifier fixture check pass; deploy behavior unchanged apart from the fixes listed in the PR | ✅ |
| C.8 | Code-quality pass on the Groth16-on-Soroban example: comments, docstrings, tests (failed `record`, `verification_key`, encoder edge cases), ESLint, tutorial fixes; same changes in the published repo | examples | — | `refactor/cleanup-examples` | `examples/groth16-soroban/` | `npm run test:groth16-example`, lint, fmt, clippy and the WASM build pass; both copies match | ✅ |

## Redeploy changes

Contract changes that alter the deployed bytecode or Wasm, made now and shipped together in one redeploy the owner approves. They take effect only at that deployment: the contracts in `deployments.json` keep their current behavior until then.

| # | Task | Component | Depends on | Branch | Files | Done when | Status |
|---|------|-----------|------------|--------|-------|-----------|--------|
| R.1 | The eight Ethereum pool changes proposed in PR #37: zero-address checks, events before token calls, `_settle` as `view`, `ZeroRoot`, admin-rotatable root poster and attester, explicit equal-nullifier check in `bridgeOut`, one GVK-mode getter, one `extAmount` range check | contracts | C.5 | `feat/redeploy-ethereum` | `contracts/ethereum/`, `apps/frontend/src/lib/abi/`, `services/indexer/src/ethereum/`, docs | `forge fmt --check`, `npm run test:ethereum` and the service and frontend tests pass; `forge build` without the warnings named in #37; nothing deployed | ✅ |
| R.2 | Soroban bridge module: clippy-clean contract code, rustdoc on the exported getters, proof, ext-data and pending-message fields and the six bridge events, `PendingMessage::status` as the `BridgeStatus` contract enum (same `u32` values, so clients read it unchanged); CI runs `cargo fmt --check` and `cargo clippy` on `pool-gvk` and `circuits` | spp | C.6 | `feat/redeploy-soroban` | `spp/contracts/pool-gvk/src/`, `spp/circuits/src/test/mod.rs`, `.github/workflows/ci.yml`, `scripts/ci.sh`, `docs/spec.md`, client comments in `services/bridge/` and `apps/frontend/` | `npm run test:stellar`, the circuit mutations, the spp fmt/clippy check, the bridge service, indexer and frontend tests pass; nothing deployed | ✅ |

## Later
- Threshold auditor key and key rotation (idea 7).
- Multi-party trusted setup (idea 4).
- Trust-minimised root posting: threshold signers or light client (idea 6).
- Permissionless liquidity with LP shares and fees (idea 5).
- Liquidity rebalancing through CCTP (idea 8).
- Timing and amount leak mitigation in the app (idea 9).
- Third-party security audit, then an SCF Build Award application (idea 10).
