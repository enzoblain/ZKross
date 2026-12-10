// The root check (docs/indexer.md, "Ingestion" rule 5): after each catch-up
// the trees rebuilt from the stored events are compared with the pool. The
// note-tree root must be one of the pool's known roots (the last 90); the
// outbox root must equal the pool's whenever the rebuilt outbox holds as many
// leaves as the pool's. A pool with more leaves is a mismatch, unless its
// state is from a ledger not ingested yet (Stellar): then the check runs again
// after the next batch.
// A mismatch means missing or extra events: the chain is marked unverified.
import type { Chain, Store } from './db.ts'
import { redactUrls } from './http.ts'
import { toHex } from './trees/merkle.ts'
import type { ChainTrees } from './trees/chain-trees.ts'

/** The pool's state the check reads, at the last ingested ledger or block where the chain allows it. */
export interface PoolReader {
  isKnownRoot(root: bigint, at: number): Promise<boolean>
  /** The outbox root and leaf count, and the ledger or block whose state they are. */
  outbox(at: number): Promise<{ root: bigint; nextIndex: number; ledger: number }>
}

export type RootCheck = {
  /** true: both trees match; false: a mismatch; null: the outbox could not be compared yet (the pool, read at a later ledger, has more leaves). */
  verified: boolean | null
  /** Last ledger or block ingested when the check ran. */
  at: number
  time: number
  notes: { count: number; root: string; known: boolean; gap: number | null }
  outbox: { count: number; root: string; poolCount: number; poolRoot: string; match: boolean | null; gap: number | null }
}

/**
 * Runs the root check of one chain and records a conclusive result in
 * `cursors.verified` and `verified_at`.
 * @param at the last ingested ledger or block
 * @throws when the pool cannot be read (nothing is recorded then)
 */
export async function checkRoots(
  store: Store,
  chain: Chain,
  trees: ChainTrees,
  reader: PoolReader,
  at: number,
  now: () => number = Date.now,
): Promise<RootCheck> {
  trees.sync()
  const { notes, outbox, gaps } = trees
  const noteRoot = notes.root()
  const [known, pool] = await Promise.all([reader.isKnownRoot(noteRoot, at), reader.outbox(at)])
  const outboxRoot = outbox.root()
  // A pool with more outbox leaves is a mismatch (a missing bridge out), unless it was read at a ledger
  // the indexer has not ingested yet (Stellar reads the latest ledger): then the check runs again later.
  const match =
    pool.nextIndex === outbox.size ? pool.root === outboxRoot : pool.nextIndex < outbox.size || pool.ledger <= at ? false : null
  const notesOk = known && gaps.notes === null
  const verified = !notesOk || match === false || gaps.outbox !== null ? false : match === null ? null : true
  const time = now()
  if (verified !== null) store.setVerified(chain, verified, time)
  return {
    verified,
    at,
    time,
    notes: { count: notes.size, root: toHex(noteRoot), known, gap: gaps.notes },
    outbox: { count: outbox.size, root: toHex(outboxRoot), poolCount: pool.nextIndex, poolRoot: toHex(pool.root), match, gap: gaps.outbox },
  }
}

/** Re-check a chain whose trees did not change after this long, in case the pool did (ms). */
const RECHECK_MS = 10 * 60_000

/**
 * Runs the root check after each catch-up of one chain (`afterCatchUp` of the
 * ingestion loop). It skips a check whose answer cannot have changed: same
 * roots, a conclusive last result, less than 10 minutes ago. A failure to read
 * the pool is logged and kept for `/v1/status`; ingestion goes on.
 */
export class RootChecker {
  last: RootCheck | null = null
  error: string | null = null

  constructor(
    private readonly o: {
      store: Store
      chain: Chain
      trees: ChainTrees
      reader: PoolReader
      /** The last ingested ledger or block. */
      at: () => number
      log?: (message: string) => void
      now?: () => number
    },
  ) {}

  async run(): Promise<void> {
    const { chain, trees } = this.o
    const now = this.o.now ?? Date.now
    const last = this.last
    // Everything inside the try: a tree failure is a check error, not an ingestion stall.
    try {
      trees.sync()
      if (
        last &&
        this.error === null &&
        last.verified !== null &&
        last.notes.root === toHex(trees.notes.root()) &&
        last.outbox.root === toHex(trees.outbox.root()) &&
        now() - last.time < RECHECK_MS
      ) {
        return
      }
      const check = await checkRoots(this.o.store, chain, trees, this.o.reader, this.o.at(), now)
      if (check.verified === false && last?.verified !== false) {
        this.o.log?.(`${chain}: root check failed at ${check.at}: ${JSON.stringify({ notes: check.notes, outbox: check.outbox })}`)
      } else if (check.verified === true && last?.verified !== true) {
        this.o.log?.(`${chain}: roots verified at ${check.at} (${check.notes.count} notes, ${check.outbox.count} outbox leaves)`)
      }
      this.last = check
      this.error = null
    } catch (error) {
      this.error = redactUrls(error instanceof Error ? error.message : String(error))
      this.o.log?.(`${chain}: root check could not run: ${this.error}`)
    }
  }
}

export type RemoteRootCheck = {
  /** Remote roots posted on this chain. */
  posted: number
  /**
   * Posted roots that are not the root of any prefix of the paired pool's
   * indexed outbox. One stays here briefly when the poster is ahead of the
   * indexer of the paired chain; one that stays once that chain has caught up
   * was never an outbox root: the root poster (TA-3) failed.
   */
  unmatched: string[]
  /** Leaves of the paired outbox the roots were compared with. */
  pairedOutboxCount: number
}

/**
 * Compares the remote roots posted on `chain` with the outbox the indexer
 * rebuilt for the paired chain (threat model F-8). Each root the poster can
 * legitimately post is the outbox root after a whole number of bridge outs,
 * that is after an even leaf count.
 */
export function checkRemoteRoots(store: Store, chain: Chain, paired: ChainTrees): RemoteRootCheck {
  const outbox = paired.sync().outbox
  const roots = new Set<string>()
  for (let count = 2; count <= outbox.size; count += 2) roots.add(toHex(outbox.root(count)))
  const posted = (store.db.prepare('SELECT root FROM remote_roots WHERE chain = ? ORDER BY seq').all(chain) as { root: string }[]).map((r) =>
    r.root.toLowerCase(),
  )
  return { posted: posted.length, unmatched: posted.filter((r) => !roots.has(r)), pairedOutboxCount: outbox.size }
}
