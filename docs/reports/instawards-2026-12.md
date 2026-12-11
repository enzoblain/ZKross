# Stellar Instawards completion report, December 2026

Task 5.1 of [`docs/roadmap.md`](../roadmap.md): the evidence document for the Stellar Instawards sprint (December 1 to 30, 2026). It links, for each deliverable of the statement of work, the pull requests, CI runs, commits and URLs that prove it, and lists what is still **pending** and what each pending item needs. Nothing here is estimated or invented: an item without evidence is marked pending. **Testnet only** (Stellar testnet and Sepolia, test USDC).

Last updated: 2026-12-11.

## Summary

| # | Deliverable | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Persistent event indexer and full-history recovery (M1) | Done, on `main` | [Deliverable 1](#deliverable-1--persistent-indexer-m1) |
| 2 | Security hardening (M2) | Done, on `main` | [Deliverable 2](#deliverable-2--security-hardening-m2) |
| 3a | Public testnet beta (M3) | Partly done: code merged in `feature/public-beta`, not yet live end to end | [Deliverable 3a](#deliverable-3a--public-testnet-beta-m3-optional) |
| 3b | "Groth16 on Soroban" reference (M4) | Done in this repository; publishing as its own repository pending | [Deliverable 3b](#deliverable-3b--groth16-on-soroban-reference-m4-optional) |

Deliverable 3 is optional in the statement of work.

Every link of the form `runs/<id>` is the `ci` workflow on the pull request's last commit; jobs the change did not touch are skipped by the `changes` filter, which the final `Check every job passed or was skipped` job accepts. Repository: <https://github.com/enzoblain/ZKross>.

## Deliverable 1 — Persistent indexer (M1)

Goal: the app recovers a private balance and the Admin view shows transfers older than Stellar RPC's 7-day window, from a persistent indexer (`services/indexer/`, SQLite). Design: [`docs/indexer.md`](../indexer.md).

| Task | What | Pull request | Merge commit | CI run |
| --- | --- | --- | --- | --- |
| 1.1 | Indexer design: tables, HTTP routes, RPC fallback, hosting | [#4](https://github.com/enzoblain/ZKross/pull/4) | `3c6b514` | [48309671106](https://github.com/enzoblain/ZKross/actions/runs/48309671106) |
| 1.2 | Stellar ingestion from the deploy ledger (data lake, then RPC), cursor, retries, resume | [#5](https://github.com/enzoblain/ZKross/pull/5) | `f770030` | [48316850345](https://github.com/enzoblain/ZKross/actions/runs/48316850345) |
| 1.3 | Sepolia ingestion with reorg handling | [#6](https://github.com/enzoblain/ZKross/pull/6) | `7907468` | [48407668078](https://github.com/enzoblain/ZKross/actions/runs/48407668078) |
| 1.4 | Verified outbox trees, Merkle paths and read-only HTTP API | [#7](https://github.com/enzoblain/ZKross/pull/7) | `947e88d` | [48533931798](https://github.com/enzoblain/ZKross/actions/runs/48533931798) |
| 1.5 | "Recover from chain" reads the indexer, RPC fallback | [#8](https://github.com/enzoblain/ZKross/pull/8) | `7570bbb` | [48537111587](https://github.com/enzoblain/ZKross/actions/runs/48537111587) |
| 1.7 | Indexer as a launchd agent on the user's machine | [#9](https://github.com/enzoblain/ZKross/pull/9) | `9105852` | [48545355742](https://github.com/enzoblain/ZKross/actions/runs/48545355742) |
| 1.6 | Admin view reads the indexer for both chains | [#10](https://github.com/enzoblain/ZKross/pull/10) | `057bd85` | [48544646041](https://github.com/enzoblain/ZKross/actions/runs/48544646041) (an earlier run, 48543947720, failed and was fixed on the same branch) |
| 1.7 | Milestone M1 closed in the roadmap | [#11](https://github.com/enzoblain/ZKross/pull/11) | `9c2a183` | [48557061553](https://github.com/enzoblain/ZKross/actions/runs/48557061553) |
| M1 | Feature `feature/indexer` → `main`, one squash | [#12](https://github.com/enzoblain/ZKross/pull/12) | [`9b33d14`](https://github.com/enzoblain/ZKross/commit/9b33d14) | [48557463793](https://github.com/enzoblain/ZKross/actions/runs/48557463793) (PR), [48559032127](https://github.com/enzoblain/ZKross/actions/runs/48559032127) (push to `main`) |

Roadmap row 1.7 (done 2026-12-10, recorded in #11 and #12):

- The indexer runs as a launchd agent (`scripts/indexer/launchd.sh install`); both chains reported verified with lag 0.
- A restart (`launchctl kickstart`) resumed from the stored cursor without re-ingesting (178 Stellar events and 234 Sepolia events kept).
- The Admin view showed "Stellar: indexer, up to ledger 6176994 · Ethereum: indexer, up to block 12309175" and 123 transactions.
- After clearing site data, the user ran "Recover from chain" with a wallet signature in their own browser and the full balance was restored.
- Tests: `npm run test:indexer` (91 tests, per the [hardening report](../security/report.md)), including Merkle paths checked against on-chain roots.

Where it runs: on the user's machine for now (decision recorded in [#3](https://github.com/enzoblain/ZKross/pull/3)); the app falls back to public RPC when the indexer is unreachable. A public API URL for it belongs to M3 (see below).

## Deliverable 2 — Security hardening (M2)

Full evidence document: [`docs/security/report.md`](../security/report.md) (also [`threat-model.md`](../security/threat-model.md) and [`resource-costs.md`](../security/resource-costs.md)).

| Task | What | Pull request | Merge commit | CI run |
| --- | --- | --- | --- | --- |
| 2.1 | Threat model | [#13](https://github.com/enzoblain/ZKross/pull/13) | `eb46023` | [48562502807](https://github.com/enzoblain/ZKross/actions/runs/48562502807) |
| 2.5 | Soroban resource-cost report per entrypoint | [#14](https://github.com/enzoblain/ZKross/pull/14) | `e98948e` | [48561148246](https://github.com/enzoblain/ZKross/actions/runs/48561148246) |
| 2.3 | Adversarial `ShieldedPool.sol` tests (34) | [#15](https://github.com/enzoblain/ZKross/pull/15) | `da66cc5` | [48571365910](https://github.com/enzoblain/ZKross/actions/runs/48571365910) |
| 2.2 | Adversarial Soroban tests (41) | [#16](https://github.com/enzoblain/ZKross/pull/16) | `bd568e5` | [48572661092](https://github.com/enzoblain/ZKross/actions/runs/48572661092) |
| 2.4 | Circuit mutations (69 mutants, 67 killed, 2 proven equivalent) | [#17](https://github.com/enzoblain/ZKross/pull/17) | `6869678` | [48575143004](https://github.com/enzoblain/ZKross/actions/runs/48575143004) |
| 2.6 | Fixes for findings F-1 to F-11 and review findings | [#18](https://github.com/enzoblain/ZKross/pull/18) | [`0069b59`](https://github.com/enzoblain/ZKross/commit/0069b59e7a376eeba280e1fa45fd25286675ceb7) | [48649783026](https://github.com/enzoblain/ZKross/actions/runs/48649783026) |
| 2.7 | Hardening report | [#20](https://github.com/enzoblain/ZKross/pull/20) | `2eb2abb` | [48651455873](https://github.com/enzoblain/ZKross/actions/runs/48651455873) |
| M2 | Feature `feature/hardening` → `main`, one squash | [#23](https://github.com/enzoblain/ZKross/pull/23) | [`7e7b238`](https://github.com/enzoblain/ZKross/commit/7e7b238) | [48653074764](https://github.com/enzoblain/ZKross/actions/runs/48653074764) (PR), [48657923011](https://github.com/enzoblain/ZKross/actions/runs/48657923011) (push to `main`) |

Results (from the hardening report):

- 75 adversarial tests (41 Soroban, 34 Solidity) and 69 circuit mutations run in the `ci` workflow of every pull request.
- Heaviest Soroban call, `bridge_out`: 65.9 M CPU instructions, 16.5% of the per-transaction limit; the contract is 63,905 bytes, 48.8% of the size limit.
- 11 findings (F-1 to F-11) fixed, plus review findings; 25 accepted risks (AR-1 to AR-25) documented in [threat model section 6](../security/threat-model.md#6-accepted-risks). No contract changed, so nothing was redeployed and `deployments.json` is unchanged.
- Not covered: no external audit; the fixes to the services were checked offline only. None of the accepted risks is acceptable on mainnet.

Pending operator step before the next run of the services (from #18): rerun `bash scripts/testnet/create-accounts.sh`, fund the new Sepolia attester address, and set `ZKROSS_INDEXER_URL` on the host running the root poster and the attester.

## Deliverable 3a — Public testnet beta (M3, optional)

Feature branch `feature/public-beta` is **not yet merged into `main`**.

| Task | What | Pull request | Merge commit (in `feature/public-beta`) | CI run | State |
| --- | --- | --- | --- | --- | --- |
| 3.1 | Site and services deployed from `main`, configurable indexer URL, [`docs/deployment.md`](https://github.com/enzoblain/ZKross/blob/feature/public-beta/docs/deployment.md) | [#21](https://github.com/enzoblain/ZKross/pull/21) | `4ef9cc1` | [48651304711](https://github.com/enzoblain/ZKross/actions/runs/48651304711) | Code merged, deploy not complete (see pending) |
| 3.2 | Health routes per service and a scheduled uptime check, [`docs/operations.md`](https://github.com/enzoblain/ZKross/blob/feature/public-beta/docs/operations.md) | [#25](https://github.com/enzoblain/ZKross/pull/25) | `23540ac` | [48658513320](https://github.com/enzoblain/ZKross/actions/runs/48658513320) | Merged in `feature/public-beta` |
| 3.3 | User guide | no pull request merged yet | — | — | Pending |
| 3.4 | Two-way transfers on the beta, hashes recorded | — | — | — | Pending |
| 3.5 | Demo video | — | — | — | Pending |

Live evidence:

- Site: <https://zkross.pages.dev> answered HTTP 200 on 2026-12-11; the last `Deploy site` run on `main` succeeded ([48661493280](https://github.com/enzoblain/ZKross/actions/runs/48661493280)).
- Services: the last `Deploy service` run on `main` **failed** with an SSH timeout to the VM ([48661493212](https://github.com/enzoblain/ZKross/actions/runs/48661493212)); the relayer URL (`https://54.246.42.67.sslip.io`) does not answer.

### Pending (Deliverable 3a)

| Item | What is needed | From |
| --- | --- | --- |
| Beta URL fully live (3.1) | Restart or replace the VM; if replaced, update the `VM_HOST` and `VITE_RELAYER_URL` repository variables; check the deploy secrets (`VM_SSH_KEY`, `VM_KNOWN_HOSTS`, `CLOUDFLARE_*`); then merge `feature/public-beta` → `main` after its whole-feature review and rerun `Deploy service` | the user |
| Public indexer URL (3.1) | Either a tunnel from the user's Mac (needs the user's go-ahead) or `ZKROSS_SETUP_INDEXER=1` on the VM, then set `VITE_INDEXER_URL` | the user |
| Uptime alerts (3.2) | The scheduled uptime check needs the VM up and its alert destination configured by the operator | the user |
| User guide (3.3) | Merge of its pull request with screenshots | in progress in another session |
| Two-way transfers (3.4) | Stellar → Sepolia and back on the beta, which needs the VM up; transaction hashes to be listed here | the user (wallets, funds) |
| Demo video (3.5) | Recorded by the user; link to add to the README and here | the user |

## Deliverable 3b — "Groth16 on Soroban" reference (M4, optional)

Standalone example in [`examples/groth16-soroban/`](../../examples/groth16-soroban/): Circom circuit, browser Groth16 proof, Soroban verifier using `g1_msm`, Freighter signing and Stellar CLI deploy, with a tutorial on byte orders, public-input encoding and resource costs.

| Task | What | Pull request | Merge commit | CI run |
| --- | --- | --- | --- | --- |
| 4.1 | The example (circuit, encoder, verifier contract, web page, CI job) | [#19](https://github.com/enzoblain/ZKross/pull/19) | `b8799d7` | [48650078741](https://github.com/enzoblain/ZKross/actions/runs/48650078741) |
| 4.2 | Tutorial finish and resource costs | [#22](https://github.com/enzoblain/ZKross/pull/22) | `838c18f` | [48651896579](https://github.com/enzoblain/ZKross/actions/runs/48651896579) |
| — | Sync `feature/groth16-reference` with `main` | [#26](https://github.com/enzoblain/ZKross/pull/26) | `7094b41` | [48658181422](https://github.com/enzoblain/ZKross/actions/runs/48658181422) |
| M4 | Feature → `main`, one squash (#24, the first attempt, was closed to let this merge cleanly) | [#27](https://github.com/enzoblain/ZKross/pull/27) | [`51d104e`](https://github.com/enzoblain/ZKross/commit/51d104e) | [48660142505](https://github.com/enzoblain/ZKross/actions/runs/48660142505) (PR), [48661493338](https://github.com/enzoblain/ZKross/actions/runs/48661493338) (push to `main`) |

On-chain evidence (Stellar testnet): the fixture verification key is deployed as contract [`CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2`](https://stellar.expert/explorer/testnet/contract/CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2). A testnet simulation of `verify` costs about 28.0 M CPU instructions (7.0% of the 400 M limit); the WASM is about 8 KB. The example has its own `groth16-example` job in `ci`.

### Pending (Deliverable 3b)

| Item | What is needed | From |
| --- | --- | --- |
| Publish as its own public repository (4.3) | The user's go-ahead and the target repository name; then link it from the README and here | the user |

## Reproduce the checks

```bash
npm run test:indexer
npm run test:stellar
npm run test:ethereum
node scripts/circuits/mutate.mjs
node scripts/security/resource-costs.mjs
npm run test:groth16-example
```

Live CI history: <https://github.com/enzoblain/ZKross/actions/workflows/ci.yml>.
