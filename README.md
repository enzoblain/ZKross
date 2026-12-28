# ZKross

**A private USDC bridge between Stellar and Ethereum, auditable through a Global View Key.**

[![ci](https://github.com/enzoblain/ZKross/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/enzoblain/ZKross/actions/workflows/ci.yml)
[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue.svg)](LICENSE)

ZKross moves USDC between Stellar and Ethereum without publicly linking the
two sides: nobody watching the chains can tell which deposit on one chain
became which withdrawal on the other, or how much a user holds. Zero-knowledge
proofs, generated in the user's browser, replace that public trail. At the
same time, every private note is encrypted to an auditor key, so a designated
authority can still trace all funds.

It is built on
[Stellar Private Payments](https://github.com/NethermindEth/stellar-private-payments)
(SPP), Nethermind's shielded pool for Stellar, and its bridge messages are
inspired by [ProofBridge](https://docs.pfbridge.xyz).

> **Testnet only.** ZKross runs on Stellar testnet and Ethereum Sepolia with
> Circle's testnet USDC. It is unaudited and relies on trusted operator
> services. Never use it with real funds or mainnet keys.

- **Public testnet beta:** <https://zkross.pages.dev>, deployed from `main`
  ([`docs/deployment.md`](docs/deployment.md))
- **Videos:** [bridge demo](https://youtu.be/alY8Oyj1eKM) and
  [balance recovery and Admin view](https://youtu.be/OZCJx-slV8o)
- **User guide:** [`docs/user-guide.md`](docs/user-guide.md)
- **Groth16 on Soroban reference:**
  [enzoblain/Groth16-Soroban](https://github.com/enzoblain/Groth16-Soroban)

## Contents

- [Status](#status)
- [The problem](#the-problem)
- [The solution](#the-solution)
- [How it works](#how-it-works)
- [Using the app](#using-the-app)
- [Architecture](#architecture)
- [Security](#security)
- [Getting started](#getting-started)
- [Development](#development)
- [Project structure](#project-structure)
- [Roadmap](#roadmap)
- [History and acknowledgements](#history-and-acknowledgements)
- [License](#license)

## Status

Both pools are deployed on the testnets and the public beta is live. The
current work is the Stellar Instawards sprint (December 2026): a persistent
event indexer, security hardening, the public beta and a standalone
"Groth16 on Soroban" reference. The evidence for each deliverable is in
[`docs/reports/instawards-2026-12.md`](docs/reports/instawards-2026-12.md),
and the task breakdown in [`docs/roadmap.md`](docs/roadmap.md).

## The problem

Public blockchains make every transfer traceable forever. Moving USDC from a
Stellar account to an Ethereum account usually ties the two addresses
together for anyone to see: amounts, timing, counterparties and balances.
That makes them hard to use for salaries, supplier payments or treasury moves.

Fully anonymous systems solve this by hiding everything, which makes them
unusable for regulated actors.

## The solution

ZKross takes a middle path: private towards the public, fully visible to one
auditor.

| | Public bridge | Anonymous mixer | **ZKross** |
| --- | --- | --- | --- |
| The public sees the link between both sides | Yes | No | **No** |
| The public sees balances and internal transfers | Yes | No | **No** |
| An auditor can trace every transfer | Yes (so can everyone) | No | **Yes, only the auditor** |

What it is for:

- **Cross-chain treasury moves.** A company moves USDC from its Stellar
  operations to its Ethereum operations without exposing its positions,
  suppliers or timing to competitors.
- **Payments from a private balance.** Hold USDC privately on either chain and
  pay any public address later, for any amount, without revealing where the
  money came from.
- **Unlinkable personal accounts.** Use separate Stellar and Ethereum addresses
  without anyone being able to connect them through a bridge.
- **Compliant privacy.** Institutions get confidentiality towards the public
  while an auditor or regulator holding the view key keeps full visibility,
  including which bridge-out became which claim.

## How it works

Each chain has a **private pool** that holds USDC. When you deposit, your
USDC becomes a **note**: a sealed envelope that only you can open, recorded
on-chain as an unreadable fingerprint. To bridge, your browser proves "I own
an envelope worth this much" without saying which one, and writes a sealed
**bridge message** on the source chain. A service copies a fingerprint of all
messages to the other chain, where a second proof claims a new envelope of the
same value, again without saying which message it comes from. The
destination pool pays out of the liquidity it already holds, so no tokens
are minted or wrapped.

```mermaid
sequenceDiagram
    actor U as User (browser)
    participant S as Source pool<br/>(e.g. Stellar)
    participant P as Root poster
    participant R as Relayer
    participant D as Destination pool<br/>(e.g. Sepolia)

    U->>S: 1. Deposit USDC (only if the private balance is not enough)
    Note over U: 2. Prove the bridge out in the browser
    U->>R: proof
    R->>S: bridge_out: spends hidden notes, records a sealed message
    P->>D: 3. Copy the source outbox root
    Note over U: 4. Prove the claim in the browser
    U->>R: proof
    R->>D: bridge_in: creates a hidden note of the same value
    U->>R: 5. Withdrawal proof (or keep the note private)
    R->>D: transact: pays the address the user typed
```

1. **Deposit** (optional). Public USDC enters the source pool and becomes a
   private note. Skipped if your private balance already covers the amount.
2. **Bridge out.** A zero-knowledge proof spends your notes and records a
   bridge message `C` in the pool's outbox. The amount and the recipient are
   hidden inside `C`.
3. **Root posting.** The root poster copies the outbox's Merkle root to the
   other chain. About a minute from Stellar; from Sepolia it waits for the
   block to be final, about 15 minutes by default (see `ZKROSS_ETH_ROOT_BLOCK`).
4. **Claim.** A second proof shows that `C` is under the posted root and
   creates a new note of the same value on the destination. A claim
   nullifier prevents double claims without revealing which `C` was claimed.
5. **Withdraw or keep.** Either the relayer pays the public address you
   typed, or the note stays in your private balance for later.

If a message is not claimed before its deadline (2 to 48 hours), it is
**refunded** to the sender as a note on the source chain. Funds are never
stuck.

| Concept | In short |
| --- | --- |
| **Note** | A private piece of value (amount + owner + random blinding), stored on-chain only as a commitment. Your private balance is the sum of your notes. |
| **Identity wallet** | The one wallet (MetaMask or Freighter) you choose once. It signs a message that derives your private note key, the same key on both chains and in both directions. No key is ever stored. |
| **Relayer** | A service that submits your bridge outs, claims and withdrawals from its own account, so your wallets do not appear on-chain. It cannot change a destination or an amount: the proof would no longer verify. |
| **Root poster** | A service that copies each chain's outbox root to the other chain, so claims can be proven. It can delay claims; a root it fabricated would let a claim spend pool liquidity, so it cross-checks each root with the indexer, which also flags any posted root that never was an outbox root (see the [threat model](docs/security/threat-model.md)). |
| **Liquidity** | Each pool holds USDC seeded by the operator. Incoming claims are paid from it, and bridged-out value stays on the source pool as liquidity. |
| **Global View Key** | The auditor's key. Every circuit encrypts every note to it, inside the proof, so the auditor can decrypt all amounts and owners and link each bridge out to its claim. |
| **Note merging** | A proof spends at most two notes. When an amount needs more, the app first merges notes two by two, through the relayer, then pays in one transaction. |

## Using the app

Step by step with screenshots: [`docs/user-guide.md`](docs/user-guide.md).

You need **MetaMask** on Sepolia and/or **Freighter** on Stellar testnet, and
some testnet USDC from [Circle's faucet](https://faucet.circle.com) (20 USDC
every 2 hours per address and chain). Stellar accounts need a USDC trustline.

| Page | What it is for |
| --- | --- |
| **Bridge** | Move USDC between chains. Pick the direction and amount, then choose where it goes: **Send to an address** (the relayer pays it) or **Keep in my private balance**. |
| **Balance** | Your private balance on each chain. **Deposit** public USDC into it, or **withdraw** any amount to any address at any time, through the relayer. |
| **Liquidity** | Each pool's public reserves that back claims. The operator adds liquidity here. |
| **Activity** | Your transfers, stored in this browser, with explorer links. Unfinished transfers resume here. Export a backup of your notes. |
| **Privacy** | What is hidden and what stays public. |
| **Compliance** | How the auditor's Global View Key works. |
| **Admin** | Every pool transaction on both chains, as the public sees it and, with the view key, as the auditor sees it. Reads the indexer when it runs, so transfers older than Stellar RPC's 7 days stay listed (the page says where its data came from). |

A first transfer:

1. Connect a wallet and make it your identity (one signature, no transaction).
2. Open **Bridge**, choose Stellar → Sepolia (or the reverse) and an amount.
3. Choose **Send to an address** and type a fresh Sepolia address, or keep the
   USDC private.
4. Confirm the deposit in your wallet if one is needed. Everything else is
   proven in your browser (10 to 30 s per proof) and sent by the relayer.

> Your notes are kept in this browser and also published on-chain, encrypted
> to your identity's key. On a new device, or after clearing site data, use
> **Recover from chain** on the Balance page: one signature from your identity
> wallet rebuilds your balance and any transfer waiting for its claim. History
> is read from the indexer (`VITE_INDEXER_URL`, `npm run indexer`) when it is
> running and verified, and from public RPC otherwise; without the indexer,
> Stellar notes older than about 7 days, which the public Stellar RPC no longer
> serves, can only come from an Activity backup. Proofs need the full history
> too: while the indexer is down, deposits, withdrawals and bridges on Stellar
> wait for it.

## Architecture

```mermaid
flowchart LR
    subgraph Browser
        UI[Web app] --> PR[Groth16 prover<br/>WASM worker]
        UI --> W[MetaMask / Freighter]
    end
    subgraph Stellar testnet
        SP[Soroban pool<br/>pool-gvk + bridge]
    end
    subgraph Ethereum Sepolia
        EP[ShieldedPool.sol<br/>+ bridge]
    end
    subgraph Services
        RL[Relayer]
        RP[Root poster]
        RA[Refund attester]
        IX[Indexer]
    end
    W -- deposits --> SP & EP
    UI -- proofs --> RL
    UI -- history --> IX
    RL --> SP & EP
    RP -- outbox roots --> SP & EP
    RA -- refunds --> SP & EP
    IX -- events --- SP & EP
```

| Layer | Technology |
| --- | --- |
| Circuits | Circom, Groth16 on BN254, Poseidon2. SPP's `policy_tx_2_2_gvk_T` (2 notes in, 2 out, traceable view key) plus our `bridge_out` and `bridge_in` |
| Stellar contracts | Soroban (Rust): SPP's `pool-gvk` extended with the bridge, the outbox tree, refunds and liquidity |
| Ethereum contracts | Solidity (Foundry): `ShieldedPool`, a function-for-function port of SPP's pool plus the same bridge, with snarkjs-exported verifiers and a Poseidon2 that matches SPP's |
| Prover | Rust (`zkross-prover`) on SPP's SDK, compiled to WebAssembly for the browser |
| Services | TypeScript: relayer, root poster, refund attester ([`docs/operations.md`](docs/operations.md)); event indexer on SQLite ([`docs/indexer.md`](docs/indexer.md)) |
| Web app | React, TypeScript, Vite, Tailwind |

The same circuits and proving keys are used on both chains. Every format
(bridge message, nullifiers, decimals, deadlines, encodings) is specified in
[`docs/spec.md`](docs/spec.md), with test vectors checked in Rust, Circom and
Solidity; the components and data flows are in
[`docs/architecture.md`](docs/architecture.md).

**Decimals.** USDC has 7 decimals on Stellar and 6 on Ethereum. Bridge
messages carry 6-decimal amounts, so every bridged amount exists on both
chains; a leftover seventh digit stays in the sender's change note and is
never rounded away.

### Deployed contracts

| | Stellar testnet | Ethereum Sepolia |
| --- | --- | --- |
| Pool | [`CBVC37MF…GKRS`](https://stellar.expert/explorer/testnet/contract/CBVC37MFGWDBTLAEGTEYPTTQDUO7KDVDD5RHWZVYN6BYOY3RTDLBGKRS) | [`0xD8fb…36F6`](https://sepolia.etherscan.io/address/0xD8fbbCEeeeFb17a6970Eb7e920efb57fFDEe36F6) |
| USDC | Circle `USDC:GBBD47IF…LFLA5` (SAC `CBIELTK6…DAMA`) | Circle [`0x1c7D…7238`](https://sepolia.etherscan.io/address/0x1c7D4B196Cb0C7B01d743Fbc6116a902379C7238) |

Every address, including the verifiers, is in [`deployments.json`](deployments.json),
which the app, the services and the deploy scripts read.

## Security

**Hidden from the public**

- Which deposit or bridge out is linked to which claim or withdrawal
- Amounts inside the pools: bridged amounts, private balances, merges
- Who owns which note
- Your wallets for every step except deposits (the relayer sends the rest)

**Still public**

- Deposits and withdrawals, with their addresses and amounts (tokens enter
  and leave publicly)
- Timing: a deposit followed shortly by a withdrawal of the same amount is
  easy to match. Keep funds private for a while and vary amounts; the
  Balance page exists for that.
- The small number of users on a testnet pool

**Trust assumptions (testnet)**

- An operator-run root poster and refund attester. Neither can forge proofs,
  but both are trusted with funds: a fake outbox root would let anyone claim
  from the destination pool, and a false "not claimed" attestation would pay
  a bridged amount twice.
- A single relayer. It can delay or refuse requests and sees client IP
  addresses, but cannot change what a proof binds.
- A single auditor key (Global View Key) that can decrypt everything.
- A single-party trusted setup for the Groth16 keys.

The full list of actors, assets, threats and accepted risks is in
[`docs/security/threat-model.md`](docs/security/threat-model.md); the
hardening work (adversarial tests on both chains, circuit mutation tests,
resource costs) is summed up in
[`docs/security/report.md`](docs/security/report.md).

To report a vulnerability, contact the maintainer privately
([@enzoblain](https://github.com/enzoblain)) rather than opening a public
issue.

## Getting started

### Prerequisites

Node.js 20+, and to build or deploy: Rust 1.97.1 (`wasm32-unknown-unknown`),
`wasm-bindgen-cli` 0.2.128, Foundry, the Stellar CLI and Circom. Exact versions
are in [`docs/versions.md`](docs/versions.md). Linux or macOS; on Windows,
WSL2 (see below).

Testnet keys for the services come from `scripts/testnet/create-accounts.sh`
and live in the git-ignored `.env` at the repository root (variables listed in
[`.env.example`](.env.example)).

### Run everything

```sh
npm install
bash scripts/build/stage-zk.sh  # once, and after any change to prover/: browser prover and circuit files
npm start                       # bridge service (relayer + root poster), indexer and the site
npm start -- --site-only        # only the site
npm start -- --service-only     # only the service
```

The site opens on <http://127.0.0.1:5173>, the relayer listens on
<http://127.0.0.1:8788> and the event indexer on <http://127.0.0.1:8790>.
`scripts/dev.sh` first checks what is missing (`.env`, the browser prover
files, a busy port) and says how to fix it. Ctrl+C stops everything.

Without the staged prover files in `apps/frontend/public/zk` the site loads
but cannot generate proofs; a stale build lacks `encryptionKey`. The refund
attester runs separately: `npm run refund-attester` in `services/bridge`. To
keep the indexer running in the background on macOS:
`bash scripts/indexer/launchd.sh install` ([`docs/indexer.md`](docs/indexer.md)).
What each service does and how it is configured is in
[`docs/operations.md`](docs/operations.md).

### Windows (WSL2)

The scripts and the build chain (Rust, circuits, Foundry, Stellar CLI) target
Linux and macOS, so on Windows use **WSL2** (Ubuntu); inside it, the steps are
the same as above.

- Clone the repository inside the WSL file system (for example `~/zkross`),
  not under `C:\` or OneDrive (`/mnt/c/...`): builds there are very slow and
  OneDrive would sync the generated files.
- Open the site in your Windows browser at <http://127.0.0.1:5173>: WSL2
  forwards `localhost`, so MetaMask and Freighter work as usual.
- Native Windows (PowerShell) is not supported.

### Deploying

The beta deploys itself from `main` through GitHub Actions (site on
Cloudflare Pages, services on a VM); hosting your own copy, the workflows and
their secrets are in [`docs/deployment.md`](docs/deployment.md).
`scripts/testnet/deploy-stellar.sh` and `scripts/testnet/deploy-sepolia.sh`
deploy the pools and update `deployments.json`.

## Development

Run `git config core.hooksPath .githooks` once after cloning: the hooks check
commit messages (Conventional Commits), block secrets and junk files, and
refuse commits and pushes on `main`.

```sh
npm test                        # web app: flows with fake pools and prover
npm run test:ethereum           # Ethereum pool and bridge (forge test)
npm run test:stellar            # Stellar pool and bridge, with the adversarial suite
npm run lint:stellar            # cargo fmt --check and clippy on pool-gvk and circuits
npm test --prefix services/bridge  # relayer, root poster, refund attester (needs the .env keys)
npm run test:indexer            # indexer: ingestion on recorded data, trees and API
npm run test:groth16-example    # standalone Groth16-on-Soroban example (needs circom)
node scripts/circuits/mutate.mjs   # bridge circuits: each constraint removed must make its test fail
cd spp && cargo test -p circuits --release prove_bridge  # bridge circuits with real proofs
scripts/ci.sh "<pull request title>"  # the CI's checks on this machine (--all adds the slow ones)
```

The mutation check needs Circom 2.2.3 and the SPP tree with circomlib under
`$ZKROSS_BUILD/spp` (`scripts/build/sync-spp.sh` and a circuit build set it
up); CI checks that the committed `scripts/circuits/mutation-report.md` is the
one it writes. The adversarial Stellar tests use real proofs committed in
`test_adversarial_fixtures.rs`; `node scripts/security/soroban-proof-fixtures.mjs`
regenerates them after a change to the circuits, the keys or the test pool.

**End to end on the live testnets** (the bridge service must be running):

```sh
ZKROSS_REPO=$PWD npx tsx scripts/e2e/testnet.ts             # 2 transfers each way, then the auditor's view
ZKROSS_REPO=$PWD npx tsx scripts/e2e/testnet.ts --relayer   # 1 USDC each way through the relayer
```

The script deposits, bridges, waits for the root, claims and withdraws to a
fresh address in both directions, prints every transaction link, then
decrypts every note with the view key and links each bridge out to its claim.
It resumes where it stopped. The Ethereum side alone runs on a local anvil
with real proofs: `npx tsx scripts/e2e/eth-local.ts` (prerequisites in the
script's header).

**Contributing.** Every change goes through a pull request: a branch per
change (`<type>/<topic>`, from the milestone's `feature/<name>` branch when
there is one), a Conventional Commits title (`feat(services): ...`, the scope
being the top folder or `docs`, `ci`, `repo`), squash-merged once the `ci`
check passes. The agent rules are in [`CLAUDE.md`](CLAUDE.md) and
[`docs/agents/`](docs/agents/).

## Project structure

| Folder | Role | Language |
| --- | --- | --- |
| `spp/` | SPP at a pinned commit (git subtree), with our Stellar bridge and bridge circuits ([`docs/versions.md`](docs/versions.md) lists our changes) | Rust, Circom |
| `contracts/ethereum/` | Foundry project: `ShieldedPool`, verifiers, Poseidon2, Merkle tree | Solidity |
| `prover/` | `zkross-prover` and its WebAssembly build for the browser | Rust |
| `services/bridge/` | Relayer, root poster, refund attester | TypeScript |
| `services/indexer/` | Both pools' event history in SQLite, verified trees, read-only HTTP API | TypeScript |
| `apps/frontend/` | Web app | React, TypeScript |
| `examples/groth16-soroban/` | Standalone "Groth16 on Soroban" reference, also published as [enzoblain/Groth16-Soroban](https://github.com/enzoblain/Groth16-Soroban) | Circom, Rust, JS |
| `scripts/` | Build, deploy, testnet, end-to-end, circuit mutation and dev scripts | Shell, JS, TS |
| `docs/` | Specification, architecture, operations, security, roadmap, reports | Markdown |
| `deployments.json` | Deployed contract addresses, read by the app, the services and the scripts | JSON |

An experimental Circle CCTP track is kept apart on the
[`cctp-experimental`](https://github.com/enzoblain/ZKross/tree/cctp-experimental)
branch.

## Roadmap

Milestones and tasks are in [`docs/roadmap.md`](docs/roadmap.md). Beyond the
current sprint, the main open items are a trust-minimised root poster
(threshold posters or a light client), a refund path that does not need an
attester, and a multi-party trusted setup; see the accepted risks of the
[threat model](docs/security/threat-model.md).

## History and acknowledgements

ZKross started at the HackMeridian 2026 hackathon (October 2026), built by
Emin ([@EminBgA](https://github.com/EminBgA)), Romain
([@Romainwerrr](https://github.com/Romainwerrr)) and Enzo
([@enzoblain](https://github.com/enzoblain)); the hackathon's build plan and
friction log are kept in [`docs/history/hackathon/`](docs/history/hackathon/).

Thanks to:

- [Nethermind](https://github.com/NethermindEth/stellar-private-payments) for
  Stellar Private Payments, the base of the pools, circuits and tooling
- [ProofBridge](https://docs.pfbridge.xyz) for the bridge-message design
- [Circle](https://www.circle.com) for testnet USDC on both chains
- The [Stellar](https://stellar.org) ecosystem and its
  [privacy and ZK resources](https://github.com/stellar/ecosystem-resources/tree/main/privacy-zk)

## License

ZKross is licensed under the [Apache License 2.0](LICENSE). It includes
Stellar Private Payments under `spp/`, also Apache 2.0, some parts of which
carry other licenses (its circuit compiler is GPLv3 and the compiled circuits
are LGPLv3); see [`NOTICE`](NOTICE).
