# Indexer design

Design of the persistent indexer of milestone M1 (Instawards Deliverable 1).
It is the contract for tasks 1.2 to 1.7 of [`roadmap.md`](roadmap.md): they
implement it and update this document where the code ends up differing.

**Status.** Tasks 1.2 and 1.3 are done: `services/indexer/` ingests the
Stellar pool's events (data lake, then RPC) and the Sepolia pool's logs into
SQLite; run it with `npm run indexer`. The trees, the root check (Ingestion
rule 5, which needs the trees; `cursors.verified` stays empty until then) and
the HTTP API (1.4) do not exist yet, so everything about them below is still
design. Where the code differs from the text, the text now says so.

## Why

Every reader of pool history today rebuilds it from public RPC, in the
browser or in the services:

| Reader | Code | What it reads |
| --- | --- | --- |
| Proofs (deposit, transfer, withdraw, bridge out, claim) | `apps/frontend/src/lib/bridge-flow.ts`, `balance-flow.ts` through `pools.ts` | every note-tree leaf (`noteLeaves`), every outbox leaf (`outboxLeaves`) |
| "Recover from chain" | `apps/frontend/src/lib/recovery.ts` | every note with its encrypted output (`publishedNotes`), every bridge out with its encrypted payloads (`publishedBridgeOuts`) |
| Admin view | `apps/frontend/src/lib/admin-ledger.ts` | every pool event of both chains, plus each transaction's sender, time and USDC movements (Horizon, Sepolia receipts) |
| Liquidity page | `apps/frontend/src/pages/liquidity-page.tsx` | every `LiquidityAdded` event |
| Refund attester | `services/bridge/src/refund-attester.ts` | every bridge out of both pools |

Stellar RPC keeps events for 120,960 ledgers (about 7 days). On Stellar every
one of these reads starts at the pool's deploy ledger (`5387782`), so once
that ledger leaves the window the read fails outright: on 2026-12-09 the
public RPC answered `startLedger must be within the ledger range: 6038560 -
6159519`. Without the indexer, no Stellar proof can be built (it needs every
leaf), recovery and the Admin view miss everything older than a week, and the
refund attester cannot list Stellar bridge outs. Sepolia has no such limit
with the Tenderly gateway the app uses, but reading every log from the deploy
block in every browser is slow and depends on one public endpoint that keeps
full history.

The indexer stores both pools' full event history once, verifies it against
the on-chain roots, and serves it over HTTP to the app (tasks 1.5, 1.6) and,
later, to the services.

## What it is

```mermaid
flowchart LR
    subgraph Sources
        DL[Stellar ledger data lake<br/>public, full history]
        SR[Stellar RPC<br/>last ~7 days]
        HZ[Horizon<br/>tx sender, USDC moves]
        ER[Sepolia RPC<br/>eth_getLogs, receipts]
    end
    subgraph "services/indexer (one Node process)"
        SI[Stellar ingester]
        EI[Sepolia ingester]
        DB[(SQLite file)]
        API[HTTP API<br/>read-only]
    end
    DL --> SI
    SR --> SI
    HZ --> SI
    ER --> EI
    SI --> DB
    EI --> DB
    DB --> API
    API --> APP[Web app<br/>recovery, proofs, Admin view]
    SR -. fallback .-> APP
    ER -. fallback .-> APP
```

- A new TypeScript service in `services/indexer/`, like the other services:
  `tsx`, `@stellar/stellar-sdk`, `viem`, run with Node.js (20, pinned in
  `VERSIONS.md`).
- One process with three parts sharing one SQLite file: a Stellar ingester, a
  Sepolia ingester and a read-only HTTP server.
- It holds **no key and signs nothing**. It only reads public chain data and
  serves it. Losing its database loses nothing: it rebuilds from the chains.
- It is **not trusted** for correctness: the app checks what it serves against
  the chain (see [Trust](#trust-and-privacy)).

## Storage: SQLite

**Choice: one SQLite file, through `better-sqlite3`.**

- It runs locally with no external service: nothing to install or keep
  running besides the indexer itself, which is what hosting on the user's
  machine needs. The same file works unchanged on the VM later.
- The data is small: each pool has a few hundred to a few thousand events on
  testnet (a `NewCommitment` with its encrypted output and Global View Key
  ciphertext is under 1 KB). The whole database stays in the megabytes.
- One writer process with many readers fits SQLite's model; WAL mode lets the
  HTTP server read while an ingester writes.
- Ingesting a batch and advancing its cursor happen in one transaction, so a
  crash or restart never skips or half-applies a batch.
- `better-sqlite3` rather than Node's built-in `node:sqlite`: the project pins
  Node.js 20 (`VERSIONS.md`), and `node:sqlite` needs Node.js 22.13 or later
  and is still marked experimental. `better-sqlite3` ships prebuilt binaries
  for macOS, Linux and WSL2. Moving to `node:sqlite` is a small change once
  the Node pin moves.

Alternatives rejected:

| Option | Why not |
| --- | --- |
| PostgreSQL | A database server to install and run on the user's machine and on the VM, for a few megabytes of data |
| SPP's bootnode (`spp/tools/bootnode`) | Rust and PostgreSQL; Stellar only; serves raw `getEvents` pages, not Sepolia, trees or transaction details; it fills its archive from the same RPC, so it cannot recover ledgers already out of the window either |
| JSON files or LevelDB | No transactions across tables, no queries; the cursor and the events could disagree after a crash |

## Event kinds

The indexer stores every event of both pool contracts, under one canonical
name per kind. Stellar names are the RPC topic `topics[0]` (the
`#[contractevent]` struct name in snake case); Ethereum names are the Solidity
event names. Field names below are the canonical ones used in the database
and the API.

| Canonical name | Stellar (`spp/contracts/...`) | Ethereum (`ShieldedPool.sol`) | Fields | Emitted by |
| --- | --- | --- | --- | --- |
| `new_commitment` | `new_commitment_event` (`pool-gvk/src/pool_gvk.rs`) | `NewCommitment` | `commitment` (topic), `index`, `encrypted_output`, `gvk_ciphertext` | `transact`, `bridge_out` (change notes), `bridge_in` (claimed notes), refunds (refund note and a zero leaf, with an empty output and a zero ciphertext) |
| `new_nullifier` | `new_nullifier_event` (`pool_gvk.rs`) | `NewNullifier` | `nullifier` (topic), `gvk_ciphertext` or null | `transact`, `bridge_out` |
| `bridge_out` | `bridge_out_event` (`pool_gvk/bridge.rs`) | `BridgeOut` | `bridge_message` (topic), `outbox_index`, `deadline_bucket`, `refund_commitment`, `refund_ciphertext`, `bridge_ciphertext`, `encrypted_refund`, `encrypted_bridge_message` | `bridge_out` |
| `bridge_in` | `bridge_in_event` | `BridgeIn` | `claim_nullifier` (topic), `remote_root` | `bridge_in` |
| `remote_root_posted` | `remote_root_posted_event` | `RemoteRootPosted` | `root` (topic) | root poster |
| `bridge_finalized` | `bridge_finalized_event` | `BridgeFinalized` | `bridge_message` (topic) | refund attester (claimed message) |
| `bridge_refunded` | `bridge_refunded_event` | `BridgeRefunded` | `bridge_message` (topic), `refund_commitment`, `index` | refund attester (expired message) |
| `liquidity_added` | `liquidity_added_event` | `LiquidityAdded` | `from` (topic), `amount` | admin |
| `deposit_pause_changed` | `deposit_pause_changed` (`pool-core/src/events.rs`) | `DepositPauseChanged` | `paused` | admin |
| `deposit_pause_repeated` | `deposit_pause_repeated` (`pool-core/src/events.rs`) | `DepositPauseRepeated` | `paused` | admin |
| `admin_transfer_proposed` | `admin_transfer_proposed` (`soroban-utils/src/utils.rs`) | `AdminTransferProposed` | `admin`, `pending_admin` | admin |
| `admin_transfer_cancelled` | `admin_transfer_cancelled` | `AdminTransferCancelled` | `admin`, `pending_admin` | admin |
| `admin_transfer_accepted` | `admin_transfer_accepted` | `AdminTransferAccepted` | `old_admin`, `new_admin` | new admin |
| `asp_membership_updated` | `asp_membership_updated` (`pool-core/src/events.rs`) | — | `old_tree`, `new_tree` | admin (Stellar only) |
| `asp_non_membership_updated` | `asp_non_membership_updated` | — | `old_tree`, `new_tree` | admin (Stellar only) |

Normalisation:

- A Global View Key ciphertext is `{ rx, ry, c1, c2, c3 }`. It is `null` when
  absent: Stellar's `None`, Ethereum's `hasGvkCiphertext = false`, and the
  all-zero ciphertext of refund notes.
- An event of an unknown kind is stored with its raw payload and the name it
  came with, served by `/events`, and logged once: a contract upgrade never
  stops ingestion.
- Only events of successful transactions are stored (Stellar RPC already
  returns only those; the data-lake decoder must skip failed transactions).

## Ingestion

Both ingesters follow the same rules:

1. **Sequential.** Each chain has a cursor: the next ledger or block to read.
   Events are written in chain order, so the database-wide sequence number
   `seq` (one counter for both chains, the `events` primary key) is chain
   order within each chain too.
2. **Atomic.** A batch of events, the rows derived from them and the new
   cursor are written in one SQLite transaction.
3. **Idempotent.** Every event has a natural key (chain, ledger or block,
   transaction position, event position); writing it twice is a no-op.
4. **Never skip.** If no source covers the next ledger or block, the
   ingester stops advancing, retries with backoff (1 s doubling to 60 s) and
   reports the stall in `/v1/status`.
5. **Verified.** After each catch-up, the roots of the note tree and the
   outbox tree rebuilt from the stored events are checked against the pool:
   the note-tree root must be a known root (`is_known_root` on Stellar,
   `isKnownRoot` on Ethereum, which keep the last 90 roots), and the outbox
   root must equal `get_outbox_root` / `getOutboxRoot` whenever the rebuilt
   outbox holds `outbox_next_index` / `outboxNextIndex` leaves (if the chain
   already has more, the check runs again after the next batch; Ethereum is
   read at the cursor's block). A mismatch means missing or extra events: the
   ingester logs it, marks the chain `unverified` in `/v1/status`, and keeps
   serving (the app then falls back, see below).

### Stellar (task 1.2)

Two sources, chosen per ledger range:

- **Stellar RPC `getEvents`** (`deployments.json` `rpcUrl`) for ledgers inside
  its window (`oldestLedger` from `getHealth`, plus a safety margin of 1,000
  ledgers, about 1.4 hours). Filter on the pool contract, pages of 200, the
  paging logic already in `apps/frontend/src/lib/stellar.ts` (a short page is
  not the end: stop when the cursor no longer advances). The RPC paging
  cursor is stored with the ledger cursor so a restart inside the window
  resumes exactly. A page can end inside a ledger: `next` then stays at that
  ledger (re-reading it is idempotent) and `indexedTo` is the ledger before
  it, so a resume from the data lake never skips the rest of a ledger.
- **The public Stellar ledger data lake** for ledgers older than the window:
  SDF's ledger close meta for every testnet ledger, published through AWS Open
  Data at
  `https://aws-public-blockchain.s3.us-east-2.amazonaws.com/v1.1/stellar/ledgers/testnet/2025-12-18/`
  (one zstd-compressed XDR `LedgerCloseMetaBatch` per ledger, Galexie layout;
  its `.config.json` names the network passphrase, which the ingester checks).
  On 2026-12-09 it held every ledger from before the pool's deploy ledger up to
  the current one. The ingester decodes each transaction's meta with the
  Stellar SDK's XDR types, keeps the successful transactions' contract events
  of the pool, and builds the same event id as RPC. The dated folder is the
  current testnet's: it changes at each testnet reset, which also wipes the
  pools, so it is a setting (`ZKROSS_STELLAR_ARCHIVE_URL`).

The first run reads the data lake from the deploy ledger to the RPC window,
then RPC. About 650,000 ledgers separated the deploy ledger from the RPC
window on 2026-12-09, at 25 to 45 KB per file: a one-time download of tens of
gigabytes, streamed and discarded (only the pool's events are kept), resumable
from the cursor. **Measured by task 1.2:** 96 files in flight and batches of
512 ledgers give about 75 ledgers per second from a home connection, so the
first catch-up takes about 2.5 hours; no faster first pass was added. Stopping
the process and starting it again continues from the last batch.

The data-lake decoder and the RPC must give identical rows: both feed the same
`canonicalize` function, and `datalake-source.test.ts` checks, on a recorded
ledger both sources cover, that the event ids, transaction positions, close
times and canonical rows (raw XDR included) are the same. The pool had no event
inside the RPC window when this was written, so that test uses the USDC
contract's events in ledger 6159004; a second test decodes a real pool ledger
(5390848). Event ids are `<toid>-<index>` with the toid of
`(ledger, transaction apply position, 0)` and the index within the
operation's events, which matches RPC on every ledger checked.

Transaction details (sender and USDC movements, used by the Admin view) come
from Horizon (`/transactions/{hash}/operations`), which keeps full testnet
history (`history_elder_ledger` 128 on 2026-12-09); the ledger close time
comes with the events. They are fetched once per transaction and stored.

Stellar ledgers are final once closed: no reorg handling.

### Sepolia (task 1.3)

- `eth_getLogs` on the pool address from `deployBlock` (`deployments.json`),
  in chunks of 50,000 blocks, all the pool's logs in one request, decoded with
  the events of `ShieldedPool.sol` (`ethereum/abi.ts`) into the canonical rows
  of `ethereum/events.ts`; an unknown topic is stored with its raw payload. A
  request answered "beyond current head" (a node a block behind) is retried
  after a pause, and one answered "rate limit" after 1 s doubling to 32 s; any
  other failure stalls the ingester, which retries the same blocks with the
  backoff of rule 4. RPC URL: `SEPOLIA_RPC_URL` (already used by
  `services/bridge`), default `https://sepolia.gateway.tenderly.co`, which
  keeps logs from the deploy block (publicnode prunes them).
- The ingester reads up to the head, so the app sees a new note within
  seconds, and handles reorgs. When a batch ends above the `finalized` block,
  it records the hash of the batch's last block in `block_hashes` (read before
  and after the logs, so both belong to one chain; a mismatch fails the batch).
  Because each request may reach another node behind a gateway, the logs of
  that block must also carry the same block hash (`blockHash` of the log), or
  the batch fails and is read again.
  A node that cannot serve a recorded block yet (a gateway a block behind)
  is not a reorg: the poll fails, nothing is rolled back, and the retry
  comes after the backoff. Each poll first compares the recorded hashes with
  the chain's, highest first: at the first one that still matches, everything below it is
  unchanged, and the blocks above it are rolled back: their events, derived
  rows, transactions and hashes are deleted and the cursor moves back, in one
  transaction. If none matches, the rollback goes back to just after
  `finalized`, which cannot reorg. Hashes at or below `finalized` are pruned.
  Each rollback increments `reorgs.ethereum` in `meta`, which `/v1/status`
  will report (task 1.4); paging by `seq` only moves forward and cannot report
  deleted rows, so a client that reads incrementally (the refund attester
  later) must re-read from the start when that counter changes. Today's app
  re-reads whole lists and is not affected.
- Transaction details (sender, block time, USDC `Transfer` logs of the pool's
  transaction) come from the transaction, its receipt and its block, fetched
  once per transaction (three transactions at a time, so at most six requests
  in flight, to stay under the gateway's rate limit) and stored, as `eth.txDetails` does today.
- **Measured by task 1.3** against Sepolia through Tenderly: a first catch-up
  from the deploy block (11,994,639) to the head (about 12.3 million, six
  chunks of 50,000 blocks) took a few seconds; the pool's last event is in
  block 12,007,329.

### Polling

The Stellar ingester polls every 5 seconds (a ledger closes about every 5
seconds), the Sepolia ingester every 12 seconds (one block). A catch-up runs
batches back to back until it reaches the head.

## Tables

`events` is the source of truth; every other table is derived from it, in the
same transaction, and `npm run indexer -- --rebuild` recomputes them from
`events`. Schema changes are numbered SQL migrations in
`services/indexer/src/migrations/`, recorded in `meta`.

Encodings in the database: 32-byte values (commitments, nullifiers, roots,
bridge messages) are `0x`-prefixed lowercase hex of 64 digits; byte strings
are `0x` hex; amounts and deadline buckets are decimal text (they can exceed
2^53); `chain` is `stellar` or `ethereum`, the app's `NetworkId`.

| Table | Columns | Key |
| --- | --- | --- |
| `meta` | `key`, `value`: schema version; per chain the network (Stellar passphrase, Sepolia chain ID), pool address and deploy ledger or block the database was built for | `key` |
| `cursors` | `chain`, `next` (next ledger or block to read), `rpc_cursor` (Stellar paging cursor), `verified_at`, `verified` (root check result), `updated_at` | `chain` |
| `block_hashes` | `chain`, `number`, `hash` (Sepolia blocks above `finalized` only) | (`chain`, `number`) |
| `transactions` | `chain`, `hash`, `ledger` (ledger or block), `position` (index in the ledger or block), `time` (ms since 1970), `sender`, `usdc` (JSON list of `{from, to, amount}` USDC movements) | (`chain`, `hash`) |
| `events` | `seq` (integer, one database-wide counter), `chain`, `id` (Stellar RPC event id; Ethereum `block-txIndex-logIndex`), `ledger`, `tx_hash`, `name` (canonical), `data` (JSON of the canonical fields), `raw` (Stellar: JSON `{topics, value}` of base64 XDR ScVals; Ethereum log topics and data) | `seq`; unique (`chain`, `id`) |
| `notes` | `chain`, `leaf_index`, `commitment`, `encrypted_output`, `gvk_ciphertext`, `seq` | (`chain`, `leaf_index`) |
| `nullifiers` | `chain`, `nullifier`, `gvk_ciphertext`, `seq` | (`chain`, `nullifier`) |
| `bridge_outs` | `chain`, `bridge_message`, `outbox_index`, `deadline_bucket`, `refund_commitment`, `refund_ciphertext`, `bridge_ciphertext`, `encrypted_refund`, `encrypted_bridge_message`, `seq` | (`chain`, `bridge_message`); unique (`chain`, `outbox_index`) |
| `bridge_ins` | `chain`, `claim_nullifier`, `remote_root`, `seq` | (`chain`, `claim_nullifier`) |
| `settlements` | `chain`, `bridge_message`, `status` (`finalized` or `refunded`), `refund_commitment`, `refund_index`, `seq` | (`chain`, `bridge_message`) |
| `remote_roots` | `chain`, `root`, `seq` | (`chain`, `root`) |
| `liquidity` | `chain`, `seq`, `from`, `amount` | `seq` |

The database refuses to start if `meta` names another network, pool or deploy
point than `deployments.json`: after a redeploy, point `ZKROSS_INDEXER_DB` at
a new file (or delete the old one) and let it rebuild.

Merkle trees are not stored: at start the indexer rebuilds both trees of each
chain in memory from `notes` and `bridge_outs` (outbox leaves are the pairs
`(C, 0)` of `SPEC.md` B6), and appends to them as events arrive. Hashing uses
the same Poseidon2 and tree as the prover (SPP's Merkle tree, depth 20,
`protocol.levels`), through the `zkross-prover` WebAssembly module the
frontend tests already load in Node (`apps/frontend/src/lib/zk/poseidon-wasm.test.ts`).
That module is staged in `apps/frontend/public/zk/` by
`bash scripts/build/stage-zk.sh`, so the indexer needs that step too (or a
built prover package, if task 1.4 adds one); it refuses to start, with that
command in its error, when the module is missing.

## HTTP API (task 1.4)

Read-only JSON over HTTP, `GET` only. `:chain` is `stellar` or `ethereum`.
Encodings as in the database. Every list is paged by `seq`:
`?after=<seq>&limit=<n>` (default 500, maximum 1,000), answered as
`{ "items": [...], "next": <seq or null>, "indexedTo": { "ledger": n, "time": ms } }`,
where `indexedTo` is the last ledger or block fully ingested; `next` is null
once the last item is returned.

| Route | Answer | Used by |
| --- | --- | --- |
| `GET /health` | `{ "ok": true }` while both ingesters ran within the last 2 minutes, else HTTP 503 with the reason | monitoring (task 3.2), `scripts/dev.sh` |
| `GET /v1/status` | per chain: `indexedTo`, chain head seen, `lag` (ledgers or blocks), `verified` and `verifiedAt`, `reorgs` (Sepolia rollbacks so far), counts of notes and bridge outs, the source in use (`data-lake`, `rpc`), last error | the app (fallback decision), the Admin view header |
| `GET /v1/:chain/events` | every event: `seq`, `id`, `ledger`, `txHash`, `time`, `name`, `data` | debugging, other clients |
| `GET /v1/:chain/transactions` | every transaction touching the pool, oldest first: `hash`, `ledger`, `time`, `sender`, `usdc`, and its `events` (as above) | Admin view (`admin-ledger.ts` `loadLedger`, replacing `poolEvents`/`allPoolLogs` and the per-transaction `txDetails` calls) |
| `GET /v1/:chain/notes` | `index`, `commitment`, `encryptedOutput`, `gvkCiphertext`, `txHash`, `ledger` | recovery (`publishedNotes`), proofs (`noteLeaves`) |
| `GET /v1/:chain/bridge-outs` | `bridgeMessage`, `outboxIndex`, `deadlineBucket`, `refundCommitment`, `encryptedRefund`, `encryptedBridgeMessage`, `refundCiphertext`, `bridgeCiphertext`, `txHash`, `ledger` | recovery (`publishedBridgeOuts`), proofs (`outboxLeaves`), refund attester later |
| `GET /v1/:chain/trees/notes?count=<n>` | `{ count, root, leaves }` for the first `count` leaves (default: all) | proofs (`noteLeaves`; the prover takes the whole leaf list today) |
| `GET /v1/:chain/trees/notes/paths/:index?count=<n>` | `{ index, leaf, root, count, siblings }` (20 siblings, leaf to root) under the first `count` leaves | clients that prove from a path instead of every leaf; the test of task 1.4 |
| `GET /v1/:chain/trees/outbox?count=<n>` | as for notes, over the outbox tree | claims (`outboxLeaves`, `knownPrefix` in `bridge-flow.ts`) |
| `GET /v1/:chain/trees/outbox/paths/:index?count=<n>` | as for notes; `count` is the prefix whose root the other chain knows | claims |
| `GET /v1/:chain/liquidity` | `{ total }`, the sum of `liquidity_added` amounts | Liquidity page (`liquidityAdded`) |

Errors are `{ "error": "<message>" }` with HTTP 400 (bad parameter), 404
(unknown route or index) or 503 (chain not yet indexed). Live contract state
(`isSpent`, `isClaimed`, `bridgeStatus`, roots, balances) is **not** served:
the app keeps reading it from the chain, where it never expires.

There is deliberately no per-user route (no "notes of key X"): every client
downloads the same public lists and trial-decrypts them locally, so the
indexer never learns which notes belong to whom.

Task 1.4 records the final shapes here, with one example answer per route.

## How the app uses it, and falls back to RPC (tasks 1.5, 1.6)

- **Setting.** `VITE_INDEXER_URL`, the indexer's base URL, read in
  `apps/frontend/src/lib/config.ts`. Unset means today's behaviour: RPC only.
- **One switch point.** The history reads of the `Pool` interface in
  `pools.ts` (`noteLeaves`, `outboxLeaves`, `publishedNotes`,
  `publishedBridgeOuts`, `liquidityAdded`) and `loadLedger` in
  `admin-ledger.ts` go through a new `lib/indexer.ts`. The flows that call
  them (`recovery.ts`, `bridge-flow.ts`, `balance-flow.ts`) do not change.
- **Archive plus tail.** The app reads the indexer's lists up to its
  `indexedTo`, then reads the few ledgers or blocks after it from RPC and
  appends them, removing duplicates by the keys each list returns: `index`
  for notes, `outboxIndex` for bridge outs, `hash` for transactions, `id` for
  events. A note that landed seconds
  ago is therefore found even if the indexer lags a little.
- **Fallback.** The app uses RPC alone, as today, when the indexer does not
  answer within 5 seconds, answers an error, reports the chain `unverified`, or
  lags more than 720 Stellar ledgers or 300 Sepolia blocks (about an hour).
  On Stellar, the RPC read then starts at `max(deployLedger, oldestLedger)`
  instead of failing, and the page says history is limited to the last 7
  days: recovery and the Admin view may be partial, and a Stellar proof fails
  with a clear message because its leaves are incomplete.
- **Checks.** Before building a proof, the app checks that the root of the
  leaves it got is a known root of the pool (a new `isKnownRoot` read in
  `pools.ts`: `is_known_root` on Stellar, `isKnownRoot` on Ethereum). On
  Sepolia a stale or wrong indexer then costs a retry from RPC, never a failed
  transaction. On Stellar past the RPC window there is nothing to retry from:
  the proof cannot be built until the indexer is fixed, and the app says so
  instead of retrying RPC. Recovery and the Admin view run the same check on
  the commitments of the `notes` list they received (rebuilt root must be a
  known root) and on the `bridge-outs` list (rebuilt outbox root checked like
  claims), and warn when it fails. Recovery already trusts a note only if it
  opens its commitment under the user's key; claims already check outbox
  roots with `isKnownRemoteRoot`.
- **Admin view.** It shows where its data came from ("indexer, up to ledger
  n" or "RPC, last 7 days only").

## Where it runs (task 1.7)

**Now: on the user's machine**, as a long-running local process.

- Start: `npm run indexer` at the repository root (a root script running
  `services/indexer`, which joins the root npm workspaces so that `npm install`
  installs it). Task 1.7 also starts it from `npm start` (`scripts/dev.sh`),
  with its output prefixed `[indexer]`, and documents both in the README.
- It listens on `127.0.0.1:8790` by default and keeps its database in
  `services/indexer/data/indexer.sqlite` (git-ignored). It needs no `.env`
  key.
- Stopping it (Ctrl+C, closing the laptop, a reboot) is safe: on the next
  start it resumes from its cursors. A machine off for more than 7 days only
  means the Stellar catch-up reads the data lake instead of RPC.
- To keep it running in the background, task 1.7 may add an optional
  `launchd` agent (macOS) or `systemd --user` unit (Linux, WSL2) that runs the
  same command. The plain command stays the documented way.
- The locally run site (`http://127.0.0.1:5173`) is pointed at it with
  `VITE_INDEXER_URL=http://127.0.0.1:8790`, which `scripts/dev.sh` sets when it
  starts the indexer.

Settings (environment variables, added to `.env.example` by the task that
reads them):

| Variable | Default | Meaning |
| --- | --- | --- |
| `ZKROSS_INDEXER_HOST` | `127.0.0.1` | Address the HTTP server binds |
| `ZKROSS_INDEXER_PORT` | `8790` | Its port (the relayer uses 8788) |
| `ZKROSS_INDEXER_DB` | `services/indexer/data/indexer.sqlite` | Database file |
| `ZKROSS_INDEXER_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | Origins allowed by CORS |
| `ZKROSS_INDEXER_RATE` | `120` | Requests per minute per IP |
| `ZKROSS_INDEXER_TRUST_PROXY` | unset | `1` behind Caddy or a tunnel: the client IP for the rate limit is then read from the first `X-Forwarded-For` address, as the relayer's `ZKROSS_RELAYER_TRUST_PROXY` does (Cloudflare Tunnel sets it); unset, the header is ignored |
| `ZKROSS_STELLAR_ARCHIVE_URL` | the AWS data-lake folder above | Stellar ledger data lake |
| `SEPOLIA_RPC_URL` | `https://sepolia.gateway.tenderly.co` | Sepolia RPC with full log history (shared with `services/bridge`); read today by the indexer |
| `VITE_INDEXER_URL` | unset (RPC only) | Frontend: the indexer's base URL |

### Portable to the VM later (task 3.1)

Nothing in the indexer depends on the user's machine:

- configuration is environment variables only, with `deployments.json` for
  addresses, as in `services/bridge`;
- the database is one file: copy it to the VM, or let the VM rebuild it from
  the chains (the data-lake backfill makes a rebuild independent of the RPC
  window);
- the prover module must be staged there too (`bash scripts/build/stage-zk.sh`);
- on the VM it runs under systemd like `zkross-bridge`
  (`scripts/deploy/server-setup.sh` gains a `zkross-indexer` unit), behind the
  same Caddy as the relayer, for example on `/indexer/*` or its own host name,
  over HTTPS, with `ZKROSS_INDEXER_ORIGINS` set to the site's address and
  `ZKROSS_INDEXER_TRUST_PROXY=1`. That
  public API URL is the M3 deliverable.

### A public URL from the user's machine, only if needed

Not needed for M1: the locally run site and the indexer are on the same
machine. A public URL would be needed only to let the hosted site
(Cloudflare Pages) or other people read the indexer before the VM exists.

If so, and **only with the user's explicit go-ahead** (it exposes a process
on their machine to the internet), a tunnel:

- **Cloudflare Tunnel**: `cloudflared tunnel --url http://127.0.0.1:8790`
  gives a temporary `https://<random>.trycloudflare.com` address without an
  account; a named tunnel on the user's Cloudflare account gives a stable
  one. No port is opened on the router.
- Alternatively Tailscale Funnel, with the user's Tailscale account.

Before exposing it: keep the indexer bound to `127.0.0.1` (only the tunnel
reaches it), set `ZKROSS_INDEXER_ORIGINS` to the hosted site's address, keep
the rate limit on with `ZKROSS_INDEXER_TRUST_PROXY=1` (otherwise every
request arrives from `127.0.0.1` and shares one bucket), and remember the URL stops working whenever the machine
sleeps. The indexer serves only public chain data and holds no key, which
limits what exposure risks, but it is still a public endpoint on a personal
machine: the VM (M3) is the lasting answer.

## Trust and privacy

- The indexer serves public chain data only: commitments, nullifiers,
  encrypted outputs and Global View Key ciphertexts as the pools emitted them.
  It never receives a note key, a Global View Key private key, a wallet
  address of the user, or anything decrypted; the Admin view decrypts in the
  browser as it does today.
- It cannot move funds or forge notes: proofs are checked on-chain, recovery
  checks every note against its commitment, and the app checks roots before
  proving. A lying or broken indexer can only withhold, alter or delay data.
- What the checks detect: a missing, extra or changed commitment or bridge
  message (the rebuilt roots stop matching the chain's), in proofs, recovery
  and the Admin view.
- What they do not detect: an encrypted output or encrypted bridge payload
  that is blanked or altered while its commitment is kept. Recovery then
  cannot open that note and silently restores a smaller balance, since "not
  decryptable" looks like "not mine". Likewise the Admin view cannot detect
  altered Global View Key ciphertexts, transaction details (sender, USDC
  movements, time) or non-tree events (nullifiers, claims, settlements,
  root posts, liquidity, admin events) that are dropped. On Sepolia and inside
  the Stellar RPC window these can be cross-checked against RPC; on Stellar
  past the window they rest on trusting the indexer the user runs. This is an
  accepted risk for M1, recorded here for the M2 threat model (task 2.1).
- It can see which IP addresses read it and when, like any RPC the app uses
  today; it serves the same lists to everyone and has no per-user route.
- No secrets, no admin routes, no writes over HTTP; CORS limited to the
  site's origins and a per-IP rate limit, as for the relayer.

## Other readers, after M1

- The **refund attester** (`services/bridge/src/refund-attester.ts`) lists
  Stellar bridge outs with `getEvents` from the deploy ledger, which fails for
  the same reason as the app. It can read `/v1/stellar/bridge-outs` and
  `/v1/ethereum/bridge-outs` instead; not part of an M1 task.
- The **root poster** reads only current contract state (roots, outbox
  counts) and does not need the indexer.
