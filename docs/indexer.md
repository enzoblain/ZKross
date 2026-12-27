# Indexer design

Design of the persistent indexer of milestone M1 (Instawards Deliverable 1).
It is the contract for tasks 1.2 to 1.7 of [`roadmap.md`](roadmap.md): they
implement it and update this document where the code ends up differing.

**Status.** Tasks 1.2 to 1.4 are done: `services/indexer/` ingests the
Stellar pool's events (data lake, then RPC) and the Sepolia pool's logs into
SQLite, rebuilds both trees of each pool, checks them against the pools after
each catch-up (Ingestion rule 5) and serves the read-only HTTP API below; run
it with `npm run indexer`. "Recover from chain" reads it since task 1.5 and
the Admin view since task 1.6; task 1.7 documents the local run ("Where it
runs") and its background agent. Where the code differs from the
design, the text now says so.

## Why

Every reader of pool history today rebuilds it from public RPC, in the
browser or in the services:

| Reader | Code | What it reads |
| --- | --- | --- |
| Proofs (deposit, transfer, withdraw, bridge out, claim) | `apps/frontend/src/lib/bridge-flow.ts`, `balance-flow.ts` through `pools.ts` | every note-tree leaf (`noteLeaves`), every outbox leaf (`outboxLeaves`) |
| "Recover from chain" | `apps/frontend/src/lib/recovery.ts` | every note with its encrypted output (`publishedNotes`), every bridge out with its encrypted payloads (`publishedBridgeOuts`) |
| Admin view | `apps/frontend/src/lib/admin-ledger.ts` | every pool event of both chains, plus each transaction's sender, time and USDC movements (Horizon, Sepolia receipts) |
| Liquidity page | `apps/frontend/src/pages/liquidity-page.tsx` | every `LiquidityAdded` event |
| Refund attester | `services/bridge/src/refund-attester.ts` | every bridge out of both pools (from the indexer since task 2.6) |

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
  `docs/versions.md`).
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
  Node.js 20 (`docs/versions.md`), and `node:sqlite` needs Node.js 22.13 or later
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
| `root_poster_updated` | — | `RootPosterUpdated` | `old_root_poster`, `new_root_poster` | admin (Ethereum pool from the next deployment) |
| `attester_updated` | — | `AttesterUpdated` | `old_attester`, `new_attester` | admin (Ethereum pool from the next deployment) |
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
   reports the stall in `/v1/status`. Every request has a 30-second deadline
   (`http.ts`: data lake, Horizon, Stellar RPC, Sepolia RPC), so a request
   hanging on a dead connection after a network change becomes a retried
   failure instead of a silent, permanent stall. Errors are stored, logged
   and served with their URLs replaced by `<url>`, since an RPC URL may hold
   an API key.
5. **Verified.** After each catch-up, the roots of the note tree and the
   outbox tree rebuilt from the stored events are checked against the pool:
   the note-tree root must be a known root (`is_known_root` on Stellar,
   `isKnownRoot` on Ethereum, which keep the last 90 roots), and the outbox
   root must equal `get_outbox_root` / `getOutboxRoot` whenever the rebuilt
   outbox holds `outbox_next_index` / `outboxNextIndex` leaves. A pool with
   more outbox leaves is a mismatch (a missing bridge out) unless it was read
   at a ledger the indexer has not ingested yet: then the check runs again
   after the next batch. Ethereum is read at the last ingested block, so it
   is never ahead there; Stellar is read by simulation at the latest ledger
   (the only state Soroban serves), and the simulation's ledger decides. A mismatch means missing or extra
   events: the ingester logs it, writes `verified = 0` in `cursors`, reports
   `"verified": false` in `/v1/status`, and keeps serving (the app then falls
   back, see below). A match writes `verified = 1`; both write `verified_at`.
   **As built (task 1.4):** the check is `verify.ts` (`RootChecker`), run by
   the ingestion loop after a step that found nothing new. It is skipped when
   neither root changed since a conclusive check less than 10 minutes old, so
   an idle chain is re-read every 10 minutes, not every poll. A leaf index
   missing from the database (a gap) fails the check. A failure to read the
   pool (RPC down) or to rebuild a tree is logged and shown as `checkError`
   in `/v1/status`; ingestion goes on and the check runs again after the next
   catch-up.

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
  in chunks of 1,000 blocks (Tenderly answers at most 1,400 per request
  without an access key), all the pool's logs in one request, decoded with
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
  reports; paging by `seq` only moves forward and cannot report
  deleted rows, so a client that reads incrementally (the refund attester
  later) must re-read from the start when that counter changes. Today's app
  re-reads whole lists and is not affected.
- Transaction details (sender, block time, USDC `Transfer` logs of the pool's
  transaction) come from the transaction, its receipt and its block, fetched
  once per transaction (three transactions at a time, so at most six requests
  in flight, to stay under the gateway's rate limit) and stored, as `eth.txDetails` does today.
- **Measured by task 1.3** against Sepolia through Tenderly: a first catch-up
  from the deploy block (11,994,639) to the head (about 12.3 million, six
  chunks of 50,000 blocks, before Tenderly's limit) took a few seconds; the
  pool's last event is in block 12,007,329. With chunks of 1,000 blocks the
  same range takes about 300 requests.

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
`(C, 0)` of `docs/spec.md` B6), and appends to them as events arrive
(`trees/chain-trees.ts`; when rows it used were rolled back by a Sepolia reorg,
it rebuilds that tree from scratch). The tree is SPP's (depth 20,
`protocol.levels` and `OUTBOX_LEVELS`; `compress` nodes; "XLM" empty leaf),
kept with every complete node so the root and path of any prefix cost one hash
per level (`trees/merkle.ts`). Rebuilding a tree of a few thousand leaves takes
well under a second.

**As built (task 1.4):** hashing is a TypeScript port of SPP's
`poseidon2_compress` (`trees/poseidon2.ts`, about 0.1 ms per hash), not the
`zkross-prover` WebAssembly module first planned here. The module exists only
after `bash scripts/build/stage-zk.sh` (a Rust and wasm-bindgen build), which
CI does not run, so the tree tests would have been skipped there, and the
indexer would have needed that build to start. The port reads its round
constants and zero hashes from
`contracts/ethereum/test/fixtures/spp/poseidon2_vectors.json`, the vector file
taken out of SPP's code that the Solidity port is generated from, so no
constant is copied by hand. `trees/merkle.test.ts` checks it against that
file's hashes and tree roots and against the outbox roots of the `docs/spec.md`
vectors; `trees/chain-trees.test.ts` checks that the trees rebuilt from each
pool's real events give its on-chain roots: the Sepolia pool's
(`fixtures/sepolia-trees.json`, with the roots it reported at block
12,304,622) and the Stellar pool's (`fixtures/stellar-trees.json`, with the
outbox root it reported at ledger 6,175,550 and the note root its
`is_known_root` accepted). `api.test.ts` checks that the Merkle path the API
serves for every Sepolia leaf rebuilds the on-chain root.

**Measured by task 1.4** on a full local run (2026-12-09 and 10): both
checks passed against the live pools, Sepolia at block 12,304,750 (108 notes,
36 outbox leaves) and Stellar at ledger 6,175,550 (82 notes, 20 outbox
leaves). Rebuilding both trees of both chains at start takes about 35 ms.
On a laptop, the Stellar catch-up only progresses while the machine is awake:
it pauses during sleep and resumes from its cursor.

## HTTP API (task 1.4)

Read-only JSON over HTTP, `GET` only (`api.ts`, reads in `queries.ts`).
`:chain` is `stellar` or `ethereum`. Encodings as in the database: 32-byte
values are `0x` and 64 lowercase hex digits, byte strings `0x` hex, amounts and
deadline buckets decimal text, Global View Key ciphertexts
`{ rx, ry, c1, c2, c3 }` or `null`, times milliseconds since 1970.

Every list is paged by `seq` (the database-wide event counter):
`?after=<seq>&limit=<n>` (`after` default 0, `limit` 1 to 1,000, default
500), answered as
`{ "items": [...], "next": <seq or null>, "indexedTo": { "ledger": n, "time": ms } }`.
Each item carries its `seq`; `next` is the `seq` to pass as `after` for the
next page, and null once the last item is returned. `indexedTo.ledger` is the
last ledger or block fully ingested; `indexedTo.time` is when the indexer
reached it (not the ledger's close time). Tree and liquidity answers carry the
same `indexedTo`.

| Route | Answer | Used by |
| --- | --- | --- |
| `GET /health` | `{ "ok": true }` while both ingesters finished a step within the last 2 minutes, else HTTP 503 with the reason | monitoring (task 3.2), `scripts/dev.sh` |
| `GET /v1/status` | per chain: `indexedTo`, `head` (chain head seen), `lag` (ledgers or blocks), `verified` and `verifiedAt`, `check` (the last root check), `checkError`, `reorgs` (Sepolia rollbacks so far), counts of `notes`, `bridgeOuts` and `events`, `source` (`data-lake` or `rpc`), `stalled`, `lastError`, `remoteRoots` (`{ posted, unmatched, pairedOutboxCount }`: the remote roots posted on this chain that are not the root of any whole-bridge-out prefix of the paired pool's indexed outbox; see "Remote-root check") | the app (fallback decision), the Admin view header, the root poster (`verified`), monitoring |
| `GET /v1/:chain/events` | every event: `seq`, `id`, `ledger`, `txHash`, `time` (null until the transaction's details are stored), `name`, `data` (the canonical fields of "Event kinds", snake case) | debugging, other clients |
| `GET /v1/:chain/transactions` | every transaction touching the pool, oldest first: `seq` (its first event's), `hash`, `ledger`, `time`, `sender`, `usdc` (`{from, to, amount}` list), and its `events` (as above) | Admin view (`admin-ledger.ts` `loadLedger`, replacing `poolEvents`/`allPoolLogs` and the per-transaction `txDetails` calls) |
| `GET /v1/:chain/notes` | `seq`, `index`, `commitment`, `encryptedOutput`, `gvkCiphertext`, `txHash`, `ledger` | recovery (`publishedNotes`), proofs (`noteLeaves`) |
| `GET /v1/:chain/bridge-outs` | `seq`, `bridgeMessage`, `outboxIndex`, `deadlineBucket`, `refundCommitment`, `encryptedRefund`, `encryptedBridgeMessage`, `refundCiphertext`, `bridgeCiphertext`, `settlement` (`finalized`, `refunded`, or null while pending), `txHash`, `ledger` | recovery (`publishedBridgeOuts`), proofs (`outboxLeaves`), refund attester, settlement audit |
| `GET /v1/:chain/trees/notes?count=<n>` | `{ count, root, leaves, indexedTo }` for the first `count` leaves (default: all) | proofs (`noteLeaves`; the prover takes the whole leaf list today) |
| `GET /v1/:chain/trees/notes/paths/:index?count=<n>` | `{ index, leaf, root, count, siblings, indexedTo }` (20 siblings, leaf level first) under the first `count` leaves | clients that prove from a path instead of every leaf |
| `GET /v1/:chain/trees/outbox?count=<n>` | as for notes, over the outbox tree (`C` at even indexes, `0` after each) | claims (`outboxLeaves`, `knownPrefix` in `bridge-flow.ts`) |
| `GET /v1/:chain/trees/outbox/paths/:index?count=<n>` | as for notes; `count` is the prefix whose root the other chain knows | claims |
| `GET /v1/:chain/liquidity` | `{ total, indexedTo }`, the sum of `liquidity_added` amounts in the pool's token units | Liquidity page (`liquidityAdded`) |

A path is checked by hashing up from the leaf: at height `l`, the node is
`compress(sibling, node)` when bit `l` of the index is 1, else
`compress(node, sibling)`; the result must be `root`.

Errors are `{ "error": "<message>" }` with HTTP 400 (bad parameter), 403
(browser origin not allowed), 404 (unknown route, a leaf index not below
`count`, or a `count` above the leaves indexed), 405 (not `GET`), 429 (rate
limit) or 503 (chain not yet indexed, or `/health` failing). Live contract
state (`isSpent`, `isClaimed`, `bridgeStatus`, roots, balances) is **not**
served: the app keeps reading it from the chain, where it never expires.

CORS answers only the origins in `ZKROSS_INDEXER_ORIGINS` (a request with
another `Origin` gets 403; scripts, which send none, are served). Each client
gets `ZKROSS_INDEXER_RATE` requests per minute: an IPv4 address, or an IPv6
/64 (one host usually owns a whole /64). With `ZKROSS_INDEXER_TRUST_PROXY=1`
the client is the **last** `X-Forwarded-For` address, the one the proxy
appended; earlier ones are written by the client and ignored. At most 10,000
clients are tracked at once (the oldest is forgotten past that), and expired
windows are dropped once a minute, so a client rotating addresses can neither
grow memory nor slow requests down.

There is deliberately no per-user route (no "notes of key X"): every client
downloads the same public lists and trial-decrypts them locally, so the
indexer never learns which notes belong to whom.

### Example answers

Real answers of a local run on 2026-12-09 and 10 (long values shortened with `…`).
The Stellar side was still reading the data lake, so its check had not run
yet.

`GET /v1/status`:

```json
{
  "stellar": {
    "indexedTo": { "ledger": 5821957, "time": 1796880567514 },
    "head": 6171382, "lag": 349425, "verified": null, "verifiedAt": null,
    "check": null, "checkError": null, "reorgs": 0,
    "notes": 82, "bridgeOuts": 10, "events": 178,
    "source": "data-lake", "stalled": false, "lastError": null
  },
  "ethereum": {
    "indexedTo": { "ledger": 12304750, "time": 1796852169329 },
    "head": 12304750, "lag": 0, "verified": true, "verifiedAt": 1796852170167,
    "check": {
      "verified": true, "at": 12304750, "time": 1796852170167,
      "notes": { "count": 108, "root": "0x0f06e5209e96ab45477dc890bce3dbaa7e9c16bfa7952c4d34de246c2d02b263", "known": true, "gap": null },
      "outbox": {
        "count": 36, "root": "0x2e23bdb0d404acd3b449a6487215ccaf7e20099292c956973d404ae3dd1f379d",
        "poolCount": 36, "poolRoot": "0x2e23bdb0d404acd3b449a6487215ccaf7e20099292c956973d404ae3dd1f379d",
        "match": true, "gap": null
      }
    },
    "checkError": null, "reorgs": 0, "notes": 108, "bridgeOuts": 18, "events": 234,
    "source": "rpc", "stalled": false, "lastError": null
  }
}
```

`GET /v1/ethereum/notes?limit=1`:

```json
{
  "items": [{
    "seq": 3, "index": 0,
    "commitment": "0x058d3279eeff9a08194492a8c49c8dd48a3639250888a494e3e5b2ee0ad82240",
    "encryptedOutput": "0x07…",
    "gvkCiphertext": { "rx": "0x0b6d…e01a", "ry": "0x0277…56a5", "c1": "0x22c2…00c6", "c2": "0x0c15…0f2c", "c3": "0x017f…ecb4" },
    "txHash": "0x5e78034a043807440cffa4003b60a4b90eeafe8c00b2e9287ee748d38af931ac", "ledger": 11994690
  }],
  "next": 3,
  "indexedTo": { "ledger": 12304750, "time": 1796852169329 }
}
```

`GET /v1/ethereum/bridge-outs?limit=1`:

```json
{
  "items": [{
    "seq": 25,
    "bridgeMessage": "0x1fed71498d8997558f56a8b906ffc66a681342181c062060d10c02774801abe6", "outboxIndex": 0,
    "deadlineBucket": "498055",
    "refundCommitment": "0x0a975d05bc5e2930d9df283c80a2e3a90e6c9351e62c0549587c1360fcb90f2d",
    "encryptedRefund": "0x05…", "encryptedBridgeMessage": "0x06…",
    "refundCiphertext": { "rx": "0x2adf…2a1d", "ry": "0x000d…78bb", "c1": "0x2787…8617", "c2": "0x1b33…29d0", "c3": "0x215e…6396" },
    "bridgeCiphertext": { "rx": "0x1f8a…6373", "ry": "0x0eda…eabc", "c1": "0x1e8d…1286", "c2": "0x14a7…64d3", "c3": "0x1787…ab52" },
    "txHash": "0x914bb9a3dbddda4a8477f8180934b2535b387fbaf4276442b95f90ad1da8cb6b", "ledger": 11994696
  }],
  "next": 25,
  "indexedTo": { "ledger": 12304750, "time": 1796852169329 }
}
```

`GET /v1/ethereum/events?limit=1`:

```json
{
  "items": [{
    "seq": 1, "id": "11994683-20-20", "ledger": 11994683,
    "txHash": "0x34c999ffde1cc462233d55da0982cf0f9da19cd2394c30789ac0b3a315dbb53d", "time": 1792977792000,
    "name": "liquidity_added", "data": { "from": "0xd044d13f2876Eea4DC1FD01fc44ea67c0b4989Fb", "amount": "20000000" }
  }],
  "next": 1,
  "indexedTo": { "ledger": 12304750, "time": 1796852169329 }
}
```

`GET /v1/ethereum/transactions?limit=1`:

```json
{
  "items": [{
    "seq": 1, "hash": "0x34c999ffde1cc462233d55da0982cf0f9da19cd2394c30789ac0b3a315dbb53d",
    "ledger": 11994683, "time": 1792977792000, "sender": "0xd044d13f2876eea4dc1fd01fc44ea67c0b4989fb",
    "usdc": [{ "from": "0xd044d13f2876Eea4DC1FD01fc44ea67c0b4989Fb", "to": "0xD8fbbCEeeeFb17a6970Eb7e920efb57fFDEe36F6", "amount": "20000000" }],
    "events": [{ "seq": 1, "id": "11994683-20-20", "name": "liquidity_added", "…": "as in /events" }]
  }],
  "next": 1,
  "indexedTo": { "ledger": 12304750, "time": 1796852169329 }
}
```

`GET /v1/ethereum/trees/notes`:

```json
{
  "count": 108,
  "root": "0x0f06e5209e96ab45477dc890bce3dbaa7e9c16bfa7952c4d34de246c2d02b263",
  "leaves": ["0x058d3279eeff9a08194492a8c49c8dd48a3639250888a494e3e5b2ee0ad82240", "0x29a537d71907702995ef4d87e8dee0b45302ddbeaa422cabe7f516920e27a55c", "… 108 in all"],
  "indexedTo": { "ledger": 12306866, "time": 1796879182095 }
}
```

`GET /v1/ethereum/trees/outbox/paths/0`:

```json
{
  "index": 0,
  "leaf": "0x1fed71498d8997558f56a8b906ffc66a681342181c062060d10c02774801abe6",
  "root": "0x2e23bdb0d404acd3b449a6487215ccaf7e20099292c956973d404ae3dd1f379d",
  "count": 36,
  "siblings": [
    "0x0000000000000000000000000000000000000000000000000000000000000000",
    "0x2a8045f44f943c4ca0b1c8b71ff475b10921258d2806a1fc4e169b70a51156e0",
    "0x2eaf468d997dacb4dbf2eb22133ec2e7b6a450a672cf7b06774284c6d30909f9",
    "… 20 in all"
  ],
  "indexedTo": { "ledger": 12306866, "time": 1796879182095 }
}
```

`GET /v1/ethereum/liquidity`:
`{ "total": "20000000", "indexedTo": { "ledger": 12304750, "time": 1796852169329 } }`

`GET /health`: `{ "ok": true }`, or HTTP 503
`{ "error": "no ingestion step finished in the last 2 minutes: stellar" }`.

## How the app uses it, and falls back to RPC (tasks 1.5, 1.6)

- **Setting.** `VITE_INDEXER_URL`, the indexer's base URL, read in
  `apps/frontend/src/lib/config.ts` (`indexerUrl`). Unset, it is
  `http://127.0.0.1:8790` (where the indexer runs on the user's machine) in
  development and `off` in a production build, so a hosted site never probes
  the visitor's loopback address; `off` means today's behaviour: RPC only.
- **Done in task 1.5.** The client is `lib/indexer.ts` (`indexerStatus`,
  `indexedHistory`, `IndexerUnavailable`), shared with task 1.6. The `Pool`
  interface gained `publishedHistory()` (notes and bridge outs, `source`,
  `limited`), built by `readHistory` in `pools.ts` as "archive plus tail";
  `publishedNotes` and `publishedBridgeOuts` now go through it, so
  `recovery.ts` (which reads `publishedHistory` once per chain) and
  `findPublishedNote` use the indexer. The page tells the user when only the
  last 7 days of a chain could be read. `noteLeaves` and `outboxLeaves` go
  through it too (since 2026-12-27): read from RPC alone, Stellar's leaves
  older than 7 days were missing and no proof could be built. They refuse an
  incomplete history. Still on RPC: `liquidityAdded`; the `isKnownRoot` check
  is not implemented.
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
- **Checks (design; the root check before a proof is not implemented).**
  Today a proof built on a wrong tree is refused by the pool, at the cost of a
  retry. As designed: before building a proof, the app checks that the root of the
  leaves it got is a known root of the pool (a new `isKnownRoot` read in
  `pools.ts`: `is_known_root` on Stellar, `isKnownRoot` on Ethereum). On
  Sepolia a stale or wrong indexer then costs a retry from RPC, never a failed
  transaction. On Stellar past the RPC window there is nothing to retry from:
  the proof cannot be built until the indexer is fixed, and the app says so
  instead of retrying RPC. Recovery and the Admin view run the same check on
  the commitments of the `notes` list they received (rebuilt root must be a
  known root) and on the `bridge-outs` list (rebuilt outbox root checked like
  claims), and warn when it fails. *Recovery today* does not rebuild roots
  (the browser prover has no tree function); it relies on the chain being
  `verified` by the indexer's own root check, refuses lists shorter than the counts `/v1/status` reports (read before and after them), a `notes` list whose
  `index` values have a gap or a `bridge-outs` list whose `outboxIndex`
  values are not 0, 2, 4…, and keeps its trial decryption. A tail read from RPC that has to start before RPC's oldest ledger sends the whole read to RPC instead. Recovery already trusts a note only if it
  opens its commitment under the user's key; claims already check outbox
  roots with `isKnownRemoteRoot`.
- **Admin view.** It reads each chain's `/v1/:chain/transactions` (events,
  sender, time and USDC movements in one list, `indexedTransactions` in
  `indexer.ts`), then the few ledgers or blocks after `indexedTo` from RPC,
  and falls back to RPC alone on the same conditions as recovery. It also
  refuses the list if its events do not add up to the `events` count of
  `/v1/status`, or if a transaction has no sender or time yet. It shows where
  each chain's data came from ("indexer, up to ledger n" or "RPC, last 7 days
  only") and, when Stellar had to be read from RPC alone, a warning that older
  transactions are missing. Rows read from the indexer and from RPC are
  identical: checked on Sepolia against the live pool.

## Where it runs (task 1.7)

**Now: on the user's machine**, as a long-running local process.

- **Foreground:** `npm run indexer` at the repository root (a root script
  running `services/indexer`, which joins the root npm workspaces so that
  `npm install` installs it). `npm start` (`scripts/dev.sh`) also starts it,
  output prefixed `[indexer]`, and starts the site with
  `VITE_INDEXER_URL=http://127.0.0.1:8790`. If an indexer already answers on
  its port (the background agent below), `npm start` reuses it instead of
  starting a second one. Ctrl+C stops it.
- **Background (macOS), one command:**

  ```sh
  bash scripts/indexer/launchd.sh install     # write the launchd agent and start it
  bash scripts/indexer/launchd.sh status      # loaded? answering? where are the logs
  bash scripts/indexer/launchd.sh uninstall   # stop it and remove the agent
  ```

  The agent (`com.zkross.indexer`, in `~/Library/LaunchAgents/`) runs
  `node --import tsx src/main.ts` from this checkout: it starts at login,
  restarts 15 s after a crash, and survives closing the terminal. The
  database is kept by `uninstall`. `install` writes into the agent the
  settings below that are set in the shell running it (for example
  `SEPOLIA_RPC_URL=… bash scripts/indexer/launchd.sh install`); run it again to
  change them. Add `--dry-run` to print what would be done without changing
  anything. If the checkout moves, or Node is upgraded to another path, run
  `install` again. On Linux or WSL2 use a `systemd --user` unit running the
  same command.
- It listens on `127.0.0.1:8790` by default. **Where things live:**
  database `services/indexer/data/indexer.sqlite` (git-ignored; it holds the
  cursors, so there is nothing else to save), logs
  `~/Library/Logs/zkross-indexer/indexer.log` (the agent) or the terminal
  (foreground). It needs no `.env` key. `tail -f` the log to follow catch-up.
- **Restart and reboot are safe:** on the next start it resumes from its
  cursors, with no re-ingestion. A machine off for more than 7 days only
  means the Stellar catch-up reads the data lake instead of RPC. Do not run
  the foreground and the agent on the same database; `install` refuses when
  the port is already taken by another program.
- **Pointing the app at it.** `npm start` already does. Running the site
  another way, set `VITE_INDEXER_URL=http://127.0.0.1:8790` (the default when
  unset). Check the indexer answers with `curl http://127.0.0.1:8790/v1/status`
  (`verified: true` on both chains and `lag` near 0 when caught up); the
  Admin view then shows "indexer, up to ledger n".
- If it exits at start with "Could not locate the bindings file", npm blocked
  the install script of `better-sqlite3`: run
  `npm rebuild better-sqlite3` (approve the package with
  `npm install-scripts approve better-sqlite3` if npm asks), then
  `install` again.
- A first start on an empty database backfills Stellar from the data lake and
  Sepolia from its deploy block: minutes, not instant; the app falls back to
  RPC meanwhile.

Settings (environment variables; the indexer's are all read and listed in
`.env.example`, `VITE_INDEXER_URL` comes with task 1.5):

| Variable | Default | Meaning |
| --- | --- | --- |
| `ZKROSS_INDEXER_HOST` | `127.0.0.1` | Address the HTTP server binds |
| `ZKROSS_INDEXER_PORT` | `8790` | Its port (the relayer uses 8788) |
| `ZKROSS_INDEXER_DB` | `services/indexer/data/indexer.sqlite` | Database file |
| `ZKROSS_INDEXER_ORIGINS` | `http://127.0.0.1:5173,http://localhost:5173` | Origins allowed by CORS |
| `ZKROSS_INDEXER_RATE` | `120` | Requests per minute per IP |
| `ZKROSS_INDEXER_TRUST_PROXY` | unset | `1` behind Caddy or a tunnel: the client IP for the rate limit is then read from the last `X-Forwarded-For` address, the one the proxy appended (Cloudflare Tunnel sets it); unset, the header is ignored |
| `ZKROSS_STELLAR_ARCHIVE_URL` | the AWS data-lake folder above | Stellar ledger data lake |
| `SEPOLIA_RPC_URL` | `https://sepolia.gateway.tenderly.co` | Sepolia RPC with full log history (shared with `services/bridge`), also used for the root check |
| `VITE_INDEXER_URL` | unset (RPC only) | Frontend: the indexer's base URL |

### Portable to the VM later (task 3.1)

Nothing in the indexer depends on the user's machine:

- configuration is environment variables only, with `deployments.json` for
  addresses, as in `services/bridge`;
- the database is one file: copy it to the VM, or let the VM rebuild it from
  the chains (the data-lake backfill makes a rebuild independent of the RPC
  window);
- the Poseidon2 constants come from the repository
  (`contracts/ethereum/test/fixtures/spp/poseidon2_vectors.json`): run it from
  a checkout, as for the other services;
- on the VM it runs under systemd like `zkross-bridge`
  (`scripts/deploy/server-setup.sh` gains a `zkross-indexer` unit), behind the
  same Caddy as the relayer, for example on `/indexer/*` or its own host name,
  over HTTPS, with `ZKROSS_INDEXER_ORIGINS` set to the site's address and
  `ZKROSS_INDEXER_TRUST_PROXY=1`. That
  public API URL is the M3 deliverable. Done in task 3.1:
  `ZKROSS_SETUP_INDEXER=1 bash scripts/deploy/server-setup.sh <site origin>`
  installs that unit and serves it at `https://<relayer host>/indexer`, and
  the site takes the address from the `VITE_INDEXER_URL` repository variable
  (`docs/deployment.md`).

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
  checks every note against its commitment, and a proof on a wrong tree is
  refused by the pool. A lying or broken indexer can only withhold, alter or delay data.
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
  the unsettled bridge outs of both pools from `/v1/:chain/bridge-outs`
  (task 2.6, threat model F-2), then confirms each is pending on its pool
  before signing anything.
- The **root poster** reads the roots and outbox counts from the pools, and
  posts a root only when `/v1/:chain/trees/outbox?count=<n>` gives the same
  root and `/v1/status` reports no mismatch for that chain (F-9).
- The **settlement audit** (`services/bridge/src/audit-settlements.ts`)
  reads the refunded bridge outs and the other chain's `bridge_in` events
  (F-8).

## Remote-root check

`/v1/status` compares every `remote_root_posted` root of a chain with the
outbox the indexer rebuilt for the paired pool: a root the poster may post is
the outbox root after a whole number of bridge outs (an even leaf count,
never zero). A root that is none of them is listed in `remoteRoots.unmatched`
and logged. One can stay there for a moment when the poster ran ahead of the
indexer of the paired chain; one that stays once that chain has caught up was
never an outbox root of the paired pool, the sign that the root poster
(threat model TA-3) failed. The check is recomputed only when the posted roots
or the paired outbox change.
