// The Stellar ingester (docs/indexer.md, "Ingestion" and "Stellar"): reads the
// pool's events in ledger order, from the data lake for ledgers older than the
// RPC window and from RPC after, and writes each batch with its cursor in one
// transaction. It never skips: when no source can serve the next ledger it
// retries with backoff.
import type { Store, TxRow } from '../db.ts'
import { canonicalize } from '../events.ts'
import type { DataLakeSource } from './datalake-source.ts'
import type { RpcSource } from './rpc-source.ts'

export type IngesterStatus = {
  source: 'data-lake' | 'rpc' | null
  /** Next ledger to read. */
  next: number
  /** Latest ledger the sources reported. */
  head: number
  stalled: boolean
  lastError: string | null
}

export type IngesterOptions = {
  store: Store
  rpc: RpcSource
  lake: DataLakeSource
  deployLedger: number
  /** Ledgers kept as a safety margin inside the RPC window before the lake takes over. */
  rpcMargin: number
  /** Sender and USDC movements of a transaction (Horizon). */
  details: (hash: string) => Promise<Pick<TxRow, 'sender' | 'usdc'>>
  log?: (message: string) => void
  sleep?: (ms: number) => Promise<void>
}

const CHAIN = 'stellar'
const MAX_BACKOFF_MS = 60_000

export class StellarIngester {
  readonly status: IngesterStatus = { source: null, next: 0, head: 0, stalled: false, lastError: null }
  private lakeChecked = false
  private readonly unknownLogged = new Set<string>()

  constructor(private readonly o: IngesterOptions) {}

  /**
   * Reads and stores one batch.
   * @returns true if the cursor moved (more may be waiting), false when caught up
   * @throws when a source cannot serve the next ledger; nothing is written then
   */
  async step(): Promise<boolean> {
    const { store, rpc, lake } = this.o
    const cursor = store.cursor(CHAIN, this.o.deployLedger)
    this.status.next = cursor.next
    const window = await rpc.window()
    // Nothing newer than the head yet: caught up, and RPC would reject a start past it.
    if (cursor.next > window.latest) {
      this.status.head = window.latest
      return false
    }
    const lakeUntil = Math.min(window.oldest + this.o.rpcMargin, window.latest + 1)

    let batch
    if (cursor.next < lakeUntil) {
      if (!this.lakeChecked) {
        await lake.checkNetwork()
        this.lakeChecked = true
      }
      this.status.source = 'data-lake'
      batch = await lake.read({ next: cursor.next, rpcCursor: null }, lakeUntil)
    } else {
      this.status.source = 'rpc'
      batch = await rpc.read(cursor)
    }

    const events = batch.events.map(canonicalize)
    for (const e of events) {
      if (!e.known && !this.unknownLogged.has(e.name)) {
        this.unknownLogged.add(e.name)
        this.o.log?.(`stellar: unknown event kind "${e.name}" stored with its raw payload (first seen in ledger ${e.ledger})`)
      }
    }
    const txs = await this.transactionRows(batch.events, this.storedHashes(batch.events.map((e) => e.txHash)))
    store.applyBatch(CHAIN, events, txs, batch.cursor)

    this.status.next = batch.cursor.next
    this.status.head = Math.max(batch.head, window.latest)
    const moved = batch.cursor.next !== cursor.next || batch.cursor.rpcCursor !== cursor.rpcCursor
    if (events.length > 0) this.o.log?.(`stellar: ${events.length} events up to ledger ${batch.cursor.next} (${this.status.source})`)
    return moved
  }

  /** Which of these transaction hashes are already stored. */
  private storedHashes(hashes: string[]): Set<string> {
    const found = new Set<string>()
    const unique = [...new Set(hashes)]
    for (let i = 0; i < unique.length; i += 500) {
      const chunk = unique.slice(i, i + 500)
      const rows = this.o.store.db
        .prepare(`SELECT hash FROM transactions WHERE chain = ? AND hash IN (${chunk.map(() => '?').join(',')})`)
        .all(CHAIN, ...chunk) as { hash: string }[]
      for (const r of rows) found.add(r.hash)
    }
    return found
  }

  /** Details of each new transaction, fetched once and stored with the batch. */
  private async transactionRows(events: { txHash: string; ledger: number; txIndex: number; time: number }[], known: Set<string>) {
    const fresh = new Map<string, (typeof events)[number]>()
    for (const e of events) if (!known.has(e.txHash) && !fresh.has(e.txHash)) fresh.set(e.txHash, e)
    const rows: TxRow[] = []
    const queue = [...fresh.values()]
    const worker = async () => {
      for (let e = queue.shift(); e; e = queue.shift()) {
        const details = await this.o.details(e.txHash)
        rows.push({ hash: e.txHash, ledger: e.ledger, position: e.txIndex, time: e.time, ...details })
      }
    }
    await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker))
    return rows
  }

  /** Runs until `signal` aborts: catch up, then poll; retry failures with backoff (1 s doubling to 60 s). */
  async run(signal: AbortSignal, pollMs: number) {
    // The default sleep ends as soon as the signal aborts, so Ctrl+C is not held up by a backoff.
    const sleep =
      this.o.sleep ??
      ((ms: number) =>
        new Promise<void>((resolve) => {
          if (signal.aborted) return resolve()
          const timer = setTimeout(done, ms)
          function done() {
            clearTimeout(timer)
            signal.removeEventListener('abort', done)
            resolve()
          }
          signal.addEventListener('abort', done)
        }))
    let failures = 0
    while (!signal.aborted) {
      try {
        const moved = await this.step()
        failures = 0
        this.status.stalled = false
        this.status.lastError = null
        if (!moved) await sleep(pollMs)
      } catch (error) {
        failures++
        this.status.stalled = true
        this.status.lastError = error instanceof Error ? error.message : String(error)
        const delay = Math.min(MAX_BACKOFF_MS, 1_000 * 2 ** (failures - 1))
        this.o.log?.(`stellar: stalled at ledger ${this.status.next}: ${this.status.lastError}; retrying in ${delay / 1000} s`)
        await sleep(delay)
      }
    }
  }
}
