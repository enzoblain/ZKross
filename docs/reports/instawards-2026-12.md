# Stellar Instawards completion report, December 2026

Task 5.1 of [`docs/roadmap.md`](../roadmap.md): the evidence document for the Stellar Instawards sprint (December 1 to 30, 2026). It links, for each deliverable of the statement of work, the pull requests, CI runs, commits and URLs that prove it, and would list anything still [pending](#pending-evidence). Nothing here is estimated or invented. **Testnet only** (Stellar testnet and Sepolia, test USDC).

Last updated: 2026-12-28.

## Summary

| # | Deliverable | Status | Evidence |
| --- | --- | --- | --- |
| 1 | Persistent event indexer and full-history recovery (M1) | Done, on `main`; public API live since 2026-12-23; [video](https://youtu.be/OZCJx-slV8o) of the recovery and the Admin view | [Deliverable 1](#deliverable-1--persistent-indexer-m1) |
| 2 | Security hardening (M2) | Done, on `main` | [Deliverable 2](#deliverable-2--security-hardening-m2) |
| 3a | Public testnet beta (M3) | On `main`; site, relayer, root poster, refund attester and indexer live; two-way beta transfers (3.4) done on 2026-12-27; [demo video](https://youtu.be/alY8Oyj1eKM) (3.5) | [Deliverable 3a](#deliverable-3a--public-testnet-beta-m3-optional) |
| 3b | "Groth16 on Soroban" reference (M4) | Done, on `main`, and published as its own public repository | [Deliverable 3b](#deliverable-3b--groth16-on-soroban-reference-m4-optional) |

Deliverable 3 is optional in the statement of work. No evidence is missing.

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
| 1.6 | Admin view reads the indexer for both chains | [#10](https://github.com/enzoblain/ZKross/pull/10) | `057bd85` | [48544646041](https://github.com/enzoblain/ZKross/actions/runs/48544646041) (an earlier run, 48543947720, failed on the pull request title check and passed after the title was fixed) |
| 1.7 | Milestone M1 closed in the roadmap | [#11](https://github.com/enzoblain/ZKross/pull/11) | `9c2a183` | [48557061553](https://github.com/enzoblain/ZKross/actions/runs/48557061553) |
| M1 | Feature `feature/indexer` → `main`, one squash | [#12](https://github.com/enzoblain/ZKross/pull/12) | [`9b33d14`](https://github.com/enzoblain/ZKross/commit/9b33d14) | [48557463793](https://github.com/enzoblain/ZKross/actions/runs/48557463793) (PR), [48559032127](https://github.com/enzoblain/ZKross/actions/runs/48559032127) (push to `main`) |

Roadmap row 1.7 (done 2026-12-10, recorded in #11 and #12):

- The indexer runs as a launchd agent (`scripts/indexer/launchd.sh install`); both chains reported verified with lag 0.
- A restart (`launchctl kickstart`) resumed from the stored cursor without re-ingesting (178 Stellar events and 234 Sepolia events kept).
- The Admin view showed "Stellar: indexer, up to ledger 6176994 · Ethereum: indexer, up to block 12309175" and 123 transactions.
- After clearing site data, the user ran "Recover from chain" with a wallet signature in their own browser and the full balance was restored.
- Tests: `npm run test:indexer`, including Merkle paths checked against on-chain roots (94 tests on `main` since [#44](https://github.com/enzoblain/ZKross/pull/44)).

Where it runs: first on the user's machine (decision recorded in [#3](https://github.com/enzoblain/ZKross/pull/3)), and since 2026-12-23 on the beta's VM, with a public read-only API. The app falls back to public RPC when the indexer is unreachable.

Public API, checked on 2026-12-27:

- [`https://31.70.192.10.sslip.io/indexer/v1/status`](https://31.70.192.10.sslip.io/indexer/v1/status): both chains `verified`, lag 0, 188 Stellar events and 260 Sepolia events.
- Events older than 7 days: [`/v1/stellar/events`](https://31.70.192.10.sslip.io/indexer/v1/stellar/events?limit=1) starts at ledger 5390843 and [`/v1/ethereum/events`](https://31.70.192.10.sslip.io/indexer/v1/ethereum/events?limit=1) at block 11994683, both from 2026-10-26, two months back.
- [#44](https://github.com/enzoblain/ZKross/pull/44) (2026-12-23) reads Sepolia logs in 1,000-block ranges, after the public RPC gateway began refusing larger ones and stalled the first catch-up on the VM.

Video, recorded on the live beta on 2026-12-28: <https://youtu.be/OZCJx-slV8o> (2 min 35 s). A user's private balance (1 USDC on Sepolia, 5 USDC on Stellar) reads zero after all site data is cleared, then "Recover from chain" restores it in full with one wallet signature. The Admin view then shows transfers of 2026-10-26, two months old, and links each bridge out to its claim. Short waits are cut.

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

- 75 adversarial tests (41 Soroban, 34 Solidity) and 69 circuit mutations run in the `ci` workflow on every pull request and every push to `main` that touches the pool contracts or the circuits (other changes skip those jobs, see above).
- Heaviest Soroban call, `bridge_out`: 65.9 M CPU instructions, 16.5% of the per-transaction limit; the contract is 63,905 bytes, 48.8% of the size limit.
- 11 findings (F-1 to F-11) fixed, plus review findings; 25 accepted risks (AR-1 to AR-25) documented in [threat model section 6](../security/threat-model.md#6-accepted-risks). No contract changed, so nothing was redeployed and `deployments.json` is unchanged.
- Not covered: no external audit; the fixes to the services were checked offline only before the merge. None of the accepted risks is acceptable on mainnet.

The services with these fixes have run on testnet since 2026-12-23: the root poster reports successful rounds and the refund attester settled the overdue messages (see [Deliverable 3a](#deliverable-3a--public-testnet-beta-m3-optional)).

## Deliverable 3a — Public testnet beta (M3, optional)

Feature branch `feature/public-beta` reached `main` in one squash, [#30](https://github.com/enzoblain/ZKross/pull/30) ([`565551d`](https://github.com/enzoblain/ZKross/commit/565551d)). Setup: [`docs/deployment.md`](../deployment.md); operations: [`docs/operations.md`](../operations.md); user guide: [`docs/user-guide.md`](../user-guide.md).

| Task | What | Pull request | Merge commit | CI run | State |
| --- | --- | --- | --- | --- | --- |
| 3.1 | Site on Cloudflare Pages and services on the VM deployed from `main`, configurable indexer URL | [#21](https://github.com/enzoblain/ZKross/pull/21) | `4ef9cc1` (in `feature/public-beta`) | [48651304711](https://github.com/enzoblain/ZKross/actions/runs/48651304711) | Done; site and services live (see below) |
| 3.2 | Health routes per service and a scheduled uptime check | [#25](https://github.com/enzoblain/ZKross/pull/25) | `23540ac` (in `feature/public-beta`) | [48658513320](https://github.com/enzoblain/ZKross/actions/runs/48658513320) | Done; running on `main` (see below) |
| 3.3 | User guide with screenshots | [#28](https://github.com/enzoblain/ZKross/pull/28) | `cecfe2b` (in `feature/public-beta`) | [48848654119](https://github.com/enzoblain/ZKross/actions/runs/48848654119) | Done |
| — | Review fixes: relayer health stays ok and failed settlements are counted (commit `10742e6` on the feature → `main` branch) | [#30](https://github.com/enzoblain/ZKross/pull/30) | — | — | Done |
| M3 | Feature `feature/public-beta` → `main`, one squash | [#30](https://github.com/enzoblain/ZKross/pull/30) | [`565551d`](https://github.com/enzoblain/ZKross/commit/565551d) | [48868192057](https://github.com/enzoblain/ZKross/actions/runs/48868192057) (PR), [48869671822](https://github.com/enzoblain/ZKross/actions/runs/48869671822) (push to `main`) | Merged |
| 3.4 | Two-way transfers on the beta, hashes recorded | — | — | — | Done on 2026-12-27 ([hashes](#two-way-transfers-34)) |
| 3.5 | Demo video | — | — | — | Done on 2026-12-28 ([video](#demo-video-35)) |

M3 was merged into `main` without 3.4 and 3.5 at the owner's request (2026-12-11), because the VM hosting the relayer was down. The services moved to a new VM on 2026-12-23.

Live evidence, checked on 2026-12-27:

- Site: <https://zkross.pages.dev> answers HTTP 200; last `Deploy site` on `main` succeeded ([52169167545](https://github.com/enzoblain/ZKross/actions/runs/52169167545)).
- Services: `Deploy service` on `main` succeeded on the new VM on 2026-12-23 ([51398462952](https://github.com/enzoblain/ZKross/actions/runs/51398462952)).
- Relayer and root poster: <https://31.70.192.10.sslip.io/health/loops> answers `"ok": true`, with the root poster's last successful round less than a minute old.
- Indexer: <https://31.70.192.10.sslip.io/indexer/health> answers `"ok": true`.
- Refund attester: not exposed publicly; its work is visible on-chain. On 2026-12-23 and 2026-12-24 it settled the messages left from October, 10 on Stellar (all finalized) and 18 on Sepolia (14 finalized, 4 refunded), for example the refund [`0x019c5090…`](https://sepolia.etherscan.io/tx/0x019c50906296b98e3356b6b60e01228b1c4651ca9e22d88e8bea43dd38641267). No message is left unsettled. These are settlements of earlier transfers, not the new transfers of 3.4.
- Uptime: the scheduled `Uptime` workflow detected the outage and opened issue [#41](https://github.com/enzoblain/ZKross/issues/41) on 2026-12-12, then closed it on 2026-12-23 when every health route answered again ([51434647799](https://github.com/enzoblain/ZKross/actions/runs/51434647799)). All 18 runs from that one to [52137148926](https://github.com/enzoblain/ZKross/actions/runs/52137148926) (2026-12-27) passed.

### Two-way transfers (3.4)

Made on the live beta on 2026-12-27 with the owner's Freighter and MetaMask wallets. Every transaction succeeded; times are UTC.

| Step | Stellar → Sepolia, 5 USDC | Sepolia → Stellar, 4 USDC |
| --- | --- | --- |
| Deposit from the wallet | [`e769f834…`](https://stellar.expert/explorer/testnet/tx/e769f8348ece18c647e77595a2f3c620b26b5cc85cade58127281413ac546563) (Stellar, 19:28) | [`0xdf373a05…`](https://sepolia.etherscan.io/tx/0xdf373a05279f93437c512c6badacd80f4fd4e8f7cd349731c54b5d2569e6263b) (Sepolia, 21:01) |
| Bridge out | [`6ff2c939…`](https://stellar.expert/explorer/testnet/tx/6ff2c939d82edfdcef2aad9c45b64c9b1f9215b697c29892cc7df1cff322679a) (Stellar, 20:52) | [`0x87fd64a6…`](https://sepolia.etherscan.io/tx/0x87fd64a6a20db55c1c48ef276cde8e628d8abf3f504a24195a999df63a27890b) (Sepolia, 21:02) |
| Outbox root posted | [`0xa840174f…`](https://sepolia.etherscan.io/tx/0xa840174f03a74df0f7cbed304f9446794bca6ce407440af4bcc0d092bfb75b78) (Sepolia, 20:57) | [`dafe1e6c…`](https://stellar.expert/explorer/testnet/tx/dafe1e6c796ec229fd9fadac104c91eeb86866ebf13e499ed62e9b8711d82c55) (Stellar, 21:15) |
| Claim | [`0x815d735d…`](https://sepolia.etherscan.io/tx/0x815d735dd3545b06350852407c30ad31c237e0197659a3d28a0526e0f3c84731) (Sepolia, 20:58) | [`931777a0…`](https://stellar.expert/explorer/testnet/tx/931777a0a8993f525e85dce6c1881bd55a6781ff908463931819dcc79ba1bc61) (Stellar, 21:15) |
| Withdrawal to the wallet | [`0x4bca6519…`](https://sepolia.etherscan.io/tx/0x4bca65198b29ba9f82aef689542c835c4df739ee1ff45d5ea3430115ff1ee073) (Sepolia, 20:58) | [`305c55bc…`](https://stellar.expert/explorer/testnet/tx/305c55bcabb19a8faefeab1f2de8db7f6aeb961aabbfb6ce1444251369b414c0) (Stellar, 21:16) |

The first transfer met two faults, both fixed the same day. The site read the Stellar tree leaves from RPC alone, which keeps about 7 days, so no bridge out could be proved ([#46](https://github.com/enzoblain/ZKross/pull/46)). Then the server's Sepolia RPC refused the root poster's transactions (`rate limit exceeded`); the bridge service now uses another RPC ([`docs/operations.md`](../operations.md)).

### Demo video (3.5)

<https://youtu.be/alY8Oyj1eKM> (1 min 56 s), recorded on the live beta on 2026-12-28: 2 USDC go from a private balance on Stellar to an address on Sepolia. Waits are sped up or cut. The transactions shown are the bridge out [`a6d0ae48…`](https://stellar.expert/explorer/testnet/tx/a6d0ae48f41a50351eb5fc3dd7f2c7943b73ca45632eec130bb198b921f7fe21) (Stellar), the claim [`0xb7cbca77…`](https://sepolia.etherscan.io/tx/0xb7cbca770f5b64bfb27e59891cc41a02b33f8bf08e0c04a4dce4a2451b6114b2) and the withdrawal [`0x3e645d8e…`](https://sepolia.etherscan.io/tx/0x3e645d8e3dfdec71d5a53cb3ffafd047c3ebc19598cc15bd8dce0c6fff7145fb) (Sepolia).

## Deliverable 3b — "Groth16 on Soroban" reference (M4, optional)

Standalone example in [`examples/groth16-soroban/`](../../examples/groth16-soroban/): Circom circuit, browser Groth16 proof, Soroban verifier using `g1_msm`, Freighter signing and Stellar CLI deploy, with a tutorial on byte orders, public-input encoding and resource costs.

| Task | What | Pull request | Merge commit | CI run |
| --- | --- | --- | --- | --- |
| 4.1 | The example (circuit, encoder, verifier contract, web page, CI job) | [#19](https://github.com/enzoblain/ZKross/pull/19) | `b8799d7` | [48650078741](https://github.com/enzoblain/ZKross/actions/runs/48650078741) |
| 4.2 | Tutorial finish and resource costs | [#22](https://github.com/enzoblain/ZKross/pull/22) | `838c18f` | [48651896579](https://github.com/enzoblain/ZKross/actions/runs/48651896579) |
| — | Sync `feature/groth16-reference` with `main` | [#26](https://github.com/enzoblain/ZKross/pull/26) | `7094b41` | [48658181422](https://github.com/enzoblain/ZKross/actions/runs/48658181422) |
| M4 | Feature → `main`, one squash (#24, the first attempt, was closed to let this merge cleanly) | [#27](https://github.com/enzoblain/ZKross/pull/27) | [`51d104e`](https://github.com/enzoblain/ZKross/commit/51d104e) | [48660142505](https://github.com/enzoblain/ZKross/actions/runs/48660142505) (PR), [48661493338](https://github.com/enzoblain/ZKross/actions/runs/48661493338) (push to `main`) |
| 4.3 | Published as its own public repository, linked from the README and the example | [#31](https://github.com/enzoblain/ZKross/pull/31) | [`73350d0`](https://github.com/enzoblain/ZKross/commit/73350d0) | [48878324445](https://github.com/enzoblain/ZKross/actions/runs/48878324445) (PR), [48878640804](https://github.com/enzoblain/ZKross/actions/runs/48878640804) (push to `main`) |

On-chain evidence (Stellar testnet): the fixture verification key is deployed as contract [`CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2`](https://stellar.expert/explorer/testnet/contract/CCIGYOTNDOOHKMK2F4OUEIDEAQQMAWLDM54URWBITPB677HFEMBOM3G2). A testnet simulation of `verify` costs about 28.0 M CPU instructions (7.0% of the 400 M limit); the WASM is about 8 KB. The example has its own `groth16-example` job in `ci`.

Public repository: <https://github.com/enzoblain/Groth16-Soroban>, with its own CI. Nothing is pending for Deliverable 3b.

## Pending evidence

None: every item required by section 6.1 of the statement of work is linked above.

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
