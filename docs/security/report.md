# ZKross hardening report

Task 2.7 of [`docs/roadmap.md`](../roadmap.md), the evidence document for milestone M2 (security hardening, deliverable 2 of the Stellar Instawards statement of work). It links the threat model, the tests written against it, the CI runs that executed them, the resource-cost table and the commits that fixed what the tests found. Testnet only (Stellar testnet and Sepolia, test USDC): nothing here is a mainnet security claim.

## Summary

- A [threat model](threat-model.md) lists every actor, asset and trust assumption of the bridge and maps each threat to a test or an accepted risk.
- 75 adversarial tests (41 Soroban, 34 Solidity) and 69 circuit mutations (67 killed, 2 proven equivalent) exercise it, and run in CI.
- A [resource-cost report](resource-costs.md) shows the heaviest Soroban call, `bridge_out`, at 16.5% of the CPU limit; nothing is near a limit.
- Building the model and the tests produced 11 findings (F-1 to F-11), plus review findings on the tests and the cost report. Every one is fixed or accepted in the threat model, with a test or a reason. No contract changed, so nothing was redeployed and `deployments.json` is unchanged.
- Remaining risk is explicit: 25 accepted risks (AR-1 to AR-25) in [threat model section 6](threat-model.md#6-accepted-risks). The largest are the single-party trusted setup (AR-1) and the root poster and refund attester being able to cause loss of funds (AR-2), both testnet trust choices.

## Evidence

| Task | Deliverable | Pull request | CI run |
| --- | --- | --- | --- |
| 2.1 | [Threat model](threat-model.md) | [#13](https://github.com/enzoblain/ZKross/pull/13) | [run 48562502807](https://github.com/enzoblain/ZKross/actions/runs/48562502807) |
| 2.5 | [Soroban resource costs](resource-costs.md), script `scripts/security/resource-costs.mjs` | [#14](https://github.com/enzoblain/ZKross/pull/14) | [run 48561148246](https://github.com/enzoblain/ZKross/actions/runs/48561148246) |
| 2.3 | Adversarial Solidity tests, `contracts/ethereum/test/ShieldedPoolAdversarial.t.sol` | [#15](https://github.com/enzoblain/ZKross/pull/15) | [run 48571365910](https://github.com/enzoblain/ZKross/actions/runs/48571365910) |
| 2.2 | Adversarial Soroban tests, `spp/contracts/pool-gvk/src/test_adversarial.rs` | [#16](https://github.com/enzoblain/ZKross/pull/16) | [run 48572661092](https://github.com/enzoblain/ZKross/actions/runs/48572661092) |
| 2.4 | Circuit mutations, [`scripts/circuits/mutation-report.md`](../../scripts/circuits/mutation-report.md) | [#17](https://github.com/enzoblain/ZKross/pull/17) | [run 48575143004](https://github.com/enzoblain/ZKross/actions/runs/48575143004) |
| 2.6 | Fixes and outcomes of every finding | [#18](https://github.com/enzoblain/ZKross/pull/18) | [run 48649783026](https://github.com/enzoblain/ZKross/actions/runs/48649783026) |

Each run is the `ci` workflow on the pull request's last commit: all required jobs passed (jobs the change did not touch were skipped by the `changes` filter, which the final `Check every job passed or was skipped` job accepts). The same `ci` workflow, with its Ethereum, Stellar, bridge, indexer and circuit-mutation jobs, runs on every later pull request, so the tests stay enforced.

## What was tested

| Layer | Tests | What they check | Command |
| --- | --- | --- | --- |
| Soroban pool | 41 `adv_*` tests | Double claim, replayed nullifier, wrong root, early and expired refund, liquidity exhaustion, malformed proofs, authorization, field-size inputs, GVK mismatch | `npm run test:stellar` |
| Ethereum pool | 34 tests | The same adversarial cases on `ShieldedPool.sol`, with fixtures from `scripts/security/` | `npm run test:ethereum` |
| Circuits | 69 mutants over 48 tests | Removing any one constraint of `bridge_out`, `bridge_in` or the SPP templates they use makes a test fail; 67 killed, 2 equivalent (below) | `node scripts/circuits/mutate.mjs` |
| Services | `services/bridge`: 12 tests; `services/indexer`: 91 tests | The fixes below (task 2.6) | `npm test` in each |

The threat model's [section 8](threat-model.md#8-test-plan-by-task) names each test and the threat it covers.

**Equivalent mutants.** Mutants G1 and G2 (each of SPP's two GVK guards removed alone) survive because each guard covers the other; no witness separates either mutant from the real circuit. Removing both together is killed (G1+G2, G1+G2b). Recorded as accepted risk AR-23.

## Resource costs

From [`resource-costs.md`](resource-costs.md), simulated by the Soroban host against the testnet per-transaction limits (400 M CPU instructions, 40 MiB memory). Regenerate with `node scripts/security/resource-costs.mjs`.

| Entrypoint | CPU instructions | % of limit | Memory (bytes) | % of limit |
| --- | ---: | ---: | ---: | ---: |
| `init_bridge` | 385,399 | 0.1% | 102,433 | 0.2% |
| `post_remote_root` | 130,731 | 0.0% | 30,415 | 0.1% |
| `add_liquidity` | 277,918 | 0.1% | 53,057 | 0.1% |
| `finalize` | 2,493,179 | 0.6% | 28,798 | 0.1% |
| `refund` | 10,613,818 | 2.7% | 473,189 | 1.1% |
| `transact` | 44,305,332 | 11.1% | 924,101 | 2.2% |
| `bridge_out` | 65,946,365 | 16.5% | 1,868,109 | 4.5% |
| `bridge_in` | 41,848,386 | 10.5% | 892,698 | 2.1% |

The contract is 63,905 bytes (48.8% of the 131,072-byte limit). The figures are a lower bound: the host runs the contract natively, so Wasm overhead is not included. Result of review: nothing is near a Soroban limit, so no change was needed.

## Findings and fixes

All fixes are in pull request [#18](https://github.com/enzoblain/ZKross/pull/18), squash-merged into `feature/hardening` as [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) (seven commits before the squash, listed in the pull request). The full table with the severity of each finding is in [threat model section 7](threat-model.md#7-findings-for-task-26); section 7 records the outcome of each.

| Finding | Severity | Outcome | Commit |
| --- | --- | --- | --- |
| F-1 README said the poster and attester "cannot steal funds" | Docs | Fixed (in #13); the glossary had the same error, fixed in #18 | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-2 attester read Stellar events from the deploy ledger, which RPC no longer serves, so refunds never ran | High | Fixed: lists unsettled messages from the indexer and confirms each on its pool | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-3 one failing message aborted the round | Medium | Fixed: per-message handling, failures retried | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-4 claims read at the latest block | Medium | Fixed: read at the `finalized` block, after the deadline | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-5 string proof and ext data passed to the Stellar CLI | Medium | Fixed: relayer requires JSON objects | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-6 rate limit on the client-written `X-Forwarded-For` entry | Medium | Fixed: uses the proxy's (last) entry | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-7 attester paid with the poster's key | Low | Fixed: own `SEPOLIA_ATTESTER_KEY` | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-8 no detection of a fabricated root or of a refund of a claimed message | High (detection) | Fixed: `/v1/status` `remoteRoots.unmatched`, and `npm run audit-settlements` for the GVK holder | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-9 poster trusted one RPC for the root it posts | Medium | Fixed: posts only a root the indexer rebuilt identically | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-10 service variables missing from `.env.example` | Docs | Fixed | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| F-11 reads simulated as the pool admin | Medium | Fixed: role-less `zkross-reader` identity | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| PR #16 review findings 1, 2, 4, 5 (Soroban nullifier TTL, pending TTL, deadline bound, token error decoding) | Low | Accepted: AR-17 to AR-20, each pinned by an `adv_*` test | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| PR #15 review findings (equal nullifiers left to the circuit, off-curve proofs burn verifier gas) | Low | Accepted: AR-21, AR-22 | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| PR #16 finding 3 (SPP admin functions not named) | Docs | Fixed: named in TA-12 and P-11 | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |
| PR #14 review nit (wrong script name in comments) | Nit | Fixed | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) |

Each fixed finding has a named test in `services/bridge/src/` or `services/indexer/src/` (listed in [threat model section 8](threat-model.md#8-test-plan-by-task), *2.6 Fixes*). The fixes were checked offline only; the services have not been run against testnet since.

## Residual risk

- **Accepted risks.** AR-1 to AR-25 in [threat model section 6](threat-model.md#6-accepted-risks), each with the reason it is accepted and what would remove it. Two were added by the fixes: AR-24 (the poster and attester now depend on the indexer; liveness only, every action is confirmed against the pool) and AR-25 (the F-8 detections report after the fact; alerting belongs to task 3.2).
- **Not covered.** Bugs in Soroban, the EVM, BN254 precompiles, Circom or snarkjs themselves; wallet software; denial of service on the chains (the model's out-of-scope list). The resource figures are a native-host lower bound. No external audit was done.
- **Operator steps before the next run of the services** (from #18): rerun `bash scripts/testnet/create-accounts.sh` (creates `zkross-reader` and `SEPOLIA_ATTESTER_KEY`), fund the new Sepolia attester address with Sepolia ETH, and set `ZKROSS_INDEXER_URL` on the host running the root poster and the attester. Without a reachable indexer, no root is posted and nothing is settled (fail closed).
- **Mainnet.** None of the accepted risks is acceptable on mainnet.

## Reproduce

```bash
npm run test:stellar
npm run test:ethereum
node scripts/circuits/mutate.mjs
node scripts/security/resource-costs.mjs
npm test --prefix services/bridge
npm run test:indexer
```
