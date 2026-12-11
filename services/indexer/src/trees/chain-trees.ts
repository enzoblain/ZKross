// The two trees of one chain's pool (docs/indexer.md, "Tables"): the note
// tree, whose leaves are the `notes` rows by leaf index, and the outbox, whose
// leaves are the pairs (C, 0) of the `bridge_outs` rows by outbox index
// (docs/spec.md B6). They are not stored: they are rebuilt in memory from those
// tables and kept up to date by `sync()`, which appends new rows and rebuilds
// from scratch when rows it had used were rolled back (a Sepolia reorg).
import type { Chain, Store } from '../db.ts'
import { MerkleTree } from './merkle.ts'

type Row = { index: number; leaf: string; seq: number }

/** A tree plus what it was built from, so a rollback underneath it is noticed. */
class SyncedTree {
  tree = new MerkleTree()
  /** `seq` of the last row used, or null for an empty tree. */
  private lastSeq: number | null = null
  /** Index the next row must have; a row past it is a gap (missing events). */
  private expected = 0
  /** First missing index when rows are not contiguous, else null. */
  gap: number | null = null

  constructor(
    /** Rows from index `from` on, ordered by index. */
    private readonly rows: (from: number) => Row[],
    /** The row at `index`, to check it is still the one the tree used. */
    private readonly rowAt: (index: number) => { seq: number } | undefined,
    /** Leaves per row: 1 for notes, 2 for the outbox's (C, 0). */
    private readonly width: 1 | 2,
  ) {}

  sync() {
    if (this.lastSeq !== null && this.rowAt(this.expected - this.width)?.seq !== this.lastSeq) this.reset()
    if (this.gap !== null && this.rowAt(this.gap) === undefined) return
    this.gap = null
    for (const r of this.rows(this.expected)) {
      if (r.index !== this.expected) {
        this.gap = this.expected
        return
      }
      this.tree.append(BigInt(r.leaf))
      if (this.width === 2) this.tree.append(0n)
      this.lastSeq = r.seq
      this.expected += this.width
    }
  }

  private reset() {
    this.tree = new MerkleTree()
    this.lastSeq = null
    this.expected = 0
    this.gap = null
  }
}

export class ChainTrees {
  private readonly notesTree: SyncedTree
  private readonly outboxTree: SyncedTree

  constructor(store: Store, readonly chain: Chain) {
    const db = store.db
    const noteRows = db.prepare(
      'SELECT leaf_index AS "index", commitment AS leaf, seq FROM notes WHERE chain = ? AND leaf_index >= ? ORDER BY leaf_index',
    )
    const noteAt = db.prepare('SELECT seq FROM notes WHERE chain = ? AND leaf_index = ?')
    const outRows = db.prepare(
      'SELECT outbox_index AS "index", bridge_message AS leaf, seq FROM bridge_outs WHERE chain = ? AND outbox_index >= ? ORDER BY outbox_index',
    )
    const outAt = db.prepare('SELECT seq FROM bridge_outs WHERE chain = ? AND outbox_index = ?')
    this.notesTree = new SyncedTree(
      (from) => noteRows.all(chain, from) as Row[],
      (i) => noteAt.get(chain, i) as { seq: number } | undefined,
      1,
    )
    this.outboxTree = new SyncedTree(
      (from) => outRows.all(chain, from) as Row[],
      (i) => outAt.get(chain, i) as { seq: number } | undefined,
      2,
    )
  }

  /** Brings both trees up to date with the database. */
  sync(): this {
    this.notesTree.sync()
    this.outboxTree.sync()
    return this
  }

  /** The note tree: one leaf per `new_commitment`, by leaf index. */
  get notes(): MerkleTree {
    return this.notesTree.tree
  }

  /** The outbox: the pair (C, 0) per `bridge_out`, C at its even outbox index. */
  get outbox(): MerkleTree {
    return this.outboxTree.tree
  }

  /** First missing leaf index of each tree (events missing from the database), or null. */
  get gaps(): { notes: number | null; outbox: number | null } {
    return { notes: this.notesTree.gap, outbox: this.outboxTree.gap }
  }
}
