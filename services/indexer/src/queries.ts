// The database reads behind the HTTP API (docs/indexer.md, "HTTP API"): lists
// paged by `seq`, in the API's field names and encodings.
import type { Chain, Store } from './db.ts'

export type Page<T> = { items: T[]; next: number | null }

const json = (s: string | null) => (s === null ? null : JSON.parse(s))

/** Rows after `after`, at most `limit`; `next` is the last row's `seq` when more may follow. */
function page<T extends { seq: number }>(rows: T[], limit: number): Page<T> {
  const more = rows.length > limit
  const items = more ? rows.slice(0, limit) : rows
  return { items, next: more ? items[items.length - 1]!.seq : null }
}

type EventRow = { seq: number; id: string; ledger: number; tx_hash: string; time: number | null; name: string; data: string }

const eventItem = (r: EventRow) => ({
  seq: r.seq,
  id: r.id,
  ledger: r.ledger,
  txHash: r.tx_hash,
  time: r.time,
  name: r.name,
  data: JSON.parse(r.data) as Record<string, unknown>,
})

const EVENT_COLUMNS = 'e.seq, e.id, e.ledger, e.tx_hash, t.time, e.name, e.data'
const EVENT_JOIN = 'events e LEFT JOIN transactions t ON t.chain = e.chain AND t.hash = e.tx_hash'

export class Queries {
  constructor(private readonly store: Store) {}

  private get db() {
    return this.store.db
  }

  /** Cursor of a chain, or undefined before its first batch. */
  cursor(chain: Chain): { next: number; updatedAt: number; verified: boolean | null; verifiedAt: number | null } | undefined {
    const row = this.db.prepare('SELECT next, updated_at, verified, verified_at FROM cursors WHERE chain = ?').get(chain) as
      | { next: number; updated_at: number; verified: number | null; verified_at: number | null }
      | undefined
    if (!row) return undefined
    return { next: row.next, updatedAt: row.updated_at, verified: row.verified === null ? null : row.verified === 1, verifiedAt: row.verified_at }
  }

  /** Sepolia rollbacks so far (always 0 on Stellar). */
  reorgs(chain: Chain): number {
    return this.store.reorgs(chain)
  }

  counts(chain: Chain): { notes: number; bridgeOuts: number; events: number } {
    const count = (table: string) => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE chain = ?`).get(chain) as { n: number }).n
    return { notes: count('notes'), bridgeOuts: count('bridge_outs'), events: count('events') }
  }

  events(chain: Chain, after: number, limit: number) {
    const rows = this.db
      .prepare(`SELECT ${EVENT_COLUMNS} FROM ${EVENT_JOIN} WHERE e.chain = ? AND e.seq > ? ORDER BY e.seq LIMIT ?`)
      .all(chain, after, limit + 1) as EventRow[]
    return page(rows.map(eventItem), limit)
  }

  /** Transactions touching the pool, each with its events; a transaction's `seq` is its first event's. */
  transactions(chain: Chain, after: number, limit: number) {
    const heads = this.db
      .prepare(
        `SELECT tx_hash, MIN(seq) AS seq FROM events WHERE chain = ? GROUP BY tx_hash HAVING MIN(seq) > ? ORDER BY seq LIMIT ?`,
      )
      .all(chain, after, limit + 1) as { tx_hash: string; seq: number }[]
    const tx = this.db.prepare('SELECT hash, ledger, time, sender, usdc FROM transactions WHERE chain = ? AND hash = ?')
    const events = this.db.prepare(`SELECT ${EVENT_COLUMNS} FROM ${EVENT_JOIN} WHERE e.chain = ? AND e.tx_hash = ? ORDER BY e.seq`)
    const rows = heads.map((h) => {
      const t = tx.get(chain, h.tx_hash) as { hash: string; ledger: number; time: number; sender: string; usdc: string } | undefined
      const evs = (events.all(chain, h.tx_hash) as EventRow[]).map(eventItem)
      return {
        seq: h.seq,
        hash: h.tx_hash,
        ledger: t?.ledger ?? evs[0]!.ledger,
        time: t?.time ?? null,
        sender: t?.sender ?? null,
        usdc: t ? (JSON.parse(t.usdc) as unknown[]) : [],
        events: evs,
      }
    })
    return page(rows, limit)
  }

  notes(chain: Chain, after: number, limit: number) {
    const rows = this.db
      .prepare(
        `SELECT n.seq, n.leaf_index, n.commitment, n.encrypted_output, n.gvk_ciphertext, e.tx_hash, e.ledger
         FROM notes n JOIN events e ON e.seq = n.seq WHERE n.chain = ? AND n.seq > ? ORDER BY n.seq LIMIT ?`,
      )
      .all(chain, after, limit + 1) as {
      seq: number
      leaf_index: number
      commitment: string
      encrypted_output: string
      gvk_ciphertext: string | null
      tx_hash: string
      ledger: number
    }[]
    return page(
      rows.map((r) => ({
        seq: r.seq,
        index: r.leaf_index,
        commitment: r.commitment,
        encryptedOutput: r.encrypted_output,
        gvkCiphertext: json(r.gvk_ciphertext),
        txHash: r.tx_hash,
        ledger: r.ledger,
      })),
      limit,
    )
  }

  bridgeOuts(chain: Chain, after: number, limit: number) {
    const rows = this.db
      .prepare(
        `SELECT b.*, e.tx_hash, e.ledger, s.status AS settlement FROM bridge_outs b JOIN events e ON e.seq = b.seq
         LEFT JOIN settlements s ON s.chain = b.chain AND s.bridge_message = b.bridge_message
         WHERE b.chain = ? AND b.seq > ? ORDER BY b.seq LIMIT ?`,
      )
      .all(chain, after, limit + 1) as {
      seq: number
      bridge_message: string
      outbox_index: number
      deadline_bucket: string
      refund_commitment: string
      refund_ciphertext: string | null
      bridge_ciphertext: string | null
      encrypted_refund: string
      encrypted_bridge_message: string
      tx_hash: string
      ledger: number
      settlement: 'finalized' | 'refunded' | null
    }[]
    return page(
      rows.map((r) => ({
        seq: r.seq,
        bridgeMessage: r.bridge_message,
        outboxIndex: r.outbox_index,
        deadlineBucket: r.deadline_bucket,
        refundCommitment: r.refund_commitment,
        encryptedRefund: r.encrypted_refund,
        encryptedBridgeMessage: r.encrypted_bridge_message,
        refundCiphertext: json(r.refund_ciphertext),
        bridgeCiphertext: json(r.bridge_ciphertext),
        settlement: r.settlement,
        txHash: r.tx_hash,
        ledger: r.ledger,
      })),
      limit,
    )
  }

  /** Sum of the `liquidity_added` amounts, in the pool's token units (decimal text). */
  liquidity(chain: Chain): { total: string } {
    const rows = this.db.prepare('SELECT amount FROM liquidity WHERE chain = ?').all(chain) as { amount: string }[]
    return { total: rows.reduce((sum, r) => sum + BigInt(r.amount), 0n).toString() }
  }
}
