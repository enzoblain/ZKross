// SQLite storage (docs/indexer.md, "Storage" and "Tables"). `events` is the
// source of truth; the other tables are derived from it in the same
// transaction, so a crash never leaves them disagreeing.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import Database from 'better-sqlite3'

import type { CanonEvent } from './events.ts'

export type Chain = 'stellar' | 'ethereum'

export type Cursor = {
  /** Next ledger (Stellar) or block (Sepolia) to read. */
  next: number
  /** Stellar RPC paging cursor, valid while `next` is inside the RPC window. */
  rpcCursor: string | null
}

export type TxRow = {
  hash: string
  ledger: number
  position: number
  time: number
  sender: string
  usdc: { from: string; to: string; amount: string }[]
}

/** A block whose hash was recorded when it was read (Sepolia, above `finalized`). */
export type Anchor = { number: number; hash: string }

const DERIVED_TABLES = ['notes', 'nullifiers', 'bridge_outs', 'bridge_ins', 'settlements', 'remote_roots', 'liquidity']

/** What the database was built for; it refuses to start for anything else. */
export type Identity = Record<string, string>

const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'migrations')

export class Store {
  readonly db: Database.Database

  /** Opens (creating if needed) the database and applies pending migrations. */
  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true })
    this.db = new Database(file)
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;')
    this.migrate()
  }

  private migrate() {
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
    const hasMeta = this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'meta'").get()
    const current = hasMeta
      ? Number((this.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string } | undefined)?.value ?? 0)
      : 0
    for (const file of files) {
      const version = Number.parseInt(file, 10)
      if (version <= current) continue
      this.transaction(() => {
        this.db.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8'))
        this.db.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', ?)").run(String(version))
      })
    }
  }

  /** Runs `fn` in one transaction: all of it is written or none of it. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  /**
   * Records what the database is built for, or throws when it was built for
   * something else (another network, pool or deploy point): after a redeploy,
   * point ZKROSS_INDEXER_DB at a new file.
   */
  checkIdentity(identity: Identity) {
    for (const [key, value] of Object.entries(identity)) {
      const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined
      if (row === undefined) this.db.prepare('INSERT INTO meta (key, value) VALUES (?, ?)').run(key, value)
      else if (row.value !== value) {
        throw new Error(
          `The database was built for ${key} = ${row.value}, but the configuration says ${value}. ` +
            'Point ZKROSS_INDEXER_DB at a new file (or delete the old one) to rebuild.',
        )
      }
    }
  }

  /** Where a chain's ingestion resumes: its stored cursor, or `start` (the deploy point) before the first batch. */
  cursor(chain: Chain, start: number): Cursor {
    const row = this.db.prepare('SELECT next, rpc_cursor FROM cursors WHERE chain = ?').get(chain) as
      | { next: number; rpc_cursor: string | null }
      | undefined
    return row ? { next: row.next, rpcCursor: row.rpc_cursor } : { next: start, rpcCursor: null }
  }

  /**
   * Writes a batch: its events, the rows derived from them, the transaction
   * details and the new cursor, atomically. Writing an event twice is a no-op.
   * @returns the number of events that were new
   */
  applyBatch(chain: Chain, events: CanonEvent[], txs: TxRow[], cursor: Cursor, anchor?: Anchor): number {
    return this.transaction(() => {
      let added = 0
      if (anchor) {
        this.db.prepare('INSERT OR REPLACE INTO block_hashes (chain, number, hash) VALUES (?, ?, ?)').run(chain, anchor.number, anchor.hash)
      }
      const insertTx = this.db.prepare(
        'INSERT OR IGNORE INTO transactions (chain, hash, ledger, position, time, sender, usdc) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      for (const t of txs) insertTx.run(chain, t.hash, t.ledger, t.position, t.time, t.sender, JSON.stringify(t.usdc))
      const insertEvent = this.db.prepare(
        'INSERT OR IGNORE INTO events (chain, id, ledger, tx_hash, name, data, raw) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      for (const e of events) {
        const result = insertEvent.run(chain, e.id, e.ledger, e.txHash, e.name, JSON.stringify(e.data), e.raw)
        if (result.changes === 0) continue
        added++
        this.derive(chain, Number(result.lastInsertRowid), e.name, e.data)
      }
      this.db
        .prepare(
          `INSERT INTO cursors (chain, next, rpc_cursor, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (chain) DO UPDATE SET next = excluded.next, rpc_cursor = excluded.rpc_cursor, updated_at = excluded.updated_at`,
        )
        .run(chain, cursor.next, cursor.rpcCursor, Date.now())
      return added
    })
  }

  /** Which of `hashes` already have a `transactions` row, so their details are not fetched again. */
  knownTxHashes(chain: Chain, hashes: string[]): Set<string> {
    const found = new Set<string>()
    const unique = [...new Set(hashes)]
    // Chunks stay under SQLite's limit on bound parameters.
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const rows = this.db
        .prepare(`SELECT hash FROM transactions WHERE chain = ? AND hash IN (${chunk.map(() => '?').join(',')})`)
        .all(chain, ...chunk) as { hash: string }[]
      for (const r of rows) found.add(r.hash)
    }
    return found
  }

  /** Records the result of a root check (`docs/indexer.md`, Ingestion rule 5). */
  setVerified(chain: Chain, verified: boolean, at: number) {
    this.db.prepare('UPDATE cursors SET verified = ?, verified_at = ? WHERE chain = ?').run(verified ? 1 : 0, at, chain)
  }

  /** Block hashes kept for reorg detection, highest first. */
  anchors(chain: Chain): Anchor[] {
    return this.db.prepare('SELECT number, hash FROM block_hashes WHERE chain = ? ORDER BY number DESC').all(chain) as Anchor[]
  }

  /** Forgets the hashes at or below `through` (finalized blocks cannot reorg). */
  pruneAnchors(chain: Chain, through: number) {
    this.db.prepare('DELETE FROM block_hashes WHERE chain = ? AND number <= ?').run(chain, through)
  }

  /** How many rollbacks a chain has had (`/v1/status`). */
  reorgs(chain: Chain): number {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(`reorgs.${chain}`) as { value: string } | undefined
    return Number(row?.value ?? 0)
  }

  /**
   * Undoes a reorg in one transaction: deletes the events, derived rows,
   * transactions and block hashes from `from` on, and moves the cursor back to
   * `from`.
   * @returns the number of events deleted
   */
  rollback(chain: Chain, from: number): number {
    return this.transaction(() => {
      const seqs = 'SELECT seq FROM events WHERE chain = ? AND ledger >= ?'
      for (const table of DERIVED_TABLES) this.db.prepare(`DELETE FROM ${table} WHERE chain = ? AND seq IN (${seqs})`).run(chain, chain, from)
      const deleted = this.db.prepare('DELETE FROM events WHERE chain = ? AND ledger >= ?').run(chain, from).changes
      this.db.prepare('DELETE FROM transactions WHERE chain = ? AND ledger >= ?').run(chain, from)
      this.db.prepare('DELETE FROM block_hashes WHERE chain = ? AND number >= ?').run(chain, from)
      this.db.prepare('UPDATE cursors SET next = ?, updated_at = ? WHERE chain = ?').run(from, Date.now(), chain)
      this.db
        .prepare("INSERT INTO meta (key, value) VALUES (?, '1') ON CONFLICT (key) DO UPDATE SET value = CAST(value AS INTEGER) + 1")
        .run(`reorgs.${chain}`)
      return deleted
    })
  }

  /** Fills the table derived from one event; unknown kinds have none. */
  private derive(chain: Chain, seq: number, name: string, d: Record<string, unknown>) {
    const j = (v: unknown) => (v === null || v === undefined ? null : JSON.stringify(v))
    const run = (sql: string, ...args: unknown[]) => this.db.prepare(sql).run(...(args as never[]))
    switch (name) {
      case 'new_commitment':
        run('INSERT OR IGNORE INTO notes VALUES (?, ?, ?, ?, ?, ?)', chain, d.index, d.commitment, d.encrypted_output, j(d.gvk_ciphertext), seq)
        break
      case 'new_nullifier':
        run('INSERT OR IGNORE INTO nullifiers VALUES (?, ?, ?, ?)', chain, d.nullifier, j(d.gvk_ciphertext), seq)
        break
      case 'bridge_out':
        run(
          'INSERT OR IGNORE INTO bridge_outs VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          chain, d.bridge_message, d.outbox_index, d.deadline_bucket, d.refund_commitment,
          j(d.refund_ciphertext), j(d.bridge_ciphertext), d.encrypted_refund, d.encrypted_bridge_message, seq,
        )
        break
      case 'bridge_in':
        run('INSERT OR IGNORE INTO bridge_ins VALUES (?, ?, ?, ?)', chain, d.claim_nullifier, d.remote_root, seq)
        break
      case 'bridge_finalized':
        run("INSERT OR IGNORE INTO settlements VALUES (?, ?, 'finalized', NULL, NULL, ?)", chain, d.bridge_message, seq)
        break
      case 'bridge_refunded':
        run("INSERT OR IGNORE INTO settlements VALUES (?, ?, 'refunded', ?, ?, ?)", chain, d.bridge_message, d.refund_commitment, d.index, seq)
        break
      case 'remote_root_posted':
        run('INSERT OR IGNORE INTO remote_roots VALUES (?, ?, ?)', chain, d.root, seq)
        break
      case 'liquidity_added':
        run('INSERT OR IGNORE INTO liquidity VALUES (?, ?, ?, ?)', chain, seq, d.from, d.amount)
        break
    }
  }

  /** Recomputes every derived table from `events` (the `--rebuild` command). */
  rebuildDerived() {
    this.transaction(() => {
      for (const table of DERIVED_TABLES) {
        this.db.exec(`DELETE FROM ${table}`)
      }
      const rows = this.db.prepare('SELECT seq, chain, name, data FROM events ORDER BY seq').all() as {
        seq: number
        chain: Chain
        name: string
        data: string
      }[]
      for (const r of rows) this.derive(r.chain, r.seq, r.name, JSON.parse(r.data))
    })
  }

  /** Closes the database. */
  close() {
    this.db.close()
  }
}
